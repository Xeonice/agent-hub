import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  apply,
  attachTypertGatewayBridge,
  CloudWorkspaceBridge,
  createCloudWorkspaceFetchHandler,
} from "../src/index.js";
import {
  decodeCloudSessionId,
  encodeCloudSessionId,
  findCloudSessionIdInArgs,
  rewriteInboundFromSandbox,
  rewriteOutboundForSandbox,
} from "../src/sandbox-link.js";
import { detachLocalAgentGatewayYaml } from "../src/detach-local-agent-gateway.js";

test("Host Cordis plugin registers /api/cloud-workspace and handles config, sessions, and sanitized profile sync", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cloud-plugin-test-"));
  const patchPath = join(dir, "cordis.patch.yml");
  const configPath = join(dir, "plugin.json");
  writeFileSync(
    patchPath,
    "plugins:\n  llm-deepseek:\n    apiKey: sk-local-must-strip\n  team:\n    enabled: true\n",
    "utf8",
  );

  const hubCalls: Array<{ url: string; method: string; body?: string }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    hubCalls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.endsWith("/api/sessions") && method === "GET") {
      return Response.json({
        sessions: [
          {
            sessionId: "s_cloud_1",
            tenantId: "tenant-dev",
            title: "Cloud Demo",
            workspaceMode: "cloud",
            workspaceId: "ws_1",
            status: "running",
            groupId: "s_cloud_1",
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
          },
        ],
      });
    }
    if (url.endsWith("/api/workspaces") && method === "GET") {
      return Response.json({ workspaces: [] });
    }
    if (url.endsWith("/api/profile") && method === "PUT") {
      return Response.json({ saved: true });
    }
    return Response.json({ ok: true });
  };

  try {
    let registeredPath = "";
    let registeredHandler: ((req: Request) => Promise<Response>) | null = null;
    const disposers: Array<() => void> = [];
    const fakeCtx = {
      connection: {
        fetch: {
          register(route: { path: string; fetch: (req: Request) => Promise<Response> }) {
            registeredPath = route.path;
            registeredHandler = route.fetch;
            return () => {};
          },
        },
      },
      webServer: {
        protocol: "http:",
        port: 49152,
        register() {
          return () => {};
        },
        registerUpgrade() {
          return () => {};
        },
      },
      inject(_deps: string[], cb: (c: typeof fakeCtx) => void) {
        cb(fakeCtx);
      },
      effect(cb: () => (() => void | Promise<void>) | void) {
        const d = cb();
        if (typeof d === "function") disposers.push(() => void d());
      },
    };

    apply(fakeCtx, {
      hubUrl: "http://hub.test:3100",
      userToken: "tok",
      configPath,
      localPatchPath: patchPath,
      fetchImpl: mockFetch,
    });
    assert.equal(registeredPath, "/api/cloud-workspace");
    assert.ok(registeredHandler);

    const desktopCfgRes = await (registeredHandler as (req: Request) => Promise<Response>)(
      new Request("http://dsh.local/api/cloud-workspace?action=config"),
    );
    const desktopCfg = (await desktopCfgRes.json()) as {
      localProxyOrigin: string;
      nativeBridgeActive: boolean;
    };
    assert.equal(desktopCfg.localProxyOrigin, "http://127.0.0.1:49152");
    assert.equal(desktopCfg.nativeBridgeActive, true);

    const handler = createCloudWorkspaceFetchHandler({
      hubUrl: "http://hub.test:3100",
      userToken: "tok",
      configPath,
      localPatchPath: patchPath,
      fetchImpl: mockFetch,
    });

    const sessRes = await handler(new Request("http://dsh.local/api/cloud-workspace?action=sessions"));
    assert.equal(sessRes.status, 200);
    const sessJson = (await sessRes.json()) as { sessions: Array<{ sessionId: string }> };
    assert.equal(sessJson.sessions[0]?.sessionId, "s_cloud_1");

    const syncRes = await handler(
      new Request("http://dsh.local/api/cloud-workspace?action=sync-profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as { strippedKeys: string[] };
    assert.ok(syncJson.strippedKeys.includes("plugins.llm-deepseek.apiKey"));
    assert.ok(!hubCalls.some((c) => (c.body || "").includes("sk-local-must-strip")));

    // Verify client bundle matches dsh window.__ModuleLoader__ format & lightweight Codex/Claude slots (no heavy sidebar tab, no iframe)
    const bundlePath = resolve(process.cwd(), "lib/client.js");
    const bundle = readFileSync(bundlePath, "utf8");
    assert.ok(bundle.includes('window.__ModuleLoader__.load({id:"@agent-platform/dsh-plugin-cloud-workspace"'));
    assert.ok(bundle.includes("conversation.hero.options"));
    assert.ok(bundle.includes("conversation.session.header.actions"));
    assert.ok(bundle.includes("sidebar.session.row.trailing"));
    assert.ok(!bundle.includes("sidebar.panellist"));
    assert.ok(bundle.includes("uiWorkspace"));
    assert.ok(bundle.includes("modelDirectories"));
    assert.ok(bundle.includes("cloud-model-catalog"));
    assert.ok(!bundle.includes("<iframe") && !bundle.includes('"iframe"'));

    for (const d of disposers) d();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Native TypertGateway bridge merges cloud workspaces and routes cloud session creation & RPCs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cloud-bridge-test-"));
  const statePath = join(dir, "bridge-state.json");

  // Verify bidirectional ID rewriting
  const vId = encodeCloudSessionId("s_hub_42", "session-abc-123");
  assert.equal(vId, "cloud--s_hub_42--session-abc-123");
  assert.deepEqual(decodeCloudSessionId(vId), {
    hubSessionId: "s_hub_42",
    remoteSessionId: "session-abc-123",
  });
  assert.deepEqual(
    rewriteOutboundForSandbox({ args: { request: { sessionId: vId } } }, "s_hub_42"),
    { args: { request: { sessionId: "session-abc-123" } } },
  );
  assert.deepEqual(
    rewriteInboundFromSandbox(
      { projections: { "session-abc-123": { asOfSeq: 1 } }, sessionId: "session-abc-123" },
      "s_hub_42",
    ),
    { projections: { [vId]: { asOfSeq: 1 } }, sessionId: vId },
  );
  // Regression: nested request.address.sessionId (session/page, session/follow, session/observeEvent)
  assert.deepEqual(
    findCloudSessionIdInArgs({ request: { address: { kind: "session", sessionId: vId }, maxMessages: 30 } }),
    { hubSessionId: "s_hub_42", remoteSessionId: "session-abc-123" },
  );
  // Regression: SessionFollowFrame snapshot preserves `projections.{asOfSeq,values}` and rewrites `header.id`
  assert.deepEqual(
    rewriteInboundFromSandbox(
      {
        type: "snapshot",
        header: { version: 3, id: "session-abc-123", createdAt: 1, isSeeded: false, cwd: "/workspace" },
        cursor: 2,
        records: [],
        hasMore: false,
        projections: { asOfSeq: 2, values: { title: null } },
      },
      "s_hub_42",
    ),
    {
      type: "snapshot",
      header: { version: 3, id: vId, createdAt: 1, isSeeded: false, cwd: "/workspace" },
      cursor: 2,
      records: [],
      hasMore: false,
      projections: { asOfSeq: 2, values: { title: null } },
    },
  );

  const remoteCalls: Array<{ url: string; body: unknown }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    remoteCalls.push({ url, body });

    // Hub claim sandbox
    if (url === "http://hub.test:3100/api/sessions" && init?.method === "POST") {
      return Response.json({
        sessionId: "s_hub_42",
        sandboxId: "sb_42",
        workspaceId: "ws_42",
        status: "running",
        muxBaseUrl: "http://hub.test:3100/sessions/s_hub_42",
        muxWsUrl: "ws://hub.test:3100/sessions/s_hub_42",
      });
    }
    // Cloud sandbox session/create
    if (url === "http://hub.test:3100/sessions/s_hub_42/api/session/create") {
      return Response.json({
        type: "server-response",
        rpcId: body.rpcId,
        result: { ok: true, value: { sessionId: "session-abc-123", agentPreset: "standard" } },
      });
    }
    // Cloud sandbox session/projections
    if (url === "http://hub.test:3100/sessions/s_hub_42/api/session/projections") {
      return Response.json({
        type: "server-response",
        rpcId: body.rpcId,
        result: { ok: true, value: { kind: "sequenced", asOfSeq: 2, values: { title: null } } },
      });
    }
    // Cloud sandbox session/state
    if (url === "http://hub.test:3100/sessions/s_hub_42/api/session/state") {
      assert.equal(body.payload.args.request.sessionId, "session-abc-123");
      return Response.json({
        type: "server-response",
        rpcId: body.rpcId,
        result: { ok: true, value: { cursor: 2, active: true, running: false, queue: [], pendingInput: [] } },
      });
    }
    return Response.json({ sessions: [], workspaces: [] });
  };

  const bridge = new CloudWorkspaceBridge({
    getSettings: () => ({ hubUrl: "http://hub.test:3100", userToken: "tok" }),
    statePath,
    fetchImpl: mockFetch,
    disableAutoSync: true,
  });

  // Prevent real WS attempts in unit test (we verify real WS in E2E below)
  bridge.ensureSandboxFeeds = () => {};

  const localCalls: string[] = [];
  const fakeGateway = {
    async dispatchRpc(endpoint: string) {
      localCalls.push(endpoint);
      if (endpoint === "session/list") {
        return { ok: true as const, value: { items: [{ sessionId: "local-1", updatedAt: 1, agentAvailable: true, running: false, blank: true }] } };
      }
      return { ok: true as const, value: { sessionId: "local-created" } };
    },
    async openWireStream(endpoint: string) {
      if (endpoint === "workspace/follow") {
        return (async function* () {
          yield {
            type: "baseline",
            value: {
              items: [{ workspaceId: "local-ws-1", path: "/Users/me/proj", title: "proj", sessionIds: ["local-1"], createdAt: "2026-01-01", updatedAt: "2026-01-01" }],
              archivedSessionIds: [],
              pinnedSessionIds: [],
            },
          };
          await new Promise((r) => setTimeout(r, 200));
        })();
      }
      return (async function* () {})();
    },
  };

  const detach = attachTypertGatewayBridge(fakeGateway, bridge);
  try {
    // 1. workspace/follow baseline must contain BOTH local workspace and default Cloud Workspace
    const ac = new AbortController();
    const wsStream = await fakeGateway.openWireStream("workspace/follow", { args: {} }, (async function* () {})(), {}, ac.signal, new AbortController());
    const iter = wsStream[Symbol.asyncIterator]();
    const first = (await iter.next()).value as { type: string; value: { items: Array<{ workspaceId: string; title: string }> } };
    assert.equal(first.type, "baseline");
    assert.ok(first.value.items.some((w) => w.workspaceId === "local-ws-1"));
    assert.ok(first.value.items.some((w) => w.workspaceId === "cloud-ws-default"));

    // 2. Picking cloud-ws-default in New Session triggers cloud sandbox claim + remote session/create
    const created = await fakeGateway.dispatchRpc(
      "session/create",
      { args: { request: { workspaceId: "cloud-ws-default" } } },
      ac.signal,
      {},
    );
    assert.equal(created.ok, true);
    assert.equal((created.value as { sessionId: string }).sessionId, vId);

    // 3. workspace/follow receives live upsert with the new cloud session ID attached
    const second = (await iter.next()).value as { type: string; workspace: { workspaceId: string; sessionIds: string[] } };
    assert.equal(second.type, "upsert");
    assert.equal(second.workspace.workspaceId, "cloud-ws-default");
    assert.ok(second.workspace.sessionIds.includes(vId));
    ac.abort();

    // 4. Subsequent session/state routes straight to cloud sandbox with ID rewritten
    const st = await fakeGateway.dispatchRpc(
      "session/state",
      { args: { request: { sessionId: vId } } },
      new AbortController().signal,
      {},
    );
    assert.equal(st.ok, true);
    assert.equal((st.value as { cursor: number }).cursor, 2);

    // 5. Local session/create passes straight through untouched
    const localCreate = await fakeGateway.dispatchRpc(
      "session/create",
      { args: { request: { workspaceId: "local-ws-1" } } },
      new AbortController().signal,
      {},
    );
    assert.equal(localCreate.ok, true);
    assert.equal((localCreate.value as { sessionId: string }).sessionId, "local-created");
    assert.ok(localCalls.includes("session/create"));
  } finally {
    detach();
    bridge.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Local session/modelCatalog stays strictly isolated while Cloud catalog serves Agent Gateway models with drift sync & selectModel retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-model-isolation-test-"));
  const statePath = join(dir, "bridge-state.json");
  const cloudSessionId = encodeCloudSessionId("s_hub_99", "session-cloud-1");

  let sandboxSynced = false;
  let selectAttempts = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    if (url === "http://hub.test:3100/api/llm/gateway") {
      return Response.json({
        enabled: true,
        healthy: true,
        publicProxyUrl: "http://127.0.0.1:8088",
        internalProxyUrl: "http://agentgateway:8088",
        uiPublicUrl: "http://127.0.0.1:15000/ui",
        endpoints: {
          openaiBaseUrl: "http://127.0.0.1:8088/v1",
          anthropicBaseUrl: "http://127.0.0.1:8088",
          mcpUrl: "http://127.0.0.1:8088/mcp",
        },
        models: [
          { id: "deepseek/deepseek-v4.1-flash-1017", ownedBy: "venus" },
          { id: "moonshot/kimi-k3", ownedBy: "venus" },
          { id: "venus/*", ownedBy: "venus" },
        ],
      });
    }

    if (url === "http://hub.test:3100/api/llm/providers") {
      return Response.json({
        providers: [
          {
            id: "hub-vault-only",
            tenantId: "t1",
            displayName: "Hub Vault",
            protocol: "openai-completions",
            upstreamBaseUrl: "https://example.test/v1",
            hasApiKey: true,
            apiKeyPreview: "sk-***",
            models: [{ id: "vault-model-1" }],
            isDefault: false,
            defaultModelId: "vault-model-1",
            enabled: true,
            updatedAt: new Date().toISOString(),
          },
        ],
        defaultSelection: null,
      });
    }

    // Cloud sandbox live agent-gateway sync endpoint
    if (url === "http://hub.test:3100/sessions/s_hub_99/api/agent-gateway" && init?.method === "POST") {
      sandboxSynced = true;
      return Response.json({ ok: true });
    }

    // Cloud sandbox session/modelCatalog: starts stale (only 1 model + phantom deepseek-account + wildcard),
    // then updates after triggerSandboxAgentGatewaySync runs!
    if (url === "http://hub.test:3100/sessions/s_hub_99/api/session/modelCatalog") {
      return Response.json({
        type: "server-response",
        rpcId: body.rpcId,
        result: {
          ok: true,
          value: {
            default: { provider: "deepseek-account", model: "deepseek-chat" },
            routableProviders: ["deepseek-account", "agent-gateway"],
            groups: [
              {
                id: "deepseek-account",
                name: "DeepSeek Account",
                models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
              },
              {
                id: "agent-gateway",
                name: "Agent Gateway",
                models: sandboxSynced
                  ? [
                      {
                        id: "deepseek/deepseek-v4.1-flash-1017",
                        name: "DeepSeek V4.1 Flash",
                        reasoning: { efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }] },
                      },
                      { id: "moonshot/kimi-k3", name: "Kimi K3" },
                      { id: "venus/*", name: "venus/*" },
                    ]
                  : [{ id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash" }],
              },
            ],
            failures: [
              { id: "deepseek-account", name: "DeepSeek Account", message: "Not logged in" },
            ],
          },
        },
      });
    }

    // Cloud sandbox session/selectModel: fails first with session/model-unavailable, succeeds on retry!
    if (url === "http://hub.test:3100/sessions/s_hub_99/api/session/selectModel") {
      selectAttempts += 1;
      assert.equal(body.payload.args.request.sessionId, "session-cloud-1");
      if (selectAttempts === 1) {
        return Response.json({
          type: "server-response",
          rpcId: body.rpcId,
          result: {
            ok: false,
            error: { code: "session/model-unavailable", message: "Model not synced yet" },
          },
        });
      }
      return Response.json({
        type: "server-response",
        rpcId: body.rpcId,
        result: { ok: true, value: undefined },
      });
    }

    return Response.json({ sessions: [], workspaces: [] });
  };

  const bridge = new CloudWorkspaceBridge({
    getSettings: () => ({ hubUrl: "http://hub.test:3100", userToken: "tok" }),
    statePath,
    fetchImpl: mockFetch,
    disableAutoSync: true,
  });
  bridge.ensureSandboxFeeds = () => {};

  const fakeLocalGateway = {
    async dispatchRpc(endpoint: string) {
      if (endpoint === "session/modelCatalog") {
        return {
          ok: true as const,
          value: {
            default: { provider: "local-anthropic", model: "claude-local" },
            routableProviders: ["local-anthropic"],
            groups: [
              {
                id: "local-anthropic",
                name: "Local Claude",
                models: [{ id: "claude-local", name: "Claude Local" }],
              },
            ],
            failures: [],
          },
        };
      }
      return { ok: true as const, value: {} };
    },
    async openWireStream() {
      return (async function* () {})();
    },
  };

  const detach = attachTypertGatewayBridge(fakeLocalGateway, bridge);
  try {
    // 1. Local `session/modelCatalog` MUST remain 100% pure Local (ZERO cloud models merged!)
    const localCatRes = await fakeLocalGateway.dispatchRpc(
      "session/modelCatalog",
      { args: {} },
      new AbortController().signal,
      {},
    );
    assert.equal(localCatRes.ok, true);
    const localCat = localCatRes.value as { groups: Array<{ id: string }> };
    assert.deepEqual(localCat.groups.map((g) => g.id), ["local-anthropic"]);

    // 2. Cloud `getCloudModelCatalog(cloudSessionId)` MUST return ONLY Agent Gateway models,
    //    auto-sync drift (`moonshot/kimi-k3`), strip wildcards (`venus/*`) & phantom `deepseek-account`
    const cloudCat = await bridge.getCloudModelCatalog(cloudSessionId);
    assert.equal(sandboxSynced, true);
    assert.deepEqual(cloudCat.routableProviders, ["agent-gateway"]);
    assert.equal(cloudCat.groups.length, 1);
    assert.equal(cloudCat.groups[0]?.id, "agent-gateway");
    assert.equal(cloudCat.groups[0]?.name, "☁️ Agent Gateway");
    assert.deepEqual(
      cloudCat.groups[0]?.models.map((m) => m.id),
      ["deepseek/deepseek-v4.1-flash-1017", "moonshot/kimi-k3"],
    );
    assert.equal(cloudCat.failures.length, 0);
    assert.deepEqual(cloudCat.default, {
      provider: "agent-gateway",
      model: "deepseek/deepseek-v4.1-flash-1017",
    });

    // 3. `session/selectModel` targeting a cloud session routes to sandbox & retries once after sync
    const selRes = await fakeLocalGateway.dispatchRpc(
      "session/selectModel",
      {
        args: {
          request: {
            sessionId: cloudSessionId,
            provider: "agent-gateway",
            model: "moonshot/kimi-k3",
          },
        },
      },
      new AbortController().signal,
      {},
    );
    assert.equal(selRes.ok, true);
    assert.equal(selectAttempts, 2);
  } finally {
    detach();
    bridge.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detachLocalAgentGatewayYaml removes local agent-gateway while preserving !!js tags and local providers", () => {
  const sample = `# Local DSH profile patch
- id: llm-pi-ai
  config:
    providers:
      my-local-deepseek:
        displayName: My Local DeepSeek
        api: deepseek-anthropic
        baseURL: https://api.deepseek.com/anthropic
        apiKeyEnv: DEEPSEEK_API_KEY
        models:
          - id: deepseek-chat
      agent-gateway:
        displayName: Agent Gateway
        api: openai-completions
        baseURL: http://127.0.0.1:8088/v1
        models:
          - id: deepseek/deepseek-v4.1-flash-1017

- id: agent-default-model
  config:
    provider: agent-gateway
    model: deepseek/deepseek-v4.1-flash-1017

- insert:
    - id: cloud-workspace
      name: /Users/me/.dsh/plugins/cloud-workspace/lib/index.js
      config:
        hubUrl: !!js "process.env.CLOUD_HUB_URL || 'http://127.0.0.1:3100'"
        userToken: !!js "process.env.CLOUD_USER_TOKEN || 'dev-user-token'"

- insert:
    - id: agent-gateway
      name: dsh-plugin-agent-gateway
      config:
        gatewayUrl: 'http://127.0.0.1:8088'
`;

  const res = detachLocalAgentGatewayYaml(sample);
  assert.equal(res.changed, true);
  assert.equal(res.removedPluginInsert, true);
  assert.equal(res.removedPiAiProvider, true);
  assert.equal(res.removedDefaultModelOverride, true);
  assert.ok(res.output.includes("my-local-deepseek"));
  assert.ok(res.output.includes("cloud-workspace"));
  assert.ok(res.output.includes('!!js "process.env.CLOUD_HUB_URL'));
  assert.ok(!res.output.includes("agent-gateway"));
  assert.ok(!res.output.includes("dsh-plugin-agent-gateway"));
});

test("forwardEventResult unwraps { args } envelope, preserves exact keys, replays pending waterfalls, and handles multi-tab next", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cloud-qcard-"));
  const statePath = join(dir, "cloud-state.json");

  const postedEventResults: Array<{ url: string; body: Record<string, unknown> }> = [];
  let userQuestionAnswerCalled = false;
  let localFallbackCount = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body
      ? (JSON.parse(String(init.body)) as { rpcId?: string; method?: string; payload?: Record<string, unknown> })
      : {};

    if (url.endsWith("/sessions/s_q1/api/$events/result")) {
      postedEventResults.push({ url, body: body as Record<string, unknown> });
      return Response.json({
        type: "server-response",
        rpcId: body.rpcId,
        result: { ok: true },
      });
    }

    if (url.endsWith("/sessions/s_q1/api/userQuestions/answer")) {
      userQuestionAnswerCalled = true;
      const args = (body.payload as { args?: Record<string, unknown> } | undefined)?.args;
      assert.equal(args?.agentId, "sess-cloud-9");
      assert.equal(args?.callId, "call-42");
      return Response.json({
        type: "server-response",
        rpcId: body.rpcId,
        result: { ok: true, value: true },
      });
    }

    return Response.json({ sessions: [], workspaces: [] });
  };

  const bridge = new CloudWorkspaceBridge({
    getSettings: () => ({ hubUrl: "http://hub.test:3100", userToken: "tok" }),
    statePath,
    fetchImpl: mockFetch,
    disableAutoSync: true,
  });

  // Inject a controlled `$events` stream on link `s_q1` so we can simulate remote waterfalls deterministically
  const link = bridge.getOrCreateLink("s_q1");
  const remoteFrames: Array<Record<string, unknown>> = [];
  let pushRemoteFrame: ((f: Record<string, unknown>) => void) | null = null;
  let attachWaitForwardedPayload: unknown = null;

  link.openStream = async (endpoint: string, payload: unknown) => {
    if (endpoint === "session/control") {
      return (async function* () {
        yield {
          type: "baseline",
          value: { projections: {} },
        };
        await new Promise(() => {});
      })();
    }
    if (endpoint === "$events") {
      return (async function* () {
        yield { type: "ready", clientId: "remote-client-uuid-1", host: { home: "/root" } };
        while (true) {
          if (remoteFrames.length > 0) {
            yield remoteFrames.shift()!;
            continue;
          }
          await new Promise<void>((resolve) => {
            pushRemoteFrame = (frame) => {
              remoteFrames.push(frame);
              pushRemoteFrame = null;
              resolve();
            };
          });
        }
      })();
    }
    if (endpoint === "userQuestions/attachWait") {
      attachWaitForwardedPayload = payload;
      return (async function* () {
        yield { remainingMs: 45_000 };
      })();
    }
    return (async function* () {})();
  };

  const fakeLocalGateway = {
    async dispatchRpc(endpoint: string) {
      if (endpoint === "$events/result") localFallbackCount += 1;
      return { ok: true as const, value: undefined };
    },
    async openWireStream(endpoint: string) {
      if (endpoint === "$events") {
        return (async function* () {
          yield { type: "ready", clientId: "local-browser-client-1", host: { home: "/Users/local" } };
          await new Promise(() => {});
        })();
      }
      return (async function* () {})();
    },
  };

  const detach = attachTypertGatewayBridge(fakeLocalGateway, bridge);
  try {
    bridge.ensureSandboxFeeds("s_q1");
    // Wait for remote `$events` ready frame to populate `remoteEventClientId`
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(link.remoteEventClientId, "remote-client-uuid-1");

    // 1. Open Tab 1 `$events` stream
    const acTab1 = new AbortController();
    const tab1Stream = await fakeLocalGateway.openWireStream(
      "$events",
      { args: {} },
      (async function* () {})(),
      {},
      acTab1.signal,
      new AbortController(),
    );
    const tab1Iter = tab1Stream[Symbol.asyncIterator]();
    const tab1Ready = await tab1Iter.next();
    assert.equal((tab1Ready.value as { type?: string }).type, "ready");

    // 2. Remote sandbox emits an `ask_user_question` waterfall
    assert.ok(pushRemoteFrame, "remote $events stream should be awaiting frames");
    pushRemoteFrame({
      type: "waterfall",
      event: "user-questions/request",
      eventId: "remote-evt-123",
      agentId: "sess-cloud-9",
      request: {
        questions: [{ id: "q1", question: "Pick env?", options: [{ label: "Staging" }] }],
        wait: { callId: "call-42", timed: true },
      },
    });

    const tab1Frame = await tab1Iter.next();
    const wf = tab1Frame.value as {
      type: string;
      event: string;
      eventId: string;
      agentId: string;
      request: Record<string, unknown>;
    };
    assert.equal(wf.type, "waterfall");
    assert.equal(wf.event, "user-questions/request");
    assert.equal(wf.eventId, "cloud--s_q1--remote-evt-123");
    assert.equal(wf.agentId, "cloud--s_q1--sess-cloud-9");

    // 3. A second / reloaded browser tab opening `$events` MUST receive the pending waterfall immediately after `ready`
    const acTab2 = new AbortController();
    const tab2Stream = await fakeLocalGateway.openWireStream(
      "$events",
      { args: {} },
      (async function* () {})(),
      {},
      acTab2.signal,
      new AbortController(),
    );
    const tab2Iter = tab2Stream[Symbol.asyncIterator]();
    const tab2Ready = await tab2Iter.next();
    assert.equal((tab2Ready.value as { type?: string }).type, "ready");
    const tab2Replayed = await tab2Iter.next();
    assert.equal((tab2Replayed.value as { eventId?: string }).eventId, "cloud--s_q1--remote-evt-123");

    // 4. Tab 1 delegates (`kind: 'next'`): MUST NOT prematurely cancel remote sandbox while Tab 2 still holds it!
    const nextRes = await fakeLocalGateway.dispatchRpc(
      "$events/result",
      {
        args: {
          clientId: "local-browser-client-1",
          eventId: "cloud--s_q1--remote-evt-123",
          outcome: { kind: "next" },
        },
      },
      new AbortController().signal,
      {},
    );
    assert.equal(nextRes.ok, true);
    assert.equal(postedEventResults.length, 0);
    assert.equal(localFallbackCount, 0);

    // 5. Tab 2 submits the user's answer via standard Typert `{ args: { clientId, eventId, outcome } }` payload!
    const answerOutcome = {
      kind: "result",
      value: { answers: [{ id: "q1", selected: ["Staging"], custom: "use canary" }] },
    };
    const submitRes = await fakeLocalGateway.dispatchRpc(
      "$events/result",
      {
        args: {
          clientId: "local-browser-client-2",
          eventId: "cloud--s_q1--remote-evt-123",
          outcome: answerOutcome,
        },
      },
      new AbortController().signal,
      {},
    );
    assert.equal(submitRes.ok, true);
    assert.equal(localFallbackCount, 0);
    assert.equal(postedEventResults.length, 1);

    // Verify EXACT wire keys required by `@deepseek-ai/dsh-api-gateway` `parseRemoteEventResultPayload`!
    const sentPayload = postedEventResults[0]!.body.payload as Record<string, unknown>;
    assert.deepEqual(Object.keys(sentPayload), ["args"]);
    const sentArgs = sentPayload.args as Record<string, unknown>;
    assert.deepEqual(Object.keys(sentArgs).sort(), ["clientId", "eventId", "outcome"]);
    assert.equal(sentArgs.clientId, "remote-client-uuid-1");
    assert.equal(sentArgs.eventId, "remote-evt-123");
    assert.deepEqual(sentArgs.outcome, answerOutcome);

    // 6. Local non-cloud `$events/result` MUST still fall back to local gateway untouched
    const localRes = await fakeLocalGateway.dispatchRpc(
      "$events/result",
      {
        args: {
          clientId: "local-browser-client-1",
          eventId: "plain-local-uuid-999",
          outcome: { kind: "next" },
        },
      },
      new AbortController().signal,
      {},
    );
    assert.equal(localRes.ok, true);
    assert.equal(localFallbackCount, 1);

    // 7. Continued-question RPC `userQuestions/answer` & `userQuestions/attachWait` route cleanly by `agentId`
    const contRes = await fakeLocalGateway.dispatchRpc(
      "userQuestions/answer",
      {
        args: {
          agentId: "cloud--s_q1--sess-cloud-9",
          callId: "call-42",
          answer: { answers: [{ id: "q1", selected: ["Staging"] }] },
        },
      },
      new AbortController().signal,
      {},
    );
    assert.equal(contRes.ok, true);
    assert.equal(userQuestionAnswerCalled, true);

    const waitStream = await fakeLocalGateway.openWireStream(
      "userQuestions/attachWait",
      { args: { agentId: "cloud--s_q1--sess-cloud-9", callId: "call-42" } },
      (async function* () {})(),
      {},
      new AbortController().signal,
      new AbortController(),
    );
    const waitFirst = await waitStream[Symbol.asyncIterator]().next();
    assert.deepEqual(waitFirst.value, { remainingMs: 45_000 });
    assert.ok(attachWaitForwardedPayload);

    acTab1.abort();
    acTab2.abort();
  } finally {
    detach();
    bridge.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("getCloudModelCatalog coalesces concurrent calls, suppresses echo events on drift sync, and skips sync when sandbox returns HTTP 500", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catalog-singleflight-"));
  const statePath = join(dir, "bridge-state.json");
  const cloudSessionId = encodeCloudSessionId("s_hub_sf", "session-sf-1");

  let failCatalogRpc = false;
  let modelCatalogRpcCount = 0;
  let gatewaySyncCount = 0;
  let releaseRpc!: () => void;
  let rpcGate: Promise<void> | null = new Promise<void>((r) => {
    releaseRpc = r;
  });

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    if (url === "http://hub.test:3100/api/llm/gateway") {
      return Response.json({
        enabled: true,
        healthy: true,
        publicProxyUrl: "http://127.0.0.1:8088",
        internalProxyUrl: "http://agentgateway:8088",
        uiPublicUrl: "http://127.0.0.1:15000",
        endpoints: {
          openaiBaseUrl: "http://127.0.0.1:8088/v1",
          anthropicBaseUrl: "http://127.0.0.1:8088",
          mcpUrl: "http://127.0.0.1:8088/mcp",
        },
        models: [
          { id: "deepseek/deepseek-v4.1-flash-1017", ownedBy: "venus" },
          { id: "moonshot/kimi-k3", ownedBy: "venus" },
        ],
      });
    }

    if (url === "http://hub.test:3100/api/llm/providers") {
      return Response.json({ providers: [], defaultSelection: null });
    }

    if (url === "http://hub.test:3100/sessions/s_hub_sf/api/agent-gateway" && init?.method === "POST") {
      gatewaySyncCount += 1;
      return Response.json({ ok: true });
    }

    if (url === "http://hub.test:3100/sessions/s_hub_sf/api/session/modelCatalog") {
      modelCatalogRpcCount += 1;
      if (rpcGate) {
        const g = rpcGate;
        rpcGate = null;
        await g;
      }
      if (failCatalogRpc) {
        return new Response("internal error", { status: 500 });
      }
      return Response.json({
        type: "server-response",
        rpcId: body.rpcId,
        result: {
          ok: true,
          value: {
            default: { provider: "agent-gateway", model: "deepseek/deepseek-v4.1-flash-1017" },
            routableProviders: ["agent-gateway"],
            groups: [
              {
                id: "agent-gateway",
                name: "Agent Gateway",
                models:
                  gatewaySyncCount > 0
                    ? [
                        { id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash" },
                        { id: "moonshot/kimi-k3", name: "Kimi K3" },
                      ]
                    : [{ id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash" }],
              },
            ],
            failures: [],
          },
        },
      });
    }

    return Response.json({ sessions: [], workspaces: [] });
  };

  const bridge = new CloudWorkspaceBridge({
    getSettings: () => ({ hubUrl: "http://hub.test:3100", userToken: "tok" }),
    statePath,
    fetchImpl: mockFetch,
    disableAutoSync: true,
  });
  bridge.ensureSandboxFeeds = () => {};

  const emittedEvents: Array<Record<string, unknown>> = [];
  const offEvents = bridge.onEventFrame((frame) => emittedEvents.push(frame));

  try {
    // 1. Fire 10 concurrent getCloudModelCatalog() calls while first RPC is in-flight
    const pending = Array.from({ length: 10 }, () => bridge.getCloudModelCatalog(cloudSessionId));
    await new Promise((r) => setTimeout(r, 20));
    releaseRpc();
    const results = await Promise.all(pending);

    // 1 initial RPC + 1 post-drift-sync refresh RPC = 2 total (NOT 20), and only 1 agent-gateway sync
    assert.equal(modelCatalogRpcCount, 2);
    assert.equal(gatewaySyncCount, 1);
    assert.equal(results.length, 10);
    for (const r of results) {
      assert.deepEqual(
        r.groups[0]?.models.map((m) => m.id),
        ["deepseek/deepseek-v4.1-flash-1017", "moonshot/kimi-k3"],
      );
    }
    // Drift sync inside getCloudModelCatalog must NOT emit echo `cloud-workspace/models-updated` events
    assert.equal(
      emittedEvents.some((e) => e.event === "cloud-workspace/models-updated"),
      false,
    );

    // 2. When sandbox session/modelCatalog fails (HTTP 500 -> null), do NOT trigger POST /api/agent-gateway
    failCatalogRpc = true;
    const prevSyncCount = gatewaySyncCount;
    const dir2 = mkdtempSync(join(tmpdir(), "dsh-catalog-err-"));
    const bridge2 = new CloudWorkspaceBridge({
      getSettings: () => ({ hubUrl: "http://hub.test:3100", userToken: "tok" }),
      statePath: join(dir2, "state.json"),
      fetchImpl: mockFetch,
      disableAutoSync: true,
    });
    try {
      const fallback = await bridge2.getCloudModelCatalog(cloudSessionId);
      assert.equal(gatewaySyncCount, prevSyncCount);
      assert.deepEqual(
        fallback.groups[0]?.models.map((m) => m.id),
        ["deepseek/deepseek-v4.1-flash-1017", "moonshot/kimi-k3"],
      );
    } finally {
      bridge2.dispose();
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    offEvents();
    bridge.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syncFromHub aborts active feeds and disposes link when a sandbox transitions to terminated or paused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-feed-cleanup-"));
  const statePath = join(dir, "bridge-state.json");
  let hubStatus: "running" | "terminated" | "paused" = "running";

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url === "http://hub.test:3100/api/sessions") {
      return Response.json({
        sessions: [
          {
            sessionId: "s_cleanup_1",
            tenantId: "tenant-dev",
            title: "Cleanup Test",
            workspaceMode: "cloud",
            workspaceId: "ws_c1",
            status: hubStatus,
            groupId: "s_cleanup_1",
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
          },
        ],
      });
    }
    if (url === "http://hub.test:3100/api/workspaces") {
      return Response.json({ workspaces: [] });
    }
    if (url === "http://hub.test:3100/api/llm/providers") {
      return Response.json({ providers: [], defaultSelection: null });
    }
    if (url === "http://hub.test:3100/sessions/s_cleanup_1/api/session/list") {
      return Response.json({ type: "server-response", rpcId: "x", result: { ok: true, value: { items: [] } } });
    }
    return Response.json({});
  };

  const bridge = new CloudWorkspaceBridge({
    getSettings: () => ({ hubUrl: "http://hub.test:3100", userToken: "tok" }),
    statePath,
    fetchImpl: mockFetch,
    disableAutoSync: true,
  });

  let streamAborted = false;
  let linkDisposed = false;
  const link = bridge.getOrCreateLink("s_cleanup_1");
  const origDispose = link.dispose.bind(link);
  link.dispose = () => {
    linkDisposed = true;
    origDispose();
  };
  link.openStream = async (_ep, _p, _u, signal) => {
    return (async function* () {
      if (signal?.aborted) return;
      await new Promise<void>((resolve) => {
        signal?.addEventListener(
          "abort",
          () => {
            streamAborted = true;
            resolve();
          },
          { once: true },
        );
      });
    })();
  };

  try {
    await bridge.syncFromHub({ force: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(streamAborted, false);
    assert.equal(linkDisposed, false);

    // Transition sandbox to terminated -> next syncFromHub MUST abort feeds and dispose link
    hubStatus = "terminated";
    await bridge.syncFromHub({ force: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(streamAborted, true);
    assert.equal(linkDisposed, true);

    // Re-activate then pause -> syncFromHub MUST also clean up feeds when paused
    hubStatus = "running";
    streamAborted = false;
    linkDisposed = false;
    const link2 = bridge.getOrCreateLink("s_cleanup_1");
    const origDispose2 = link2.dispose.bind(link2);
    link2.dispose = () => {
      linkDisposed = true;
      origDispose2();
    };
    link2.openStream = async (_ep, _p, _u, signal) => {
      return (async function* () {
        if (signal?.aborted) return;
        await new Promise<void>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              streamAborted = true;
              resolve();
            },
            { once: true },
          );
        });
      })();
    };

    await bridge.syncFromHub({ force: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(streamAborted, false);

    hubStatus = "paused";
    await bridge.syncFromHub({ force: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(streamAborted, true);
    assert.equal(linkDisposed, true);
  } finally {
    bridge.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
