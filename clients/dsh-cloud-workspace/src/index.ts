import {
  createCloudWorkspaceFetchHandler,
  createCloudWorkspaceHandlerBundle,
  type CloudWorkspacePluginConfig,
} from "./host-handler.js";
import { CloudWorkspaceBridge } from "./cloud-bridge.js";
import { attachTypertGatewayBridge } from "./gateway-bridge.js";
import {
  attachLocalCloudSessionProxy,
  resolveWebServerOrigin,
  type DshWebServerLike,
} from "./local-proxy.js";

export {
  createCloudWorkspaceFetchHandler,
  CloudWorkspaceBridge,
  attachTypertGatewayBridge,
  type CloudWorkspacePluginConfig,
};

export interface DshConnectionFetchHandle {
  register(route: {
    readonly path: string;
    readonly methods: readonly ("GET" | "HEAD" | "POST")[];
    readonly requestBody: "buffered" | "streaming";
    readonly fetch: (request: Request) => Promise<Response>;
  }): () => Promise<void> | void;
}

export interface DshHostContext {
  connection?: {
    fetch?: DshConnectionFetchHandle;
  };
  webServer?: DshWebServerLike;
  typertGateway?: unknown;
  inject(deps: string[], callback: (ctx: DshHostContext) => void): void;
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): void;
}

export const name = "cloud-workspace";

/**
 * Host half of `@agent-platform/dsh-plugin-cloud-workspace`.
 *
 * 1. Native Workspace & Session Bridge (`typertGateway`):
 *    - Projects Hub Cloud Workspaces directly into `workspace/follow` so users pick `☁️ 云端 · ...`
 *      natively inside `+ 新会话` and the left `工作区` sidebar.
 *    - Intercepts `session/create` for Cloud Workspaces, claims/wakes an OpenKruise sandbox on Hub
 *      (~20ms WarmPool), and multiplexes native Typert RPCs, streams, files, terminals, and approval
 *      events directly to the cloud sandbox — zero iframe needed!
 * 2. Management API (`/api/cloud-workspace` on `ctx.connection.fetch`):
 *    - Create/manage Cloud Workspaces (empty / Git / S3 snapshot), snapshots, pause/resume/delete,
 *      cold history, sanitized profile sync, metrics, and Hub settings.
 */
export function apply(ctx: DshHostContext, config: CloudWorkspacePluginConfig = {}): void {
  const bundle = createCloudWorkspaceHandlerBundle(config);
  const bridge = new CloudWorkspaceBridge({
    getSettings: bundle.getSettings,
    fetchImpl: config.fetchImpl,
  });
  bundle.setBridge(bridge);

  ctx.effect(() => () => bridge.dispose(), "cloud-workspace: CloudWorkspaceBridge lifecycle");

  ctx.inject(["typertGateway"], (gwCtx) => {
    if (!gwCtx.typertGateway) return;
    gwCtx.effect(
      () => attachTypertGatewayBridge(gwCtx.typertGateway, bridge),
      "cloud-workspace: native TypertGateway bridge",
    );
  });

  ctx.inject(["connection"], (connCtx) => {
    const fetchReg = connCtx.connection?.fetch;
    if (!fetchReg) return;
    connCtx.effect(
      () =>
        fetchReg.register({
          path: "/api/cloud-workspace",
          methods: ["GET", "POST"],
          requestBody: "buffered",
          fetch: bundle.handler,
        }),
      "cloud-workspace: /api/cloud-workspace route",
    );
  });

  ctx.inject(["webServer"], (webCtx) => {
    if (!webCtx.webServer) return;
    webCtx.effect(() => {
      const ws = webCtx.webServer!;
      const proxy = attachLocalCloudSessionProxy(ws, {
        getSettings: bundle.getSettings,
      });
      bundle.setOnSessionActive((sessionId) => proxy.ensureUpgradeRoute(sessionId));
      bundle.setLocalProxyOriginProvider(() => resolveWebServerOrigin(ws));
      return () => {
        bundle.setLocalProxyOriginProvider(() => "");
        proxy.dispose();
      };
    }, "cloud-workspace: /cloud-sessions external proxy");
  });
}
