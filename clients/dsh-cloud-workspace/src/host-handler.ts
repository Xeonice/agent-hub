import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { WorkspaceRouter, sanitizeCordisProfile } from "./transport/index.js";
import type {
  CloudLlmModelSpec,
  CloudLlmProtocol,
  CloudWorkspaceInit,
  SchedulingPolicy,
} from "./shared/types.js";
import { buildCloudCatalogFromHub, type CloudWorkspaceBridge } from "./cloud-bridge.js";
import {
  discoverLocalLlmProviders,
  resolveLocalProviderForCloudSync,
} from "./local-auth.js";

export interface CloudWorkspacePluginConfig {
  hubUrl?: string;
  userToken?: string;
  configPath?: string;
  localPatchPath?: string;
  fetchImpl?: typeof fetch;
}

interface PersistedSettings {
  hubUrl: string;
  userToken: string;
}

function resolveDshHome(): string {
  return process.env.DSH_HOME || join(homedir(), ".dsh");
}

function defaultConfigPath(): string {
  return join(resolveDshHome(), "cloud-workspace-plugin.json");
}

function defaultLocalPatchPath(): string {
  const isDesktopProfile = process.argv.some(
    (arg) => arg.includes("/profiles/desktop") || arg.includes("\\profiles\\desktop"),
  );
  const desktopPath = join(resolveDshHome(), "profiles", "desktop", "cordis.patch.yml");
  if (isDesktopProfile && existsSync(desktopPath)) {
    return desktopPath;
  }
  return join(resolveDshHome(), "profiles", "web", "cordis.patch.yml");
}

function loadSettings(cfg: CloudWorkspacePluginConfig): PersistedSettings {
  const fallback: PersistedSettings = {
    hubUrl: (
      cfg.hubUrl ||
      process.env.CLOUD_HUB_URL ||
      process.env.HUB_PUBLIC_URL ||
      "http://127.0.0.1:3100"
    ).replace(/\/+$/, ""),
    userToken: cfg.userToken || process.env.CLOUD_USER_TOKEN || process.env.USER_AUTH_TOKEN || "dev-user-token",
  };
  const file = cfg.configPath || defaultConfigPath();
  if (!existsSync(file)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PersistedSettings>;
    return {
      hubUrl: (parsed.hubUrl || fallback.hubUrl).replace(/\/+$/, ""),
      userToken: parsed.userToken || fallback.userToken,
    };
  } catch {
    return fallback;
  }
}

function persistSettings(cfg: CloudWorkspacePluginConfig, settings: PersistedSettings): void {
  const file = cfg.configPath || defaultConfigPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n", "utf8");
}

export interface CloudWorkspaceHandlerResult {
  handler: (request: Request) => Promise<Response>;
  getSettings(): PersistedSettings;
  setOnSessionActive(cb: (sessionId: string) => void): void;
  setLocalProxyOriginProvider(cb: () => string): void;
  setBridge(bridge: CloudWorkspaceBridge | null): void;
}

/**
 * Creates the Fetch-shaped handler registered on `dsh`'s authenticated
 * `ctx.connection.fetch` channel (`/api/cloud-workspace`).
 */
