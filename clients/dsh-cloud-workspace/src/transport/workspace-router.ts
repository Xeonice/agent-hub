import type {
  AgentGatewayStatusResponse,
  CloudLlmProtocol,
  CloudLlmProvidersResponse,
  CloudLlmProviderView,
  CloudWorkspaceInit,
  CreateSessionRequest,
  CreateSessionResponse,
  EventLogEntry,
  GetEventsResponse,
  SandboxLifecycleStatus,
  SchedulingDecision,
  SchedulingPolicy,
  SessionSummary,
  TenantUsageSummary,
  TestCloudLlmProviderResponse,
  UpsertCloudLlmProviderRequest,
  WorkspaceMode,
  WorkspaceSnapshotSummary,
} from "../shared/types.js";
import { sanitizeCordisProfile } from "./sanitize-profile.js";

export interface TransportConnection {
  mode: WorkspaceMode;
  sessionId: string;
  httpBaseUrl: string;
  muxUrl: string;
  headers: Record<string, string>;
  status: SandboxLifecycleStatus;
  reused?: boolean;
  schedulingPolicy?: SchedulingPolicy;
  schedulingDecision?: SchedulingDecision;
  forkedFromSandboxId?: string;
}

export interface LocalWorkspaceTarget {
  mode: "local";
  directory: string;
  /** Local daemon URL, e.g. http://127.0.0.1:3080 (spawned by Electron/Tauri host) */
  daemonBaseUrl: string;
  localSessionId?: string;
}

export interface CloudWorkspaceTarget {
  mode: "cloud";
  title?: string;
  template?: string;
  workspace: CloudWorkspaceInit;
  existingSessionId?: string;
  lastSeq?: number;
  schedulingPolicy?: SchedulingPolicy;
  idempotencyKey?: string;
}

export type WorkspaceTarget = LocalWorkspaceTarget | CloudWorkspaceTarget;

export interface WorkspaceRouterOptions {
  hubBaseUrl: string;
  getAuthToken: () => Promise<string> | string;
  fetchImpl?: typeof fetch;
}

