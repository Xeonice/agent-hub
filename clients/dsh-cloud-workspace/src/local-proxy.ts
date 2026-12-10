import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { Readable } from "node:stream";

export interface ProxyTargetConfig {
  getSettings(): { hubUrl: string; userToken: string };
}

export interface DshWebServerLike {
  readonly origin?: string;
  readonly protocol?: string;
  readonly port?: number;
  register(route: {
    kind: "exact" | "prefix";
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  }): () => Promise<void> | void;
  registerUpgrade(route: {
    path: string;
    handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>;
  }): () => Promise<void> | void;
}

export function resolveWebServerOrigin(webServer: DshWebServerLike): string {
  try {
    if (typeof webServer.origin === "string" && webServer.origin) {
      return webServer.origin.replace(/\/+$/, "");
    }
  } catch {
    // webServer.origin throws if accessed before listen() completes
  }
  try {
    if (typeof webServer.port === "number" && webServer.port > 0) {
      const proto = typeof webServer.protocol === "string" && webServer.protocol ? webServer.protocol : "http:";
      return `${proto}//127.0.0.1:${webServer.port}`;
    }
  } catch {
    // ignore
  }
  return "";
}

const SKIP_REQ_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "authorization",
  "cookie",
  "origin",
  "accept-encoding",
]);

const SKIP_RES_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
  "set-cookie",
]);

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function buildRawUpgradeHandler(
  sessionId: string,
  target: ProxyTargetConfig,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req, clientSocket, head) => {
    const { hubUrl, userToken } = target.getSettings();
    let parsedHub: URL;
    try {
      parsedHub = new URL(hubUrl);
    } catch {
      clientSocket.destroy();
      return;
    }

    const isTls = parsedHub.protocol === "https:";
    const port = parsedHub.port ? Number(parsedHub.port) : isTls ? 443 : 80;
    const rawUrl = req.url || `/cloud-sessions/${encodeURIComponent(sessionId)}/api/remote.mux`;
    const prefix = `/cloud-sessions/${encodeURIComponent(sessionId)}`;
    const subPath = rawUrl.startsWith(prefix) ? rawUrl.slice(prefix.length) : "/api/remote.mux";
    const upstreamPath = `/sessions/${encodeURIComponent(sessionId)}${subPath.startsWith("/") ? subPath : `/${subPath}`}`;

    const upstream = isTls
      ? tls.connect({ host: parsedHub.hostname, port, servername: parsedHub.hostname })
      : net.connect({ host: parsedHub.hostname, port });

    const headerLines: string[] = [
      `GET ${upstreamPath} HTTP/1.1`,
      `Host: ${parsedHub.host}`,
      `Authorization: Bearer ${userToken}`,
    ];
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "authorization" || lower === "cookie" || v === undefined) {
        continue;
      }
      headerLines.push(`${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
    }
    headerLines.push("", "");

    upstream.once("connect", () => {
      upstream.write(headerLines.join("\r\n"));
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.on("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        clientSocket.destroy();
      }
    });
    clientSocket.on("error", () => upstream.destroy());
    clientSocket.on("close", () => upstream.destroy());
    upstream.on("close", () => clientSocket.destroy());
  };
}

/**
 * Mounts a same-origin HTTP + WebSocket tunnel at `/cloud-sessions/:id/*` on local `dsh web`
 * forwarding to Hub `/sessions/:id/*` with server-side `Authorization: Bearer <token>`.
 * Eliminates cross-site cookie blocking when local `127.0.0.1:3080` embeds a remote Hub sandbox.
 */
export function attachLocalCloudSessionProxy(
  webServer: DshWebServerLike,
  target: ProxyTargetConfig,
): { ensureUpgradeRoute(sessionId: string): void; dispose(): void } {
  const upgradeDisposers = new Map<string, () => Promise<void> | void>();

  const ensureUpgradeRoute = (sessionId: string) => {
    const cleanId = sessionId.trim();
    if (!cleanId || upgradeDisposers.has(cleanId)) return;
    const path = `/cloud-sessions/${encodeURIComponent(cleanId)}/api/remote.mux`;
    try {
      const dispose = webServer.registerUpgrade({
        path,
        handler: buildRawUpgradeHandler(cleanId, target),
      });
      upgradeDisposers.set(cleanId, dispose);
    } catch {
      // ignore duplicate registration
    }
  };

  const disposeHttp = webServer.register({
    kind: "prefix",
    path: "/cloud-sessions",
    handler: async (req, res) => {
      const rawUrl = req.url || "/cloud-sessions";
      const match = /^\/cloud-sessions\/([^/?]+)(\/.*|\?.*)?$/.exec(rawUrl);
      if (!match) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Cloud session path expected: /cloud-sessions/:sessionId/");
        return;
      }

      const sessionId = decodeURIComponent(match[1] ?? "");
      const rest = match[2] ?? "";
      ensureUpgradeRoute(sessionId);

      // Ensure trailing slash on session root so relative `./assets/*` and `./api/*` resolve cleanly
      if (rest === "" || rest.startsWith("?")) {
        res.writeHead(302, { Location: `/cloud-sessions/${encodeURIComponent(sessionId)}/${rest}` });
        res.end();
        return;
      }

      const { hubUrl, userToken } = target.getSettings();
      const upstreamUrl = `${hubUrl.replace(/\/+$/, "")}/sessions/${encodeURIComponent(sessionId)}${rest}`;

      const method = (req.method || "GET").toUpperCase();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${userToken}`,
      };
      for (const [k, v] of Object.entries(req.headers)) {
        if (SKIP_REQ_HEADERS.has(k.toLowerCase()) || v === undefined) continue;
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
      }

      const hasBody = method !== "GET" && method !== "HEAD";
      const bodyBuf = hasBody ? await readBody(req) : undefined;

      try {
        const upstreamRes = await fetch(upstreamUrl, {
          method,
          headers,
          body: bodyBuf && bodyBuf.length > 0 ? new Uint8Array(bodyBuf) : undefined,
          redirect: "manual",
        });

        const outHeaders: Record<string, string> = {};
        upstreamRes.headers.forEach((value, key) => {
          const lower = key.toLowerCase();
          if (SKIP_RES_HEADERS.has(lower)) return;
          if (lower === "location" && value.startsWith(`/sessions/${encodeURIComponent(sessionId)}`)) {
            outHeaders[key] = value.replace(
              `/sessions/${encodeURIComponent(sessionId)}`,
              `/cloud-sessions/${encodeURIComponent(sessionId)}`,
            );
            return;
          }
          outHeaders[key] = value;
        });

        res.writeHead(upstreamRes.status, outHeaders);
        if (!upstreamRes.body) {
          res.end();
          return;
        }
        Readable.fromWeb(upstreamRes.body as unknown as import("node:stream/web").ReadableStream).pipe(res);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "text/plain" });
        }
        res.end(`Hub proxy error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });

  return {
    ensureUpgradeRoute,
    dispose() {
      void disposeHttp();
      for (const fn of upgradeDisposers.values()) {
        void fn();
      }
      upgradeDisposers.clear();
    },
  };
}
