import type { CloudWorkspaceBridge, NativeSessionSummary, NativeWorkspaceView, WorkspaceFollowBroadcast } from "./cloud-bridge.js";
import {
  decodeCloudSessionId,
  findCloudSessionIdInArgs,
  isCloudWorkspaceId,
  type RpcDispatchResult,
} from "./sandbox-link.js";

const CORDIS_ORIGINAL = Symbol.for("cordis.original");

export interface TypertGatewayInternal {
  dispatchRpc(
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    peer: unknown,
  ): Promise<RpcDispatchResult>;
  openWireStream(
    endpoint: string,
    payload: unknown,
    uplink: AsyncIterable<unknown>,
    peer: unknown,
    signal: AbortSignal,
    control: AbortController,
    uplinkWindow?: unknown,
  ): Promise<AsyncIterable<unknown>>;
}

function unwrapGateway(gw: unknown): TypertGatewayInternal | null {
  if (!gw || typeof gw !== "object") return null;
  const orig = Reflect.get(gw as object, CORDIS_ORIGINAL);
  const target = orig && typeof orig === "object" ? orig : gw;
  if (typeof (target as TypertGatewayInternal).dispatchRpc !== "function") return null;
  if (typeof (target as TypertGatewayInternal).openWireStream !== "function") return null;
  return target as TypertGatewayInternal;
}