function toWebSocketUrl(httpUrl: string, path: string, query?: Record<string, string>): string {
  const url = new URL(path, httpUrl.endsWith("/") ? httpUrl : `${httpUrl}/`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

/**
 * Thin client-side WorkspaceRouter that lets a single `dsh` UI seamlessly drive
 * both Local Workspaces (`127.0.0.1:{port}`) and Cloud Workspaces (Hub `/sessions/:id`).
 */
export class WorkspaceRouter {
  private readonly hubBaseUrl: string;
  private readonly getAuthToken: () => Promise<string> | string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: WorkspaceRouterOptions) {
    this.hubBaseUrl = opts.hubBaseUrl.replace(/\/+$/, "");
    this.getAuthToken = opts.getAuthToken;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  async connect(target: WorkspaceTarget): Promise<TransportConnection> {
    if (target.mode === "local") {
      const base = target.daemonBaseUrl.replace(/\/+$/, "");
      return {
        mode: "local",
        sessionId: target.localSessionId ?? `local:${target.directory}`,
        httpBaseUrl: base,
        muxUrl: toWebSocketUrl(base, "/api/remote.mux"),
        headers: {},
        status: "running",
      };
    }

    const token = await this.getAuthToken();
    const authHeaders = { Authorization: `Bearer ${token}` };

    if (target.existingSessionId) {
      const base = `${this.hubBaseUrl}/sessions/${encodeURIComponent(target.existingSessionId)}`;
      const query: Record<string, string> = {};
      if (target.lastSeq !== undefined) {
        query.last_seq = String(target.lastSeq);
      }
      const res = await this.fetchImpl(
        `${this.hubBaseUrl}/api/sessions/${encodeURIComponent(target.existingSessionId)}`,
        { headers: authHeaders },
      );
      if (!res.ok) {
        throw new Error(`Failed to fetch cloud session (${res.status}): ${await res.text()}`);
      }
      const summary = (await res.json()) as SessionSummary;
      return {
        mode: "cloud",
        sessionId: summary.sessionId,
        httpBaseUrl: base,
        muxUrl: toWebSocketUrl(base, "api/remote.mux", query),
        headers: authHeaders,
        status: summary.status,
      };
    }

    const payload: CreateSessionRequest = {
      workspaceMode: "cloud",
      title: target.title,
      template: target.template,
      workspace: target.workspace,
      profileSync: { useCloudProfile: true },
      ...(target.schedulingPolicy ? { schedulingPolicy: target.schedulingPolicy } : {}),
      ...(target.idempotencyKey ? { idempotencyKey: target.idempotencyKey } : {}),
    };

    const reqHeaders: Record<string, string> = {
      ...authHeaders,
      "Content-Type": "application/json",
    };
    if (target.idempotencyKey) {
      reqHeaders["Idempotency-Key"] = target.idempotencyKey;
    }

    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/sessions`, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      throw new Error(`Failed to create cloud session (${res.status}): ${await res.text()}`);
    }

    const created = (await res.json()) as CreateSessionResponse;
    return {
      mode: "cloud",
      sessionId: created.sessionId,
      httpBaseUrl: created.httpBaseUrl,
      muxUrl: created.muxUrl,
      headers: authHeaders,
      status: created.status,
      reused: created.reused,
      schedulingPolicy: created.schedulingPolicy,
      schedulingDecision: created.schedulingDecision,
      forkedFromSandboxId: created.forkedFromSandboxId,
    };
  }

  /**
   * 50ms instant history read from Hub PostgreSQL without waking a paused cloud sandbox.
   */
  async fetchCloudHistory(sessionId: string, afterSeq = 0): Promise<EventLogEntry[]> {
    const token = await this.getAuthToken();
    const url = `${this.hubBaseUrl}/api/sessions/${encodeURIComponent(sessionId)}/events?afterSeq=${afterSeq}`;
    const res = await this.fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch history (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as GetEventsResponse;
    return body.events;
  }

  /**
   * Lists cloud sessions for sidebar aggregation alongside `[LOCAL]` sessions.
   */
  async listCloudSessions(): Promise<SessionSummary[]> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/sessions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to list cloud sessions (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as { sessions: SessionSummary[] };
    return body.sessions;
  }

  /**
   * Syncs local `cordis.yml` to Hub `user_profiles` AFTER stripping all plaintext secrets.
   */
  async syncSanitizedProfile(rawCordisYml: string): Promise<{ strippedKeys: string[]; plugins: string[] }> {
    const { sanitizedYml, strippedKeys, plugins } = sanitizeCordisProfile(rawCordisYml);
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/profile`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cordisYml: sanitizedYml, plugins }),
    });
    if (!res.ok) {
      throw new Error(`Failed to sync profile (${res.status}): ${await res.text()}`);
    }
    return { strippedKeys, plugins };
  }

  async pauseSession(sessionId: string): Promise<{ status: string }> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/sessions/${encodeURIComponent(sessionId)}/pause`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to pause session (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as { status: string };
  }

  async resumeSession(sessionId: string): Promise<{ status: string }> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/sessions/${encodeURIComponent(sessionId)}/resume`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to resume session (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as { status: string };
  }

  async deleteSession(sessionId: string): Promise<{ status: string }> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to delete session (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as { status: string };
  }

  async listCloudWorkspaces(): Promise<WorkspaceSnapshotSummary[]> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/workspaces`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to list cloud workspaces (${res.status}): ${await res.text()}`);
    }
    const body = (await res.json()) as { workspaces: WorkspaceSnapshotSummary[] };
    return body.workspaces;
  }

  async triggerWorkspaceSnapshot(
    sessionId: string,
  ): Promise<{ ok: boolean; workspaceId: string; snapshot: WorkspaceSnapshotSummary | null }> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(
      `${this.hubBaseUrl}/api/sessions/${encodeURIComponent(sessionId)}/snapshot`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    if (!res.ok) {
      throw new Error(`Failed to snapshot workspace (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as {
      ok: boolean;
      workspaceId: string;
      snapshot: WorkspaceSnapshotSummary | null;
    };
  }

  async getTenantUsage(): Promise<TenantUsageSummary> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/usage`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch usage (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as TenantUsageSummary;
  }

  async getMetricsSummary(): Promise<Record<string, unknown>> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/metrics/summary`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch metrics (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async listLlmProviders(): Promise<CloudLlmProvidersResponse> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/llm/providers`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to list LLM providers (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as CloudLlmProvidersResponse;
  }

  async getAgentGatewayStatus(): Promise<AgentGatewayStatusResponse> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/llm/gateway`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch Agent Gateway status (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as AgentGatewayStatusResponse;
  }

  async upsertLlmProvider(
    providerId: string,
    payload: UpsertCloudLlmProviderRequest,
  ): Promise<{ provider: CloudLlmProviderView; sandboxSync?: { synced: number; failed: number } }> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(
      `${this.hubBaseUrl}/api/llm/providers/${encodeURIComponent(providerId)}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
    );
    if (!res.ok) {
      throw new Error(`Failed to save LLM provider (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as {
      provider: CloudLlmProviderView;
      sandboxSync?: { synced: number; failed: number };
    };
  }

  async deleteLlmProvider(providerId: string): Promise<{ deleted: boolean }> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(
      `${this.hubBaseUrl}/api/llm/providers/${encodeURIComponent(providerId)}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    if (!res.ok) {
      throw new Error(`Failed to delete LLM provider (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as { deleted: boolean };
  }

  async testLlmProvider(
    providerId: string,
    override?: { upstreamBaseUrl?: string; apiKey?: string; protocol?: CloudLlmProtocol; modelId?: string },
  ): Promise<TestCloudLlmProviderResponse> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(
      `${this.hubBaseUrl}/api/llm/providers/${encodeURIComponent(providerId)}/test`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(override ?? {}),
      },
    );
    if (!res.ok) {
      throw new Error(`Failed to test LLM provider (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as TestCloudLlmProviderResponse;
  }

  async syncLlmToSandboxes(): Promise<{ synced: number; failed: number }> {
    const token = await this.getAuthToken();
    const res = await this.fetchImpl(`${this.hubBaseUrl}/api/llm/sync-sandboxes`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`Failed to sync sandboxes (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as { synced: number; failed: number };
  }
}
