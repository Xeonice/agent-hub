/**
 * Persistent HTTP + WebSocket (`remote.mux`) transport tunnel between local `dsh` Host
 * and a single remote cloud sandbox running behind Agent Platform Hub (`/sessions/:hubSessionId/*`).
 *
 * Speaks the exact `@deepseek-ai/dsh` Typert wire protocol:
 *  - Unary RPCs: `POST /sessions/:hubSessionId/api/<namespace>/<method>`
 *  - Multiplexed Streams: `WS /sessions/:hubSessionId/api/remote.mux`
 */

export interface SandboxLinkSettings {
  hubUrl: string;
  userToken: string;
}

export interface RpcSuccessResult {
  ok: true;
  value: unknown;
  attachments?: Array<{ path: string[]; bytes: Uint8Array }>;
}

export interface RpcFailureResult {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export type RpcDispatchResult = RpcSuccessResult | RpcFailureResult;

export interface ParsedCloudSessionId {
  hubSessionId: string;
  remoteSessionId: string;
}

const CLOUD_SESSION_PREFIX = "cloud--";
const CLOUD_WORKSPACE_PREFIX = "cloud-ws-";
const CLOUD_EVENT_PREFIX = "cloud--";

export function isCloudWorkspaceId(id: unknown): id is string {
  return typeof id === "string" && id.startsWith(CLOUD_WORKSPACE_PREFIX);
}

export function encodeCloudWorkspaceId(rawId: string): string {
  const clean = rawId.replace(/^cloud-ws-/, "").replace(/[^A-Za-z0-9_-]/g, "_");
  return `${CLOUD_WORKSPACE_PREFIX}${clean}`;
}

export function decodeCloudWorkspaceRawId(workspaceId: string): string {
  return workspaceId.startsWith(CLOUD_WORKSPACE_PREFIX)
    ? workspaceId.slice(CLOUD_WORKSPACE_PREFIX.length)
    : workspaceId;
}

export function encodeCloudSessionId(hubSessionId: string, remoteSessionId: string): string {
  if (remoteSessionId.startsWith(CLOUD_SESSION_PREFIX)) return remoteSessionId;
  return `${CLOUD_SESSION_PREFIX}${hubSessionId}--${remoteSessionId}`;
}

export function decodeCloudSessionId(virtualSessionId: unknown): ParsedCloudSessionId | null {
  if (typeof virtualSessionId !== "string" || !virtualSessionId.startsWith(CLOUD_SESSION_PREFIX)) {
    return null;
  }
  const rest = virtualSessionId.slice(CLOUD_SESSION_PREFIX.length);
  const sep = rest.indexOf("--");
  if (sep <= 0 || sep + 2 >= rest.length) return null;
  return {
    hubSessionId: rest.slice(0, sep),
    remoteSessionId: rest.slice(sep + 2),
  };
}

export function encodeCloudEventId(hubSessionId: string, remoteEventId: string): string {
  return `${CLOUD_EVENT_PREFIX}${hubSessionId}--${remoteEventId}`;
}

export function decodeCloudEventId(eventId: unknown): { hubSessionId: string; remoteEventId: string } | null {
  if (typeof eventId !== "string" || !eventId.startsWith(CLOUD_EVENT_PREFIX)) return null;
  const rest = eventId.slice(CLOUD_EVENT_PREFIX.length);
  const sep = rest.indexOf("--");
  if (sep <= 0 || sep + 2 >= rest.length) return null;
  return {
    hubSessionId: rest.slice(0, sep),
    remoteEventId: rest.slice(sep + 2),
  };
}

const SESSION_ID_KEYS = new Set([
  "sessionId",
  "parentSessionId",
  "childSessionId",
  "parentSession",
  "ownerSessionId",
  "agentId",
  "workspaceFileScopeId",
]);

const SESSION_ID_ARRAY_KEYS = new Set([
  "sessionIds",
  "archivedSessionIds",
  "pinnedSessionIds",
]);

/**
 * Rewrites outbound payload values from `cloud--<hubId>--<remoteId>` back to `<remoteId>`.
 */
export function rewriteOutboundForSandbox(value: unknown, hubSessionId: string): unknown {
  if (typeof value === "string") {
    const parsed = decodeCloudSessionId(value);
    if (parsed && parsed.hubSessionId === hubSessionId) {
      return parsed.remoteSessionId;
    }
    const prefix = `dsh-resource://file/session/${CLOUD_SESSION_PREFIX}${hubSessionId}--`;
    if (value.includes(prefix)) {
      return value.replaceAll(prefix, "dsh-resource://file/session/");
    }
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = rewriteOutboundForSandbox(item, hubSessionId);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (value && typeof value === "object") {
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) return value;
    const obj = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const next = rewriteOutboundForSandbox(v, hubSessionId);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}

/**
 * Rewrites inbound response/stream values from `<remoteId>` to `cloud--<hubId>--<remoteId>`.
 */
export function rewriteInboundFromSandbox(value: unknown, hubSessionId: string, parentKey?: string): unknown {
  if (typeof value === "string") {
    if (parentKey && SESSION_ID_KEYS.has(parentKey) && value.length > 0) {
      return encodeCloudSessionId(hubSessionId, value);
    }
    if (value.includes("dsh-resource://file/session/")) {
      return value.replace(
        /dsh-resource:\/\/file\/session\/([^/]+)/g,
        (_m, sid: string) =>
          `dsh-resource://file/session/${encodeCloudSessionId(hubSessionId, sid)}`,
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (parentKey && SESSION_ID_ARRAY_KEYS.has(parentKey)) {
      return value.map((item) =>
        typeof item === "string" && item.length > 0 ? encodeCloudSessionId(hubSessionId, item) : item,
      );
    }
    let changed = false;
    const out = value.map((item) => {
      const next = rewriteInboundFromSandbox(item, hubSessionId);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (value && typeof value === "object") {
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) return value;
    const obj = value as Record<string, unknown>;
    // SessionControlBaseline: `{ projections: Record<SessionId, SessionProjectionBaseline> }`.
    // Must NOT match SessionProjectionBaseline (`{ asOfSeq, values }`) or SessionProjectionsValue (`{ kind, ... }`).
    if (parentKey === "projections" && !("kind" in obj) && !("asOfSeq" in obj) && !("values" in obj)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        out[encodeCloudSessionId(hubSessionId, k)] = rewriteInboundFromSandbox(v, hubSessionId);
      }
      return out;
    }
    // SessionWireHeader: `{ version, id: SessionId, createdAt, isSeeded, parentSession? }`
    const isWireHeader =
      parentKey === "header" ||
      (typeof obj.id === "string" && typeof obj.version === "number" && typeof obj.isSeeded === "boolean");
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (isWireHeader && k === "id" && typeof v === "string" && v.length > 0) {
        const encoded = encodeCloudSessionId(hubSessionId, v);
        if (encoded !== v) changed = true;
        out[k] = encoded;
        continue;
      }
      const next = rewriteInboundFromSandbox(v, hubSessionId, k);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}

const SKIP_SCAN_KEYS = new Set(["content", "query", "text", "data", "prompt"]);

/**
 * Recursively extracts a Cloud SessionId from any Typert RPC/stream `payload.args` object,
 * including nested `request.address.sessionId` (`session/page`, `session/events`, `session/follow`,
 * `session/observeEvent`), subagent addresses (`parentSessionId` / `childSessionId`),
 * `agentId` (`terminal/*`, `userQuestions/*`), and `workspaceFileScopeId` (`workspaceFiles/*`).
 */
export function findCloudSessionIdInArgs(args: unknown, depth = 0): ParsedCloudSessionId | null {
  if (!args || typeof args !== "object" || depth > 6) return null;
  if (args instanceof Uint8Array || args instanceof ArrayBuffer) return null;

  if (Array.isArray(args)) {
    for (const item of args) {
      const found = findCloudSessionIdInArgs(item, depth + 1);
      if (found) return found;
    }
    return null;
  }

  const record = args as Record<string, unknown>;
  for (const key of SESSION_ID_KEYS) {
    const parsed = decodeCloudSessionId(record[key]);
    if (parsed) return parsed;
  }
  for (const [k, v] of Object.entries(record)) {
    if (SKIP_SCAN_KEYS.has(k) || v === null || typeof v !== "object") continue;
    const found = findCloudSessionIdInArgs(v, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Creates a RemoteError-compatible Error instance whose fields match `@deepseek-ai/dsh-typert-protocol`
 * so `dsh-api-gateway` forwards its code & details intact over the stream wire.
 */
export class CloudRemoteError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "RemoteError";
    this.code = code;
    this.details = details;
  }
}

interface PendingStream {
  queue: Array<{ kind: "item"; value: unknown } | { kind: "end" } | { kind: "error"; error: Error }>;
  waiter: (() => void) | null;
  closed: boolean;
}

/**
 * AsyncIterable queue backed by a remote `remote.mux` logical stream.
 */
function createStreamChannel() {
  const state: PendingStream = { queue: [], waiter: null, closed: false };

  const wake = () => {
    const w = state.waiter;
    state.waiter = null;
    w?.();
  };

  return {
    push(value: unknown) {
      if (state.closed) return;
      state.queue.push({ kind: "item", value });
      wake();
    },
    end() {
      if (state.closed) return;
      state.closed = true;
      state.queue.push({ kind: "end" });
      wake();
    },
    fail(error: Error) {
      if (state.closed) return;
      state.closed = true;
      state.queue.push({ kind: "error", error });
      wake();
    },
    async *iterate(signal?: AbortSignal, onCancel?: () => void): AsyncIterable<unknown> {
      const onAbort = () => {
        onCancel?.();
        if (!state.closed) {
          state.closed = true;
          state.queue.push({ kind: "end" });
          wake();
        }
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        while (true) {
          while (state.queue.length > 0) {
            const entry = state.queue.shift()!;
            if (entry.kind === "item") {
              yield entry.value;
            } else if (entry.kind === "end") {
              return;
            } else {
              throw entry.error;
            }
          }
          if (state.closed) return;
          await new Promise<void>((resolve) => {
            state.waiter = resolve;
          });
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
        if (!state.closed) {
          onCancel?.();
          state.closed = true;
        }
      }
    },
  };
}

export class CloudSandboxLink {
  readonly hubSessionId: string;
  private readonly getSettings: () => SandboxLinkSettings;
  private readonly fetchImpl: typeof fetch;
  private ws: WebSocket | null = null;
  private wsConnectPromise: Promise<WebSocket> | null = null;
  private nextStreamSeq = 1;
  private nextRpcSeq = 1;
  private readonly streams = new Map<string, ReturnType<typeof createStreamChannel>>();
  private disposed = false;
  remoteEventClientId: string | null = null;

  constructor(
    hubSessionId: string,
    getSettings: () => SandboxLinkSettings,
    fetchImpl: typeof fetch = globalThis.fetch,
  ) {
    this.hubSessionId = hubSessionId;
    this.getSettings = getSettings;
    this.fetchImpl = fetchImpl;
  }

  private buildHttpBase(): string {
    const { hubUrl } = this.getSettings();
    return `${hubUrl.replace(/\/+$/, "")}/sessions/${encodeURIComponent(this.hubSessionId)}`;
  }

  private buildWsMuxUrl(): string {
    const { hubUrl, userToken } = this.getSettings();
    const parsed = new URL(hubUrl);
    const proto = parsed.protocol === "https:" ? "wss:" : "ws:";
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return `${proto}//${parsed.host}${basePath}/sessions/${encodeURIComponent(this.hubSessionId)}/api/remote.mux?token=${encodeURIComponent(userToken)}`;
  }

  async rpc(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<RpcDispatchResult> {
    const { userToken } = this.getSettings();
    const rpcId = `cloud-rpc-${Date.now()}-${this.nextRpcSeq++}`;
    const rewrittenPayload = rewriteOutboundForSandbox(payload, this.hubSessionId);
    const url = `${this.buildHttpBase()}/api/${endpoint}`;

    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type: "client-request",
          rpcId,
          method: endpoint,
          payload: rewrittenPayload,
        }),
        signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        return {
          ok: false,
          error: {
            code: "cloud/upstream-http",
            message: `Cloud sandbox HTTP ${response.status} on ${endpoint}: ${text.slice(0, 240)}`,
            details: { status: response.status, hubSessionId: this.hubSessionId, endpoint },
          },
        };
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("multipart/form-data")) {
        const form = await response.formData();
        const rawMeta = form.get("metadata");
        const meta = JSON.parse(typeof rawMeta === "string" ? rawMeta : "{}") as {
          result?: RpcDispatchResult;
          attachments?: Array<{ path: string[]; part: string }>;
        };
        const res = meta.result;
        if (!res) {
          return {
            ok: false,
            error: { code: "cloud/invalid-response", message: `Missing multipart metadata result for ${endpoint}` },
          };
        }
        if (!res.ok) return res;
        const attachments: Array<{ path: string[]; bytes: Uint8Array }> = [];
        for (const item of meta.attachments ?? []) {
          const part = form.get(item.part);
          if (part && typeof part !== "string") {
            const buf = new Uint8Array(await part.arrayBuffer());
            attachments.push({ path: item.path, bytes: buf });
          }
        }
        return {
          ok: true,
          value: rewriteInboundFromSandbox(res.value, this.hubSessionId),
          ...(attachments.length > 0 ? { attachments } : {}),
        };
      }

      const envelope = (await response.json()) as { result?: RpcDispatchResult };
      const res = envelope?.result;
      if (!res) {
        return {
          ok: false,
          error: { code: "cloud/invalid-response", message: `Missing result envelope for ${endpoint}` },
        };
      }
      if (!res.ok) return res;
      return {
        ok: true,
        value: rewriteInboundFromSandbox(res.value, this.hubSessionId),
      };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "cloud/transport-failed",
          message: err instanceof Error ? err.message : String(err),
          details: { hubSessionId: this.hubSessionId, endpoint },
        },
      };
    }
  }

  private ensureSocket(): Promise<WebSocket> {
    if (this.disposed) {
      return Promise.reject(new Error(`CloudSandboxLink(${this.hubSessionId}) is disposed`));
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve(this.ws);
    }
    if (this.wsConnectPromise) {
      return this.wsConnectPromise;
    }

    const wsUrl = this.buildWsMuxUrl();
    const promise = new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error(`Timed out connecting to cloud sandbox mux (${this.hubSessionId})`));
        }
      }, 15_000);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        if (!settled) {
          settled = true;
          resolve(ws);
        }
      });

      ws.addEventListener("message", (ev) => {
        let msg: {
          type?: string;
          streamId?: string;
          value?: unknown;
          error?: { code?: string; message?: string; details?: Record<string, unknown> };
        };
        try {
          msg = JSON.parse(String(ev.data)) as typeof msg;
        } catch {
          return;
        }
        const streamId = msg.streamId;
        if (!streamId) return;
        const ch = this.streams.get(streamId);
        if (!ch) return;

        if (msg.type === "item") {
          ch.push(msg.value);
        } else if (msg.type === "end") {
          this.streams.delete(streamId);
          ch.end();
        } else if (msg.type === "error") {
          this.streams.delete(streamId);
          ch.fail(
            new CloudRemoteError(
              msg.error?.code || "cloud/stream-error",
              msg.error?.message || "Cloud stream failed",
              msg.error?.details || {},
            ),
          );
        }
      });

      const handleDisconnect = (reason: string) => {
        clearTimeout(timer);
        if (this.ws === ws) {
          this.ws = null;
          this.remoteEventClientId = null;
        }
        if (!settled) {
          settled = true;
          reject(new Error(reason));
        }
        for (const [id, ch] of this.streams.entries()) {
          this.streams.delete(id);
          ch.fail(new CloudRemoteError("cloud/disconnected", reason, { hubSessionId: this.hubSessionId }));
        }
      };

      ws.addEventListener("error", () => handleDisconnect(`Cloud sandbox WebSocket error (${this.hubSessionId})`));
      ws.addEventListener("close", (ev) =>
        handleDisconnect(`Cloud sandbox WebSocket closed (${ev.code})`),
      );
    }).finally(() => {
      if (this.wsConnectPromise === promise) {
        this.wsConnectPromise = null;
      }
    });

    this.wsConnectPromise = promise;
    return promise;
  }

  /**
   * Opens a multiplexed Typert stream on the remote cloud sandbox.
   * Rewrites outbound `payload` & `uplink`, and inbound yielded items unless `raw` is true.
   */
  async openStream(
    endpoint: string,
    payload: unknown,
    uplink?: AsyncIterable<unknown>,
    signal?: AbortSignal,
    options?: { raw?: boolean },
  ): Promise<AsyncIterable<unknown>> {
    const streamId = `cs-${this.nextStreamSeq++}`;
    const outPayload = options?.raw
      ? payload
      : rewriteOutboundForSandbox(payload, this.hubSessionId);
    const openFrame = JSON.stringify({
      type: "open",
      streamId,
      endpoint,
      payload: outPayload,
    });

    let ws!: WebSocket;
    let channel!: ReturnType<typeof createStreamChannel>;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const candidate = await this.ensureSocket();
        if (candidate.readyState !== WebSocket.OPEN) {
          throw new Error(`WebSocket not open (readyState=${candidate.readyState})`);
        }
        const ch = createStreamChannel();
        this.streams.set(streamId, ch);
        candidate.send(openFrame);
        ws = candidate;
        channel = ch;
        break;
      } catch (err) {
        this.streams.delete(streamId);
        const canRetry = attempt === 0 && !this.disposed && !signal?.aborted;
        if (!canRetry) {
          throw err;
        }
        if (this.ws) {
          const stale = this.ws;
          this.ws = null;
          this.remoteEventClientId = null;
          try {
            stale.close();
          } catch {
            // ignore
          }
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }

    // Forward client->sandbox uplink items (e.g. PTY keystrokes for terminal/attach)
    if (uplink) {
      void (async () => {
        try {
          for await (const item of uplink) {
            if (signal?.aborted || ws.readyState !== WebSocket.OPEN) break;
            ws.send(
              JSON.stringify({
                type: "item",
                streamId,
                value: options?.raw ? item : rewriteOutboundForSandbox(item, this.hubSessionId),
              }),
            );
          }
          if (!signal?.aborted && ws.readyState === WebSocket.OPEN && this.streams.has(streamId)) {
            ws.send(JSON.stringify({ type: "end", streamId }));
          }
        } catch {
          // uplink closed or aborted
        }
      })();
    }

    const cancelRemote = () => {
      if (this.streams.delete(streamId) && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "cancel", streamId }));
        } catch {
          // ignore
        }
      }
    };

    const rawIter = channel.iterate(signal, cancelRemote);
    if (options?.raw) return rawIter;

    const hubSessionId = this.hubSessionId;
    return (async function* () {
      for await (const item of rawIter) {
        yield rewriteInboundFromSandbox(item, hubSessionId);
      }
    })();
  }

  dispose(): void {
    this.disposed = true;
    for (const [, ch] of this.streams.entries()) {
      ch.end();
    }
    this.streams.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}