function mergeUniqueStrings(a: readonly string[], b: readonly string[]): string[] {
  const seen = new Set<string>(a);
  const out = [...a];
  for (const item of b) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function mergeWorkspaces(
  localItems: readonly NativeWorkspaceView[],
  cloudItems: readonly NativeWorkspaceView[],
): NativeWorkspaceView[] {
  const byId = new Map<string, NativeWorkspaceView>();
  for (const item of localItems) byId.set(item.workspaceId, item);
  for (const item of cloudItems) byId.set(item.workspaceId, item);
  return [...byId.values()];
}

/**
 * Combines a primary AsyncIterable (local `dsh` stream) with live pushed frames from
 * cloud sandboxes, guaranteeing the primary's opening frame (`baseline` / `ready`) is
 * emitted first and enriched before any concurrent updates arrive.
 */
async function* mergeWithBroadcasts<TFirst, TFrame>(
  primary: AsyncIterable<unknown>,
  transformFirst: (first: TFirst) => TFirst,
  transformPrimary: (frame: TFrame) => TFrame,
  subscribePush: (push: (frame: TFrame) => void) => () => void,
  signal: AbortSignal,
): AsyncIterable<unknown> {
  const queue: Array<{ kind: "item"; value: unknown } | { kind: "end" } | { kind: "error"; error: unknown }> = [];
  let waiter: (() => void) | null = null;
  let closed = false;

  const wake = () => {
    const w = waiter;
    waiter = null;
    w?.();
  };

  const pushItem = (value: unknown) => {
    if (closed) return;
    queue.push({ kind: "item", value });
    wake();
  };

  // Subscribe BEFORE awaiting/yielding the opening frame so zero broadcasts are lost
  // between `baseline` delivery and the consumer requesting the next frame.
  const unsubscribe = subscribePush((frame) => pushItem(frame));
  const iterator = primary[Symbol.asyncIterator]();

  const onAbort = () => {
    closed = true;
    queue.push({ kind: "end" });
    wake();
    void iterator.return?.().catch(() => {});
  };

  try {
    if (signal.aborted) {
      await iterator.return?.().catch(() => {});
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    const firstStep = await iterator.next();
    if (firstStep.done) return;

    // Pump remaining local frames in parallel with cloud broadcasts
    void (async () => {
      try {
        while (!closed && !signal.aborted) {
          const step = await iterator.next();
          if (step.done) {
            closed = true;
            queue.push({ kind: "end" });
            wake();
            return;
          }
          pushItem(transformPrimary(step.value as TFrame));
        }
      } catch (error) {
        if (!closed) {
          closed = true;
          queue.push({ kind: "error", error });
          wake();
        }
      }
    })();

    yield transformFirst(firstStep.value as TFirst);

    while (true) {
      while (queue.length > 0) {
        const entry = queue.shift()!;
        if (entry.kind === "item") {
          yield entry.value;
        } else if (entry.kind === "end") {
          return;
        } else {
          throw entry.error;
        }
      }
      if (closed) return;
      await new Promise<void>((resolve) => {
        waiter = resolve;
      });
    }
  } finally {
    closed = true;
    unsubscribe();
    signal.removeEventListener("abort", onAbort);
    void iterator.return?.().catch(() => {});
  }
}

/**
 * Cooperatively wraps `TypertGatewayService.dispatchRpc` and `.openWireStream` so Cloud Workspaces
 * and Cloud Sessions become first-class native citizens inside `dsh` alongside local workspaces and
 * other remote plugins (such as `dsh-zen-remote`).
 */
export function attachTypertGatewayBridge(
  gatewayProxy: unknown,
  bridge: CloudWorkspaceBridge,
): () => void {
  const gw = unwrapGateway(gatewayProxy);
  if (!gw) return () => {};

  const origDispatchRpc = gw.dispatchRpc.bind(gw);
  const origOpenWireStream = gw.openWireStream.bind(gw);

  const wrappedDispatchRpc: TypertGatewayInternal["dispatchRpc"] = async (
    endpoint,
    payload,
    signal,
    peer,
  ) => {
    // 1. Waterfall approval / user-questions answer routing
    if (endpoint === "$events/result") {
      const forwarded = await bridge.forwardEventResult(payload, signal);
      if (forwarded !== null) return forwarded;
      return origDispatchRpc(endpoint, payload, signal, peer);
    }

    const args =
      payload && typeof payload === "object" && "args" in payload
        ? (payload as { args?: Record<string, unknown> }).args
        : undefined;
    const req =
      args && typeof args.request === "object" && args.request !== null
        ? (args.request as Record<string, unknown>)
        : undefined;

    // 2. Merged `session/list` (local + cloud sessions)
    if (endpoint === "session/list") {
      const [localRes, cloudItems] = await Promise.all([
        origDispatchRpc(endpoint, payload, signal, peer),
        bridge.listCloudSessionSummaries().catch((): NativeSessionSummary[] => []),
      ]);
      if (!localRes.ok) return localRes;
      const localItems = Array.isArray((localRes.value as { items?: NativeSessionSummary[] })?.items)
        ? ((localRes.value as { items: NativeSessionSummary[] }).items)
        : [];
      const byId = new Map<string, NativeSessionSummary>();
      for (const s of localItems) byId.set(s.sessionId, s);
      for (const s of cloudItems) byId.set(s.sessionId, s);
      return { ok: true, value: { items: [...byId.values()] } };
    }

    // 2.5 `session/modelCatalog` stays 100% Local-only so Local sessions never show Cloud Agent Gateway
    // models; Cloud sessions (`cloud--*`) load their isolated Agent Gateway catalog through
    // `GET /api/cloud-workspace?action=cloud-model-catalog` via our client `modelDirectories` hook.

    // 3. Native `session/create` when picking a Cloud Workspace in `+ 新会话` or sidebar
    if (endpoint === "session/create" && req) {
      const wsId = req.workspaceId;
      const sessId = req.sessionId;
      if (isCloudWorkspaceId(wsId) || decodeCloudSessionId(sessId)) {
        return bridge.createCloudSession(
          {
            workspaceId: typeof wsId === "string" ? wsId : undefined,
            sessionId: typeof sessId === "string" ? sessId : undefined,
            agentPreset: typeof req.agentPreset === "string" ? req.agentPreset : undefined,
          },
          signal,
        );
      }
      return origDispatchRpc(endpoint, payload, signal, peer);
    }

    // 4. Cloud Workspace mutations (`workspace/rename`, `delete`, `insertBefore`, `insertSessionBefore`, archive/pin)
    if (endpoint === "workspace/rename" && req && isCloudWorkspaceId(req.workspaceId)) {
      return bridge.renameCloudWorkspace(req.workspaceId, String(req.title ?? ""));
    }
    if (endpoint === "workspace/delete" && req && isCloudWorkspaceId(req.workspaceId)) {
      return bridge.deleteCloudWorkspace(req.workspaceId);
    }
    if (endpoint === "workspace/insertBefore" && req && isCloudWorkspaceId(req.workspaceId)) {
      const ids = bridge.getWorkspaceViews().map((w) => w.workspaceId);
      return { ok: true, value: { workspaceIds: ids } };
    }
    if (endpoint === "workspace/insertSessionBefore" && req && isCloudWorkspaceId(req.workspaceId)) {
      const ws = bridge.getWorkspaceViews().find((w) => w.workspaceId === req.workspaceId);
      if (ws) return { ok: true, value: { workspace: ws } };
    }
    if (endpoint === "workspace/archiveSession" && req && decodeCloudSessionId(req.sessionId)) {
      return bridge.archiveCloudSession(String(req.sessionId));
    }
    if (endpoint === "workspace/unarchiveSession" && req && decodeCloudSessionId(req.sessionId)) {
      return bridge.unarchiveCloudSession(String(req.sessionId));
    }
    if (endpoint === "workspace/pinSession" && req && decodeCloudSessionId(req.sessionId)) {
      return bridge.pinCloudSession(String(req.sessionId));
    }
    if (endpoint === "workspace/unpinSession" && req && decodeCloudSessionId(req.sessionId)) {
      return bridge.unpinCloudSession(String(req.sessionId));
    }

    // 5. Any unary RPC targeting a Cloud Session (`session/*`, `workspaceFiles/*`, `terminal/*`, `job/*`, etc.)
    const cloudSession = findCloudSessionIdInArgs(args);
    if (cloudSession) {
      if (endpoint === "session/openWorkspacePath") {
        return {
          ok: false,
          error: {
            code: "cloud/remote-path",
            message: "该会话运行在云端隔离沙箱（/workspace），不支持在本地 Finder 中打开目录",
          },
        };
      }
      bridge.ensureSandboxFeeds(cloudSession.hubSessionId);
      const link = bridge.getOrCreateLink(cloudSession.hubSessionId);
      const result = await link.rpc(endpoint, payload, signal);
      // If the user picks a newly added Agent Gateway model (or clicks during the first ~1s
      // of a fresh sandbox boot), trigger an immediate in-sandbox gateway sync and retry once.
      if (
        endpoint === "session/selectModel" &&
        !result.ok &&
        result.error.code === "session/model-unavailable"
      ) {
        const synced = await bridge.triggerSandboxAgentGatewaySync(cloudSession.hubSessionId, signal, {
          force: true,
        });
        if (synced) {
          return link.rpc(endpoint, payload, signal);
        }
      }
      return result;
    }

    return origDispatchRpc(endpoint, payload, signal, peer);
  };

  const wrappedOpenWireStream: TypertGatewayInternal["openWireStream"] = async (
    endpoint,
    payload,
    uplink,
    peer,
    signal,
    control,
    uplinkWindow,
  ) => {
    // 1. Merged `workspace/follow`: projects Cloud Workspaces right into sidebar + New Session picker!
    if (endpoint === "workspace/follow") {
      // Trigger non-blocking refresh so Hub workspaces appear promptly
      void bridge.syncFromHub({ force: false }).catch(() => {});
      const localStream = await origOpenWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow);
      let localArchived: string[] = [];
      let localPinned: string[] = [];

      type WsFrame = Record<string, unknown>;
      const enrichBaselineValue = (val: Record<string, unknown>) => {
        localArchived = Array.isArray(val.archivedSessionIds) ? (val.archivedSessionIds as string[]) : [];
        localPinned = Array.isArray(val.pinnedSessionIds) ? (val.pinnedSessionIds as string[]) : [];
        const localItems = Array.isArray(val.items) ? (val.items as NativeWorkspaceView[]) : [];
        return {
          ...val,
          items: mergeWorkspaces(localItems, bridge.getWorkspaceViews()),
          archivedSessionIds: mergeUniqueStrings(localArchived, bridge.getArchivedSessionIds()),
          pinnedSessionIds: mergeUniqueStrings(localPinned, bridge.getPinnedSessionIds()),
        };
      };

      const transformFrame = (frame: WsFrame): WsFrame => {
        if (!frame || typeof frame !== "object") return frame;
        if ((frame.type === "baseline" || frame.type === "replace") && frame.value && typeof frame.value === "object") {
          return { ...frame, value: enrichBaselineValue(frame.value as Record<string, unknown>) };
        }
        if (frame.type === "order" && Array.isArray(frame.workspaceIds)) {
          const cloudIds = bridge.getWorkspaceViews().map((w) => w.workspaceId);
          return {
            ...frame,
            workspaceIds: mergeUniqueStrings(frame.workspaceIds as string[], cloudIds),
          };
        }
        if (frame.type === "archived" && Array.isArray(frame.archivedSessionIds)) {
          localArchived = frame.archivedSessionIds as string[];
          return {
            ...frame,
            archivedSessionIds: mergeUniqueStrings(localArchived, bridge.getArchivedSessionIds()),
          };
        }
        if (frame.type === "pinned" && Array.isArray(frame.pinnedSessionIds)) {
          localPinned = frame.pinnedSessionIds as string[];
          return {
            ...frame,
            pinnedSessionIds: mergeUniqueStrings(localPinned, bridge.getPinnedSessionIds()),
          };
        }
        return frame;
      };

      return mergeWithBroadcasts<WsFrame, WsFrame>(
        localStream,
        transformFrame,
        transformFrame,
        (push) =>
          bridge.onWorkspaceChange((ev: WorkspaceFollowBroadcast) => {
            if (ev.type === "archived") {
              push({ type: "archived", archivedSessionIds: mergeUniqueStrings(localArchived, ev.archivedSessionIds) });
            } else if (ev.type === "pinned") {
              push({ type: "pinned", pinnedSessionIds: mergeUniqueStrings(localPinned, ev.pinnedSessionIds) });
            } else {
              push(ev);
            }
          }),
        signal,
      );
    }

    // 2. Merged `session/control`: merges live cloud session projections into local control stream
    if (endpoint === "session/control") {
      const localStream = await origOpenWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow);
      type CtrlFrame = Record<string, unknown>;
      const transformBaseline = (frame: CtrlFrame): CtrlFrame => {
        if (frame?.type === "baseline" && frame.value && typeof frame.value === "object") {
          const val = frame.value as { projections?: Record<string, unknown> };
          return {
            ...frame,
            value: {
              ...val,
              projections: {
                ...(val.projections ?? {}),
                ...bridge.getControlProjectionsSnapshot(),
              },
            },
          };
        }
        return frame;
      };

      return mergeWithBroadcasts<CtrlFrame, CtrlFrame>(
        localStream,
        transformBaseline,
        (f) => f,
        (push) => bridge.onControlFrame(push),
        signal,
      );
    }

    // 3. Merged `$events`: forwards cloud session lifecycle events + approval/user-questions waterfalls
    if (endpoint === "$events") {
      const localStream = await origOpenWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow);
      return mergeWithBroadcasts<Record<string, unknown>, Record<string, unknown>>(
        localStream,
        (ready) => ready,
        (f) => f,
        (push) => bridge.onEventFrame(push),
        signal,
      );
    }

    // 4. Any logical stream targeting a Cloud Session (`session/follow`, `observeState`, `observeProjections`, `terminal/attach`, `workspaceFiles/changes`, `job/*`, ...)
    const args =
      payload && typeof payload === "object" && "args" in payload
        ? (payload as { args?: Record<string, unknown> }).args
        : undefined;
    const cloudSession = findCloudSessionIdInArgs(args);
    if (cloudSession) {
      bridge.ensureSandboxFeeds(cloudSession.hubSessionId);
      const link = bridge.getOrCreateLink(cloudSession.hubSessionId);
      return link.openStream(endpoint, payload, uplink, signal);
    }

    return origOpenWireStream(endpoint, payload, uplink, peer, signal, control, uplinkWindow);
  };

  gw.dispatchRpc = wrappedDispatchRpc;
  gw.openWireStream = wrappedOpenWireStream;

  return () => {
    if (gw.dispatchRpc === wrappedDispatchRpc) {
      gw.dispatchRpc = origDispatchRpc;
    }
    if (gw.openWireStream === wrappedOpenWireStream) {
      gw.openWireStream = origOpenWireStream;
    }
  };
}