export function createCloudWorkspaceHandlerBundle(
  pluginConfig: CloudWorkspacePluginConfig = {},
): CloudWorkspaceHandlerResult {
  let settings = loadSettings(pluginConfig);
  const fetchImpl = pluginConfig.fetchImpl ?? globalThis.fetch;
  let onSessionActive: (sessionId: string) => void = () => {};
  let getLocalProxyOrigin: () => string = () => "";
  let bridge: CloudWorkspaceBridge | null = null;

  const getRouter = () =>
    new WorkspaceRouter({
      hubBaseUrl: settings.hubUrl,
      getAuthToken: () => settings.userToken,
      fetchImpl,
    });

  const handler = async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url, "http://dsh.local");
      const action = url.searchParams.get("action") || "";
      const method = request.method.toUpperCase();

      if (method === "GET") {
        if (action === "config") {
          const patchPath = pluginConfig.localPatchPath || defaultLocalPatchPath();
          let localPatchPreview = "";
          try {
            if (existsSync(patchPath)) {
              localPatchPreview = readFileSync(patchPath, "utf8");
            }
          } catch {
            // ignore
          }
          let opsPortalUrl = process.env.CLOUD_OPS_URL || "";
          let agentGatewayUiUrl = process.env.AGENT_GATEWAY_UI_PUBLIC_URL || "";
          let agentGatewayUrl = process.env.AGENT_GATEWAY_PUBLIC_URL || "";
          try {
            const u = new URL(settings.hubUrl);
            if (!opsPortalUrl) opsPortalUrl = `${u.protocol}//${u.hostname}:3200`;
            if (!agentGatewayUiUrl) agentGatewayUiUrl = `${u.protocol}//${u.hostname}:15000/ui`;
            if (!agentGatewayUrl) agentGatewayUrl = `${u.protocol}//${u.hostname}:8088`;
          } catch {
            if (!opsPortalUrl) opsPortalUrl = "http://127.0.0.1:3200";
            if (!agentGatewayUiUrl) agentGatewayUiUrl = "http://127.0.0.1:15000/ui";
            if (!agentGatewayUrl) agentGatewayUrl = "http://127.0.0.1:8088";
          }
          return Response.json({
            hubUrl: settings.hubUrl,
            userToken: settings.userToken,
            opsPortalUrl,
            agentGatewayUrl,
            agentGatewayUiUrl,
            localProxyOrigin: getLocalProxyOrigin(),
            nativeBridgeActive: bridge !== null,
            localPatchPath: patchPath,
            localPatchExists: existsSync(patchPath),
            localPatchPreview,
          });
        }

        if (action === "sessions") {
          if (bridge && url.searchParams.get("refresh") === "1") {
            await bridge.syncFromHub({ force: true }).catch(() => {});
          }
          const sessions = await getRouter().listCloudSessions();
          for (const s of sessions) {
            onSessionActive(s.sessionId);
          }
          return Response.json({
            sessions,
            cloudWorkspaces: bridge ? bridge.getWorkspaceEntries() : [],
            hubUrl: settings.hubUrl,
          });
        }

        if (action === "workspaces") {
          const workspaces = await getRouter().listCloudWorkspaces();
          return Response.json({ workspaces });
        }

        if (action === "history") {
          const sessionId = url.searchParams.get("sessionId") || "";
          if (!sessionId) {
            return Response.json({ error: "sessionId is required" }, { status: 400 });
          }
          const afterSeq = Number(url.searchParams.get("afterSeq") || "0");
          const t0 = performance.now();
          const events = await getRouter().fetchCloudHistory(sessionId, Number.isFinite(afterSeq) ? afterSeq : 0);
          return Response.json({
            sessionId,
            events,
            latencyMs: Math.round(performance.now() - t0),
          });
        }

        if (action === "observability") {
          const router = getRouter();
          const [usage, metrics] = await Promise.all([router.getTenantUsage(), router.getMetricsSummary()]);
          return Response.json({ usage, metrics });
        }

        if (action === "llm-providers") {
          const patchPath = pluginConfig.localPatchPath || defaultLocalPatchPath();
          const router = getRouter();
          const [cloud, gateway] = await Promise.all([
            router.listLlmProviders().catch(() => ({ providers: [], defaultSelection: null })),
            router.getAgentGatewayStatus().catch(() => null),
          ]);
          const local = discoverLocalLlmProviders(patchPath);
          return Response.json({ cloud, gateway, local });
        }

        if (action === "cloud-model-catalog") {
          const sessionId = url.searchParams.get("sessionId") || undefined;
          if (bridge) {
            const catalog = await bridge.getCloudModelCatalog(sessionId, request.signal);
            return Response.json({ ok: true, catalog });
          }
          const router = getRouter();
          const [cloud, gateway] = await Promise.all([
            router.listLlmProviders().catch(() => ({ providers: [], defaultSelection: null })),
            router.getAgentGatewayStatus().catch(() => null),
          ]);
          const catalog = buildCloudCatalogFromHub(gateway, cloud.providers, cloud.defaultSelection);
          return Response.json({ ok: true, catalog });
        }

        return Response.json({ error: `Unknown GET action: ${action}` }, { status: 400 });
      }

      if (method === "POST") {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

        if (action === "save-config") {
          const nextHubUrl = String(body.hubUrl || settings.hubUrl).trim().replace(/\/+$/, "");
          const nextToken = String(body.userToken || settings.userToken).trim();
          settings = { hubUrl: nextHubUrl, userToken: nextToken };
          persistSettings(pluginConfig, settings);
          void bridge?.syncFromHub({ force: true }).catch(() => {});
          return Response.json({ ok: true, ...settings });
        }

        if (action === "create-workspace") {
          const title = typeof body.title === "string" ? body.title : "Cloud Workspace";
          const workspace = (body.workspace as CloudWorkspaceInit | undefined) ?? { source: "empty" };
          const schedulingPolicy =
            body.schedulingPolicy === "busy_fork" ||
            body.schedulingPolicy === "reuse_workspace" ||
            body.schedulingPolicy === "dedicated"
              ? (body.schedulingPolicy as SchedulingPolicy)
              : undefined;
          const idempotencyKey =
            typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
              ? body.idempotencyKey.trim()
              : undefined;
          if (bridge) {
            const result = await bridge.registerCloudWorkspace({
              title,
              workspace,
              eagerClaim: true,
              schedulingPolicy,
              idempotencyKey,
            });
            if (result.hubSessionId) onSessionActive(result.hubSessionId);
            return Response.json(result);
          }
          // Fallback when running standalone handler without bridge
          const startedAt = performance.now();
          const conn = await getRouter().connect({
            mode: "cloud",
            title,
            workspace,
            schedulingPolicy: schedulingPolicy ?? "dedicated",
            idempotencyKey,
          });
          onSessionActive(conn.sessionId);
          return Response.json({
            workspace: {
              workspaceId: `cloud-ws-${conn.sessionId}`,
              title,
              path: "/workspace",
              sessionIds: [],
            },
            hubSessionId: conn.sessionId,
            schedulingDecision: conn.schedulingDecision,
            forkedFromSandboxId: conn.forkedFromSandboxId,
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }

        if (action === "connect") {
          const startedAt = performance.now();
          const schedulingPolicy =
            body.schedulingPolicy === "busy_fork" ||
            body.schedulingPolicy === "reuse_workspace" ||
            body.schedulingPolicy === "dedicated"
              ? (body.schedulingPolicy as SchedulingPolicy)
              : undefined;
          const idempotencyKey =
            typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
              ? body.idempotencyKey.trim()
              : undefined;
          const conn = await getRouter().connect({
            mode: "cloud",
            title: typeof body.title === "string" ? body.title : undefined,
            workspace: (body.workspace as CloudWorkspaceInit | undefined) ?? { source: "empty" },
            existingSessionId: typeof body.existingSessionId === "string" ? body.existingSessionId : undefined,
            schedulingPolicy,
            idempotencyKey,
          });
          onSessionActive(conn.sessionId);
          void bridge?.syncFromHub({ force: true }).catch(() => {});
          const iframeUrl = `./cloud-sessions/${encodeURIComponent(conn.sessionId)}/`;
          const directUrl = `${settings.hubUrl}/sessions/${encodeURIComponent(conn.sessionId)}/?token=${encodeURIComponent(settings.userToken)}`;
          return Response.json({
            connection: conn,
            iframeUrl,
            localProxyOrigin: getLocalProxyOrigin(),
            directUrl,
            latencyMs: Math.round(performance.now() - startedAt),
          });
        }

        if (action === "pause") {
          const sessionId = String(body.sessionId || "");
          const res = await getRouter().pauseSession(sessionId);
          bridge?.notifyHubSessionMutated(sessionId, "pause");
          return Response.json(res);
        }

        if (action === "resume") {
          const sessionId = String(body.sessionId || "");
          const res = await getRouter().resumeSession(sessionId);
          onSessionActive(sessionId);
          bridge?.notifyHubSessionMutated(sessionId, "resume");
          const iframeUrl = `./cloud-sessions/${encodeURIComponent(sessionId)}/`;
          const directUrl = `${settings.hubUrl}/sessions/${encodeURIComponent(sessionId)}/?token=${encodeURIComponent(settings.userToken)}`;
          return Response.json({ ...res, iframeUrl, localProxyOrigin: getLocalProxyOrigin(), directUrl });
        }

        if (action === "delete") {
          const sessionId = String(body.sessionId || "");
          const res = await getRouter().deleteSession(sessionId);
          bridge?.notifyHubSessionMutated(sessionId, "delete");
          return Response.json(res);
        }

        if (action === "snapshot") {
          const sessionId = String(body.sessionId || "");
          const res = await getRouter().triggerWorkspaceSnapshot(sessionId);
          void bridge?.syncFromHub({ force: true }).catch(() => {});
          return Response.json(res);
        }

        if (action === "sync-profile") {
          let rawYaml = typeof body.cordisYml === "string" ? body.cordisYml : "";
          if (!rawYaml.trim()) {
            const patchPath = pluginConfig.localPatchPath || defaultLocalPatchPath();
            rawYaml = existsSync(patchPath) ? readFileSync(patchPath, "utf8") : "{}\n";
          }
          if (body.previewOnly === true) {
            return Response.json(sanitizeCordisProfile(rawYaml));
          }
          const result = await getRouter().syncSanitizedProfile(rawYaml);
          return Response.json(result);
        }

        if (action === "llm-save-provider") {
          const patchPath = pluginConfig.localPatchPath || defaultLocalPatchPath();
          const importLocalId = typeof body.importFromLocalId === "string" ? body.importFromLocalId.trim() : "";
          if (importLocalId) {
            const local = resolveLocalProviderForCloudSync(importLocalId, patchPath);
            if (!local) {
              return Response.json(
                { error: "local_provider_not_found", message: `未找到本机模型供应商 ${importLocalId}` },
                { status: 404 },
              );
            }
            if (!local.resolvedApiKey) {
              return Response.json(
                {
                  error: "local_key_missing",
                  message: `本机未检测到 ${local.apiKeyEnv || importLocalId} 的 API Key，请手动填写后保存`,
                },
                { status: 400 },
              );
            }
            const res = await getRouter().upsertLlmProvider(local.id, {
              displayName: local.displayName,
              protocol: local.protocol,
              upstreamBaseUrl: local.upstreamBaseUrl,
              apiKey: local.resolvedApiKey,
              models: local.models,
              isDefault: body.isDefault !== false,
              defaultModelId: local.defaultModelId || local.models[0]?.id || "",
              enabled: true,
            });
            bridge?.notifyCloudModelsUpdated();
            return Response.json(res);
          }

          const providerId = String(body.id || "").trim();
          if (!providerId) {
            return Response.json({ error: "invalid_id", message: "Provider id is required" }, { status: 400 });
          }
          const models = Array.isArray(body.models) ? (body.models as CloudLlmModelSpec[]) : [];
          const res = await getRouter().upsertLlmProvider(providerId, {
            displayName: String(body.displayName || providerId),
            protocol: (body.protocol as CloudLlmProtocol) || "deepseek-anthropic",
            upstreamBaseUrl: String(body.upstreamBaseUrl || "").trim(),
            apiKey: typeof body.apiKey === "string" ? body.apiKey.trim() : undefined,
            models,
            isDefault: body.isDefault !== false,
            defaultModelId: typeof body.defaultModelId === "string" ? body.defaultModelId.trim() : models[0]?.id || "",
            enabled: true,
          });
          bridge?.notifyCloudModelsUpdated();
          return Response.json(res);
        }

        if (action === "llm-test-provider") {
          const providerId = String(body.id || "").trim();
          const res = await getRouter().testLlmProvider(providerId, {
            upstreamBaseUrl: typeof body.upstreamBaseUrl === "string" ? body.upstreamBaseUrl : undefined,
            apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
            protocol: body.protocol as CloudLlmProtocol | undefined,
            modelId: typeof body.modelId === "string" ? body.modelId : undefined,
          });
          return Response.json(res);
        }

        if (action === "llm-sync-sandboxes") {
          const res = await getRouter().syncLlmToSandboxes();
          bridge?.notifyCloudModelsUpdated();
          return Response.json(res);
        }

        return Response.json({ error: `Unknown POST action: ${action}` }, { status: 400 });
      }

      return Response.json({ error: `Method ${method} not allowed` }, { status: 405 });
    } catch (err) {
      return Response.json(
        {
          error: "cloud_workspace_error",
          message: err instanceof Error ? err.message : String(err),
        },
        { status: 500 },
      );
    }
  };

  return {
    handler,
    getSettings: () => settings,
    setOnSessionActive: (cb) => {
      onSessionActive = cb;
    },
    setLocalProxyOriginProvider: (cb) => {
      getLocalProxyOrigin = cb;
    },
    setBridge: (nextBridge) => {
      bridge = nextBridge;
    },
  };
}

export function createCloudWorkspaceFetchHandler(
  pluginConfig: CloudWorkspacePluginConfig = {},
): (request: Request) => Promise<Response> {
  return createCloudWorkspaceHandlerBundle(pluginConfig).handler;
}
