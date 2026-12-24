import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { WorkspaceRouter } from "./transport/index.js";
import type {
  AgentGatewayStatusResponse,
  CloudLlmProviderView,
  CloudWorkspaceInit,
  SandboxLifecycleStatus,
  SchedulingPolicy,
  SessionSummary as HubSessionSummary,
  WorkspaceSnapshotSummary,
} from "./shared/types.js";
import {
  CloudSandboxLink,
  decodeCloudEventId,
  decodeCloudSessionId,
  decodeCloudWorkspaceRawId,
  encodeCloudEventId,
  encodeCloudSessionId,
  encodeCloudWorkspaceId,
  isCloudWorkspaceId,
  rewriteInboundFromSandbox,
  type RpcDispatchResult,
  type SandboxLinkSettings,
} from "./sandbox-link.js";

export interface NativeWorkspaceView {
  readonly workspaceId: string;
  readonly path: string;
  readonly title: string;
  readonly sessionIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NativeSessionSummary {
  readonly sessionId: string;
  readonly updatedAt: number;
  readonly agentAvailable: boolean;
  readonly formatStatus?: "current" | "migration-required";
  readonly running: boolean;
  readonly blank: boolean;
  readonly parentSessionId?: string;
  readonly origin?: "subagent";
  readonly cwd?: string;
  readonly projections?: unknown;
}

export interface CloudWorkspaceEntry {
  readonly workspaceId: string; // e.g. "cloud-ws-default" or "cloud-ws-ws_41c47bf50cbb"
  readonly rawWorkspaceId: string; // e.g. "default" or "ws_41c47bf50cbb"
  title: string;
  path: string;
  hubSessionId?: string; // active/paused Hub sandbox ID bound to this cloud workspace
  hubStatus?: SandboxLifecycleStatus | "idle";
  initSpec?: CloudWorkspaceInit;
  sessionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export type WorkspaceFollowBroadcast =
  | { type: "upsert"; workspace: NativeWorkspaceView }
  | { type: "remove"; workspaceId: string }
  | { type: "archived"; archivedSessionIds: string[] }
  | { type: "pinned"; pinnedSessionIds: string[] };

interface PersistedBridgeState {
  customTitles: Record<string, string>;
  archivedSessionIds: string[];
  pinnedSessionIds: string[];
  /** Cloud workspaces explicitly registered by the user (e.g. git/empty before first session). */
  registeredWorkspaces: Array<{
    workspaceId: string;
    rawWorkspaceId: string;
    title: string;
    initSpec?: CloudWorkspaceInit;
    createdAt: string;
  }>;
  /** Remembered Hub sandbox -> cloud workspace binding. */
  workspaceByHubSession: Record<string, string>;
}

export interface CloudModelReasoningEffort {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface CloudModelReasoning {
  readonly efforts: readonly CloudModelReasoningEffort[];
  readonly defaultEffort?: string;
}

export interface CloudModelCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly reasoning?: CloudModelReasoning;
  readonly badge?: unknown;
}

export interface CloudModelProviderGroup {
  readonly id: string;
  readonly name: string;
  readonly models: readonly CloudModelCatalogModel[];
}

export interface CloudModelCatalogFailure {
  readonly id: string;
  readonly name: string;
  readonly message: string;
}

export interface CloudModelCatalog {
  readonly default: {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
  };
  readonly routableProviders: readonly string[];
  readonly groups: readonly CloudModelProviderGroup[];
  readonly failures: readonly CloudModelCatalogFailure[];
}

const DEFAULT_CLOUD_WORKSPACE_ID = "cloud-ws-default";
const DEFAULT_CLOUD_WORKSPACE_TITLE = "☁️ 云端";
const CLOUD_AGENT_GATEWAY_PROVIDER_ID = "agent-gateway";
const CLOUD_AGENT_GATEWAY_DISPLAY_NAME = "☁️ Agent Gateway";

const CLOUD_MODEL_EVENTS = new Set([
  "llm/adapters-updated",
  "llm/models-updated",
  "settings/document-updated",
  "credentials/record-updated",
  "credentials/reference-updated",
]);

const REASONING_MODEL_PATTERN =
  /(deepseek[-_.]?(v[34]|r1|reasoner|chat|coder|flash)|claude[-_.]?(opus|sonnet|haiku)[-_.]?4|claude[-_.]?3[.-]?7|\bgpt[-_.]?5|\bo[34]([-_.]mini|[-_.]pro)?\b|gemini[-_.]?(2\.5|3)|qwen[-_.]?[34]|qwq|kimi[-_.]?k[23]|glm[-_.]?[45]|minimax[-_.]?m[123]|grok[-_.]?[34])/i;

const STANDARD_CLOUD_REASONING: CloudModelReasoning = {
  efforts: [
    { id: "off", name: "Off" },
    { id: "low", name: "Low" },
    { id: "medium", name: "Medium" },
    { id: "high", name: "High" },
  ],
};

function isCallableModelId(id: unknown): id is string {
  return typeof id === "string" && id.trim().length > 0 && !id.includes("*");
}

function buildFallbackCloudCatalogModel(
  id: string,
  name?: string,
  explicitReasoning?: boolean,
): CloudModelCatalogModel {
  const cleanId = id.trim();
  const hasReasoning = explicitReasoning ?? REASONING_MODEL_PATTERN.test(cleanId);
  return {
    id: cleanId,
    name: (name && name.trim()) || cleanId,
    ...(hasReasoning ? { reasoning: STANDARD_CLOUD_REASONING } : {}),
  };
}

export function buildCloudCatalogFromHub(
  gateway: AgentGatewayStatusResponse | null,
  cloudProviders: readonly CloudLlmProviderView[],
  defaultSelection?: { providerId: string; modelId: string } | null,
): CloudModelCatalog {
  const groups: CloudModelProviderGroup[] = [];
  const failures: CloudModelCatalogFailure[] = [];

  if (gateway?.enabled) {
    if (gateway.healthy) {
      const seen = new Set<string>();
      const models: CloudModelCatalogModel[] = [];
      for (const m of gateway.models ?? []) {
        if (!isCallableModelId(m?.id)) continue;
        const cleanId = m.id.trim();
        if (seen.has(cleanId)) continue;
        seen.add(cleanId);
        models.push(buildFallbackCloudCatalogModel(cleanId));
      }
      if (models.length > 0) {
        groups.push({
          id: CLOUD_AGENT_GATEWAY_PROVIDER_ID,
          name: CLOUD_AGENT_GATEWAY_DISPLAY_NAME,
          models,
        });
      }
    } else if (gateway.error) {
      failures.push({
        id: CLOUD_AGENT_GATEWAY_PROVIDER_ID,
        name: CLOUD_AGENT_GATEWAY_DISPLAY_NAME,
        message: gateway.error,
      });
    }
  }

  const existingIds = new Set(groups.map((g) => g.id));
  for (const p of cloudProviders) {
    if (!p.enabled || !p.hasApiKey || existingIds.has(p.id)) continue;
    const models = (p.models ?? [])
      .filter((m) => isCallableModelId(m?.id))
      .map((m) => buildFallbackCloudCatalogModel(m.id, m.name, m.reasoning));
    if (models.length === 0) continue;
    groups.push({
      id: p.id,
      name: p.displayName.startsWith("☁️") ? p.displayName : `☁️ ${p.displayName}`,
      models,
    });
    existingIds.add(p.id);
  }

  const firstGroup = groups[0];
  const firstModel = firstGroup?.models[0];
  let def = firstGroup && firstModel
    ? { provider: firstGroup.id, model: firstModel.id }
    : { provider: CLOUD_AGENT_GATEWAY_PROVIDER_ID, model: "" };

  if (
    defaultSelection?.providerId &&
    defaultSelection?.modelId &&
    groups.some(
      (g) =>
        g.id === defaultSelection.providerId &&
        g.models.some((m) => m.id === defaultSelection.modelId),
    )
  ) {
    def = { provider: defaultSelection.providerId, model: defaultSelection.modelId };
  }

  return {
    default: def,
    routableProviders: groups.map((g) => g.id),
    groups,
    failures,
  };
}

const API_SESSION_STRING_ARG_EVENTS = new Set([
  "api-session/activity",
  "api-session/status",
  "api-session/error",
  "api-session/removed",
]);

function defaultStatePath(): string {
  const dshHome = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(dshHome, "cloud-bridge-state.json");
}

function loadState(statePath: string): PersistedBridgeState {
  const empty: PersistedBridgeState = {
    customTitles: {},
    archivedSessionIds: [],
    pinnedSessionIds: [],
    registeredWorkspaces: [],
    workspaceByHubSession: {},
  };
  if (!existsSync(statePath)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<PersistedBridgeState>;
    return {
      customTitles: parsed.customTitles && typeof parsed.customTitles === "object" ? parsed.customTitles : {},
      archivedSessionIds: Array.isArray(parsed.archivedSessionIds) ? parsed.archivedSessionIds : [],
      pinnedSessionIds: Array.isArray(parsed.pinnedSessionIds) ? parsed.pinnedSessionIds : [],
      registeredWorkspaces: Array.isArray(parsed.registeredWorkspaces) ? parsed.registeredWorkspaces : [],
      workspaceByHubSession:
        parsed.workspaceByHubSession && typeof parsed.workspaceByHubSession === "object"
          ? parsed.workspaceByHubSession
          : {},
    };
  } catch {
    return empty;
  }
}

function formatCloudTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim() || "云端";
  if (trimmed.startsWith("☁️")) return trimmed;
  if (trimmed === "云端" || trimmed === "默认工作区") return "☁️ 云端";
  return `☁️ ${trimmed}`;
}

export interface CloudBridgeOptions {
  getSettings: () => SandboxLinkSettings;
  statePath?: string;
  fetchImpl?: typeof fetch;
  /** Disable background Hub sync timer in unit tests. */
  disableAutoSync?: boolean;
}

interface PendingCloudWaterfall {
  readonly hubSessionId: string;
  readonly cloudEventId: string;
  readonly remoteEventId: string;
  readonly frame: Record<string, unknown>;
  readonly deliveredTo: Set<(frame: Record<string, unknown>) => void>;
  nextReplies: number;
}

/**
 * Coordinates the native `dsh` Workspace + Session bridge to Agent Platform Hub:
 *  - Projects Hub cloud workspaces directly into `workspace/follow` (sidebar + New Session picker)
 *  - Intercepts `session/create` for cloud workspaces, claims/wakes a Hub sandbox, and creates a real
 *    remote `dsh` session inside the cloud pod
 *  - Maintains multiplexed `CloudSandboxLink` tunnels for unary RPCs, live streams, files, terminals,
 *    `session/control`, and `$events` (including interactive approval & user-questions waterfalls)
 */
export class CloudWorkspaceBridge {
  private readonly getSettings: () => SandboxLinkSettings;
  private readonly statePath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly state: PersistedBridgeState;

  private readonly workspaces = new Map<string, CloudWorkspaceEntry>();
  private readonly links = new Map<string, CloudSandboxLink>();
  private readonly feedControllers = new Map<string, AbortController>();
  private readonly sessionSummaries = new Map<string, NativeSessionSummary>();
  private readonly controlProjections = new Map<string, unknown>();
  private readonly pendingWaterfalls = new Map<string, PendingCloudWaterfall>();
  private readonly modelsUpdatedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly syncGatewayInflight = new Map<string, Promise<boolean>>();
  private readonly lastGatewaySyncAt = new Map<string, number>();
  private readonly modelCatalogInflight = new Map<string, Promise<CloudModelCatalog>>();
  private readonly modelCatalogCache = new Map<string, { at: number; value: CloudModelCatalog }>();
  private cloudLlmProviders: CloudLlmProviderView[] = [];

  private readonly workspaceListeners = new Set<(frame: WorkspaceFollowBroadcast) => void>();
  private readonly controlListeners = new Set<(frame: Record<string, unknown>) => void>();
  private readonly eventListeners = new Set<(frame: Record<string, unknown>) => void>();

  private syncPromise: Promise<void> | null = null;
  private lastSyncAt = 0;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: CloudBridgeOptions) {
    this.getSettings = options.getSettings;
    this.statePath = options.statePath || defaultStatePath();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.state = loadState(this.statePath);

    // Seed built-in default cloud workspace immediately so New Session picker always has a cloud option
    const now = new Date().toISOString();
    this.workspaces.set(DEFAULT_CLOUD_WORKSPACE_ID, {
      workspaceId: DEFAULT_CLOUD_WORKSPACE_ID,
      rawWorkspaceId: "default",
      title: this.state.customTitles[DEFAULT_CLOUD_WORKSPACE_ID] || DEFAULT_CLOUD_WORKSPACE_TITLE,
      path: "/workspace",
      hubStatus: "idle",
      initSpec: { source: "empty" },
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    });

    for (const reg of this.state.registeredWorkspaces) {
      if (!this.workspaces.has(reg.workspaceId)) {
        this.workspaces.set(reg.workspaceId, {
          workspaceId: reg.workspaceId,
          rawWorkspaceId: reg.rawWorkspaceId,
          title: this.state.customTitles[reg.workspaceId] || formatCloudTitle(reg.title),
          path: "/workspace",
          hubStatus: "idle",
          initSpec: reg.initSpec,
          sessionIds: [],
          createdAt: reg.createdAt,
          updatedAt: reg.createdAt,
        });
      }
    }

    if (!options.disableAutoSync) {
      void this.syncFromHub({ force: true }).catch(() => {});
      this.syncTimer = setInterval(() => {
        if (!this.disposed) {
          void this.syncFromHub({ force: false }).catch(() => {});
        }
      }, 30_000);
      this.syncTimer.unref?.();
    }
  }

  private persistState(): void {
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    } catch {
      // non-fatal
    }
  }

  private createRouter(): WorkspaceRouter {
    const { hubUrl, userToken } = this.getSettings();
    return new WorkspaceRouter({
      hubBaseUrl: hubUrl,
      getAuthToken: () => userToken,
      fetchImpl: this.fetchImpl,
    });
  }

  private toWorkspaceView(entry: CloudWorkspaceEntry): NativeWorkspaceView {
    return {
      workspaceId: entry.workspaceId,
      path: entry.path,
      title: entry.title,
      sessionIds: [...entry.sessionIds],
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
  }

  getWorkspaceViews(): NativeWorkspaceView[] {
    return [...this.workspaces.values()].map((e) => this.toWorkspaceView(e));
  }

  getWorkspaceEntries(): CloudWorkspaceEntry[] {
    return [...this.workspaces.values()];
  }

  getArchivedSessionIds(): string[] {
    return [...this.state.archivedSessionIds];
  }

  getPinnedSessionIds(): string[] {
    return [...this.state.pinnedSessionIds];
  }

  getControlProjectionsSnapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [sid, proj] of this.controlProjections.entries()) {
      out[sid] = proj;
    }
    return out;
  }

  getCloudLlmProviders(): CloudLlmProviderView[] {
    return this.cloudLlmProviders;
  }

  onWorkspaceChange(cb: (frame: WorkspaceFollowBroadcast) => void): () => void {
    this.workspaceListeners.add(cb);
    return () => this.workspaceListeners.delete(cb);
  }

  onControlFrame(cb: (frame: Record<string, unknown>) => void): () => void {
    this.controlListeners.add(cb);
    return () => this.controlListeners.delete(cb);
  }

  onEventFrame(cb: (frame: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(cb);
    // Replay still-pending cloud waterfalls (e.g. ask_user_question / tool approval) to newly
    // attached or reloaded browser tabs, matching native `dsh-api-gateway` semantics.
    for (const pending of this.pendingWaterfalls.values()) {
      pending.deliveredTo.add(cb);
      try {
        cb(pending.frame);
      } catch {
        // ignore listener failure
      }
    }
    return () => {
      this.eventListeners.delete(cb);
      for (const pending of this.pendingWaterfalls.values()) {
        pending.deliveredTo.delete(cb);
      }
    };
  }

  private clearPendingWaterfallsForSandbox(hubSessionId: string): void {
    for (const [cloudEventId, pending] of this.pendingWaterfalls.entries()) {
      if (pending.hubSessionId !== hubSessionId) continue;
      this.pendingWaterfalls.delete(cloudEventId);
      this.emitEvent({ type: "cancel", eventId: cloudEventId });
    }
  }

  private stopSandboxFeeds(hubSessionId: string): void {
    const ac = this.feedControllers.get(hubSessionId);
    if (ac) {
      ac.abort();
      this.feedControllers.delete(hubSessionId);
    }
    const link = this.links.get(hubSessionId);
    if (link) {
      link.dispose();
      this.links.delete(hubSessionId);
    }
    this.clearPendingWaterfallsForSandbox(hubSessionId);
    const timer = this.modelsUpdatedTimers.get(hubSessionId);
    if (timer) {
      clearTimeout(timer);
      this.modelsUpdatedTimers.delete(hubSessionId);
    }
    this.lastGatewaySyncAt.delete(hubSessionId);
    this.modelCatalogCache.delete(hubSessionId);
  }

  private emitWorkspace(frame: WorkspaceFollowBroadcast): void {
    for (const cb of this.workspaceListeners) {
      try {
        cb(frame);
      } catch {
        // ignore listener failure
      }
    }
  }

  private emitControl(frame: Record<string, unknown>): void {
    for (const cb of this.controlListeners) {
      try {
        cb(frame);
      } catch {
        // ignore
      }
    }
  }

  private emitEvent(frame: Record<string, unknown>): void {
    for (const cb of this.eventListeners) {
      try {
        cb(frame);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Registers a new named Cloud Workspace (empty / git / existing S3 volume) and immediately
   * pushes it into native `dsh` sidebar & New Session workspace picker.
   */
  async registerCloudWorkspace(input: {
    title: string;
    workspace: CloudWorkspaceInit;
    eagerClaim?: boolean;
    schedulingPolicy?: SchedulingPolicy;
    idempotencyKey?: string;
  }): Promise<{
    workspace: NativeWorkspaceView;
    hubSessionId?: string;
    schedulingDecision?: string;
    forkedFromSandboxId?: string;
    latencyMs: number;
  }> {
    const t0 = performance.now();
    const now = new Date().toISOString();
    let hubSessionId: string | undefined;
    let schedulingDecision: string | undefined;
    let forkedFromSandboxId: string | undefined;
    let rawId =
      input.workspace.source === "existing_volume" && input.workspace.workspaceId
        ? input.workspace.workspaceId
        : `cw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    if (input.eagerClaim !== false) {
      const conn = await this.createRouter().connect({
        mode: "cloud",
        title: input.title.trim() || "Cloud Workspace",
        workspace: input.workspace,
        schedulingPolicy: input.schedulingPolicy ?? "dedicated",
        idempotencyKey: input.idempotencyKey,
      });
      hubSessionId = conn.sessionId;
      schedulingDecision = conn.schedulingDecision;
      forkedFromSandboxId = conn.forkedFromSandboxId;
      // Fetch session record to pick up Hub's canonical workspaceId (ws_...)
      const sessions = await this.createRouter().listCloudSessions().catch(() => []);
      const rec = sessions.find((s) => s.sessionId === conn.sessionId);
      if (rec?.workspaceId) rawId = rec.workspaceId;
    }

    const cloudWsId = encodeCloudWorkspaceId(rawId);
    const entry: CloudWorkspaceEntry = {
      workspaceId: cloudWsId,
      rawWorkspaceId: rawId,
      title: this.state.customTitles[cloudWsId] || formatCloudTitle(input.title),
      path: "/workspace",
      hubSessionId,
      hubStatus: hubSessionId ? "running" : "idle",
      initSpec: input.workspace,
      sessionIds: this.workspaces.get(cloudWsId)?.sessionIds ?? [],
      createdAt: now,
      updatedAt: now,
    };
    this.workspaces.set(cloudWsId, entry);

    if (hubSessionId) {
      this.state.workspaceByHubSession[hubSessionId] = cloudWsId;
      this.ensureSandboxFeeds(hubSessionId);
    }
    if (!this.state.registeredWorkspaces.some((r) => r.workspaceId === cloudWsId)) {
      this.state.registeredWorkspaces.push({
        workspaceId: cloudWsId,
        rawWorkspaceId: rawId,
        title: input.title,
        initSpec: input.workspace,
        createdAt: now,
      });
    }
    this.persistState();

    const view = this.toWorkspaceView(entry);
    this.emitWorkspace({ type: "upsert", workspace: view });
    return {
      workspace: view,
      hubSessionId,
      schedulingDecision,
      forkedFromSandboxId,
      latencyMs: Math.round(performance.now() - t0),
    };
  }

  /**
   * Synchronizes active/paused Hub sandboxes and persistent S3 workspace snapshots into the
   * native Workspace list, and refreshes remote `session/list` summaries from running sandboxes.
   */
  async syncFromHub(options?: { force?: boolean }): Promise<void> {
    if (this.disposed) return;
    if (!options?.force && Date.now() - this.lastSyncAt < 5_000) return;
    if (this.syncPromise) return this.syncPromise;

    const run = (async () => {
      const router = this.createRouter();
      let hubSessions: HubSessionSummary[] = [];
      let hubWorkspaces: WorkspaceSnapshotSummary[] = [];
      try {
        const [sessList, wsList, llmRes] = await Promise.all([
          router.listCloudSessions(),
          router.listCloudWorkspaces().catch(() => []),
          router.listLlmProviders().catch(() => null),
        ]);
        hubSessions = sessList;
        hubWorkspaces = wsList;
        if (llmRes?.providers) {
          this.cloudLlmProviders = llmRes.providers;
        }
      } catch {
        // Hub temporarily unreachable — preserve existing workspaces cleanly
        return;
      }

      this.lastSyncAt = Date.now();
      const changedWorkspaces: CloudWorkspaceEntry[] = [];

      // 1. Keep the user's sidebar lightweight & clutter-free (Codex/Claude style):
      //    - Do NOT flood the sidebar with raw `ws_xxx` S3 snapshots or old terminated sandboxes.
      //    - Show ONE clean default `☁️ 云端` workspace (plus only cloud workspaces explicitly created/named by the user).
      const activeSandboxes = hubSessions.filter(
        (s) => s.status === "running" || s.status === "paused" || s.status === "waking",
      );
      const runningSandboxes = activeSandboxes.filter((s) => s.status === "running");
      const registeredIds = new Set(this.state.registeredWorkspaces.map((r) => r.workspaceId));

      const defaultEntry = this.workspaces.get(DEFAULT_CLOUD_WORKSPACE_ID)!;
      const prevDefaultHub = defaultEntry.hubSessionId;
      const prevDefaultStatus = defaultEntry.hubStatus;

      // Bind any user-registered named cloud workspaces to their active Hub sandbox;
      // fold default/unnamed active sandboxes cleanly into the single `☁️ 云端` workspace.
      let bestDefaultSandbox: HubSessionSummary | undefined;
      for (const s of activeSandboxes) {
        const mappedWsId = this.state.workspaceByHubSession[s.sessionId];
        if (mappedWsId && registeredIds.has(mappedWsId) && this.workspaces.has(mappedWsId)) {
          const entry = this.workspaces.get(mappedWsId)!;
          if (!entry.hubSessionId || entry.hubSessionId === s.sessionId || (s.status === "running" && entry.hubStatus !== "running")) {
            entry.hubSessionId = s.sessionId;
            entry.hubStatus = s.status;
            entry.updatedAt = s.lastActiveAt;
            changedWorkspaces.push(entry);
          }
        } else {
          if (
            !bestDefaultSandbox ||
            (s.status === "running" && bestDefaultSandbox.status !== "running") ||
            (s.status === bestDefaultSandbox.status && s.lastActiveAt > bestDefaultSandbox.lastActiveAt)
          ) {
            bestDefaultSandbox = s;
          }
        }

        if (s.status === "running") {
          this.ensureSandboxFeeds(s.sessionId);
        }
      }

      if (bestDefaultSandbox) {
        defaultEntry.hubSessionId = bestDefaultSandbox.sessionId;
        defaultEntry.hubStatus = bestDefaultSandbox.status;
        defaultEntry.updatedAt = bestDefaultSandbox.lastActiveAt;
        if (prevDefaultHub !== defaultEntry.hubSessionId || prevDefaultStatus !== defaultEntry.hubStatus) {
          changedWorkspaces.push(defaultEntry);
        }
      } else if (defaultEntry.hubSessionId) {
        const bound = hubSessions.find((s) => s.sessionId === defaultEntry.hubSessionId);
        if (!bound || bound.status === "terminated") {
          defaultEntry.hubSessionId = undefined;
          defaultEntry.hubStatus = "idle";
          changedWorkspaces.push(defaultEntry);
        }
      }

      const runningIds = new Set(runningSandboxes.map((s) => s.sessionId));
      for (const id of new Set([...this.feedControllers.keys(), ...this.links.keys()])) {
        if (!runningIds.has(id)) {
          this.stopSandboxFeeds(id);
        }
      }

      // Pull live `session/list` from running sandboxes and fold into their target workspace
      // (user-registered named repo workspace or the single clean `☁️ 云端` workspace).
      await Promise.all(
        runningSandboxes.map(async (s) => {
          const mappedWsId = this.state.workspaceByHubSession[s.sessionId];
          const targetEntry =
            mappedWsId && registeredIds.has(mappedWsId) && this.workspaces.has(mappedWsId)
              ? this.workspaces.get(mappedWsId)!
              : defaultEntry;
          const updated = await this.refreshSandboxSessions(s.sessionId, targetEntry);
          if (updated) changedWorkspaces.push(targetEntry);
        }),
      );

      // Remove any non-default, non-registered stale entries so sidebar stays uncluttered
      for (const wsId of [...this.workspaces.keys()]) {
        if (wsId !== DEFAULT_CLOUD_WORKSPACE_ID && !registeredIds.has(wsId)) {
          this.workspaces.delete(wsId);
          this.emitWorkspace({ type: "remove", workspaceId: wsId });
        }
      }

      // Unused variable suppression for hubWorkspaces (available on Ops Console, intentionally hidden from dsh sidebar)
      void hubWorkspaces;

      const emitted = new Set<string>();
      for (const entry of changedWorkspaces) {
        if (emitted.has(entry.workspaceId)) continue;
        emitted.add(entry.workspaceId);
        this.emitWorkspace({ type: "upsert", workspace: this.toWorkspaceView(entry) });
      }
    })().finally(() => {
      if (this.syncPromise === run) this.syncPromise = null;
    });

    this.syncPromise = run;
    return run;
  }

  private async refreshSandboxSessions(hubSessionId: string, entry: CloudWorkspaceEntry): Promise<boolean> {
    const link = this.getOrCreateLink(hubSessionId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    try {
      const res = await link.rpc("session/list", { args: { _request: {} } }, controller.signal);
      if (!res.ok || !res.value || typeof res.value !== "object") return false;
      const items = (res.value as { items?: NativeSessionSummary[] }).items;
      if (!Array.isArray(items)) return false;

      let changed = false;
      for (const item of items) {
        if (!item?.sessionId) continue;
        const normalized: NativeSessionSummary = {
          ...item,
          cwd: "/workspace",
        };
        this.sessionSummaries.set(normalized.sessionId, normalized);
        if (!entry.sessionIds.includes(normalized.sessionId)) {
          entry.sessionIds.push(normalized.sessionId);
          changed = true;
        }
      }
      return changed;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  getOrCreateLink(hubSessionId: string): CloudSandboxLink {
    let link = this.links.get(hubSessionId);
    if (!link) {
      link = new CloudSandboxLink(hubSessionId, this.getSettings, this.fetchImpl);
      this.links.set(hubSessionId, link);
    }
    return link;
  }

  /**
   * Ensures background `session/control` and `$events` feeds are subscribed for an active cloud sandbox
   * so streaming updates, session lifecycle events, and approval/question waterfalls flow into local `dsh`.
   */
  ensureSandboxFeeds(hubSessionId: string): void {
    if (this.disposed || this.feedControllers.has(hubSessionId)) return;
    const ac = new AbortController();
    this.feedControllers.set(hubSessionId, ac);
    const link = this.getOrCreateLink(hubSessionId);

    // 1. Subscribe to cloud sandbox's `session/control`
    void (async () => {
      let backoffMs = 3_000;
      let consecutiveFailures = 0;
      while (!ac.signal.aborted && !this.disposed) {
        let receivedFrame = false;
        try {
          const stream = await link.openStream("session/control", { args: {} }, undefined, ac.signal);
          for await (const rawFrame of stream) {
            if (ac.signal.aborted) break;
            receivedFrame = true;
            backoffMs = 3_000;
            consecutiveFailures = 0;
            if (!rawFrame || typeof rawFrame !== "object") continue;
            const frame = rawFrame as Record<string, unknown>;
            if (frame.type === "baseline" && frame.value && typeof frame.value === "object") {
              const projections = (frame.value as { projections?: Record<string, unknown> }).projections;
              if (projections && typeof projections === "object") {
                for (const [sid, proj] of Object.entries(projections)) {
                  this.controlProjections.set(sid, proj);
                  if (proj && typeof proj === "object") {
                    const p = proj as { asOfSeq?: unknown; values?: Record<string, unknown> };
                    const entries = p.values && typeof p.values === "object" ? Object.entries(p.values) : [];
                    if (entries.length > 0 && typeof p.asOfSeq === "number") {
                      this.emitControl({
                        type: "projection",
                        sessionId: sid,
                        seq: p.asOfSeq,
                        changes: entries.map(([key, val]) => ({ key, val })),
                      });
                    }
                  }
                }
              }
            } else if (frame.type === "projection" && typeof frame.sessionId === "string") {
              const sid = frame.sessionId;
              const existing = (this.controlProjections.get(sid) as { asOfSeq?: number; values?: Record<string, unknown> } | undefined) ?? {
                asOfSeq: 0,
                values: {},
              };
              const nextValues = { ...(existing.values ?? {}) };
              if (Array.isArray(frame.changes)) {
                for (const ch of frame.changes as Array<{ key?: string; val?: unknown }>) {
                  if (typeof ch?.key === "string") nextValues[ch.key] = ch.val;
                }
              }
              this.controlProjections.set(sid, {
                asOfSeq: typeof frame.seq === "number" ? frame.seq : existing.asOfSeq,
                values: nextValues,
              });
              this.emitControl(frame);
            }
          }
        } catch {
          // reconnect with backoff if sandbox is still active
        }
        if (ac.signal.aborted || this.disposed) break;
        if (!receivedFrame) {
          consecutiveFailures += 1;
          if (consecutiveFailures >= 2) {
            void this.syncFromHub({ force: false }).catch(() => {});
          }
        } else {
          backoffMs = 3_000;
          consecutiveFailures = 0;
        }
        await new Promise((r) => setTimeout(r, backoffMs));
        if (!receivedFrame) {
          backoffMs = Math.min(backoffMs * 2, 30_000);
        }
      }
    })();

    // 2. Subscribe to cloud sandbox's `$events` (notifications + approval/user-questions waterfalls)
    void (async () => {
      let backoffMs = 3_000;
      let consecutiveFailures = 0;
      while (!ac.signal.aborted && !this.disposed) {
        let receivedFrame = false;
        try {
          const stream = await link.openStream("$events", { args: {} }, undefined, ac.signal, { raw: true });
          for await (const rawFrame of stream) {
            if (ac.signal.aborted) break;
            receivedFrame = true;
            backoffMs = 3_000;
            consecutiveFailures = 0;
            if (!rawFrame || typeof rawFrame !== "object") continue;
            const frame = rawFrame as Record<string, unknown>;
            if (frame.type === "ready" && typeof frame.clientId === "string") {
              link.remoteEventClientId = frame.clientId;
              continue;
            }
            if (frame.type === "emit" && typeof frame.event === "string" && Array.isArray(frame.args)) {
              const eventName = frame.event;
              // Isolate cloud sandbox model/settings/credential notifications so they never
              // cause local sessions to reload, and debounce per sandbox to prevent event storms.
              if (CLOUD_MODEL_EVENTS.has(eventName)) {
                this.modelCatalogCache.delete(hubSessionId);
                const prevTimer = this.modelsUpdatedTimers.get(hubSessionId);
                if (prevTimer) clearTimeout(prevTimer);
                const timer = setTimeout(() => {
                  this.modelsUpdatedTimers.delete(hubSessionId);
                  if (!ac.signal.aborted && !this.disposed) {
                    this.notifyCloudModelsUpdated(hubSessionId);
                  }
                }, 800);
                timer.unref?.();
                this.modelsUpdatedTimers.set(hubSessionId, timer);
                continue;
              }
              let rewrittenArgs: unknown[];
              if (API_SESSION_STRING_ARG_EVENTS.has(eventName) && typeof frame.args[0] === "string") {
                rewrittenArgs = [encodeCloudSessionId(hubSessionId, frame.args[0]), ...frame.args.slice(1)];
              } else {
                rewrittenArgs = rewriteInboundFromSandbox(frame.args, hubSessionId) as unknown[];
              }
              if (eventName === "api-session/added" && rewrittenArgs[0] && typeof rewrittenArgs[0] === "object") {
                const summary = { ...(rewrittenArgs[0] as NativeSessionSummary), cwd: "/workspace" };
                rewrittenArgs = [summary, ...rewrittenArgs.slice(1)];
                this.sessionSummaries.set(summary.sessionId, summary);
                this.attachSessionToHubWorkspace(hubSessionId, summary.sessionId);
              } else if (eventName === "api-session/removed" && typeof rewrittenArgs[0] === "string") {
                this.sessionSummaries.delete(rewrittenArgs[0]);
              }
              this.emitEvent({ type: "emit", event: eventName, args: rewrittenArgs });
              continue;
            }
            if (frame.type === "waterfall" && typeof frame.eventId === "string") {
              const cloudEventId = encodeCloudEventId(hubSessionId, frame.eventId);
              const rewritten: Record<string, unknown> = {
                ...frame,
                eventId: cloudEventId,
                ...(typeof frame.agentId === "string"
                  ? { agentId: encodeCloudSessionId(hubSessionId, frame.agentId) }
                  : {}),
                request: rewriteInboundFromSandbox(frame.request, hubSessionId),
              };
              const pending: PendingCloudWaterfall = {
                hubSessionId,
                cloudEventId,
                remoteEventId: frame.eventId,
                frame: rewritten,
                deliveredTo: new Set(),
                nextReplies: 0,
              };
              this.pendingWaterfalls.set(cloudEventId, pending);
              for (const cb of this.eventListeners) {
                pending.deliveredTo.add(cb);
                try {
                  cb(rewritten);
                } catch {
                  // ignore
                }
              }
              continue;
            }
            if (frame.type === "cancel" && typeof frame.eventId === "string") {
              const cloudEventId = encodeCloudEventId(hubSessionId, frame.eventId);
              this.pendingWaterfalls.delete(cloudEventId);
              this.emitEvent({
                ...frame,
                eventId: cloudEventId,
              });
            }
          }
        } catch {
          // reconnect with backoff
        } finally {
          link.remoteEventClientId = null;
          this.clearPendingWaterfallsForSandbox(hubSessionId);
        }
        if (ac.signal.aborted || this.disposed) break;
        if (!receivedFrame) {
          consecutiveFailures += 1;
          if (consecutiveFailures >= 2) {
            void this.syncFromHub({ force: false }).catch(() => {});
          }
        } else {
          backoffMs = 3_000;
          consecutiveFailures = 0;
        }
        await new Promise((r) => setTimeout(r, backoffMs));
        if (!receivedFrame) {
          backoffMs = Math.min(backoffMs * 2, 30_000);
        }
      }
    })();
  }

  private attachSessionToHubWorkspace(hubSessionId: string, virtualSessionId: string): void {
    for (const entry of this.workspaces.values()) {
      if (entry.hubSessionId === hubSessionId) {
        if (!entry.sessionIds.includes(virtualSessionId)) {
          entry.sessionIds.push(virtualSessionId);
          entry.updatedAt = new Date().toISOString();
          this.emitWorkspace({ type: "upsert", workspace: this.toWorkspaceView(entry) });
        }
        return;
      }
    }
  }

  private hasRunningTurnInSandbox(hubSessionId: string): boolean {
    const prefix = `cloud--${hubSessionId}--`;
    for (const [sid, summary] of this.sessionSummaries.entries()) {
      if (sid.startsWith(prefix) && summary.running) {
        return true;
      }
    }
    return false;
  }

  /**
   * Ensures a running Hub cloud sandbox is bound to the target cloud workspace (reusing idle,
   * waking paused, or automatically busy-forking a fresh isolated WarmPool sandbox if the bound
   * sandbox is actively running a turn).
   */
  async ensureSandboxForWorkspace(
    cloudWorkspaceId: string,
    options?: { schedulingPolicy?: SchedulingPolicy; idempotencyKey?: string },
  ): Promise<{ hubSessionId: string; entry: CloudWorkspaceEntry }> {
    let entry = this.workspaces.get(cloudWorkspaceId);
    if (!entry) {
      const rawId = decodeCloudWorkspaceRawId(cloudWorkspaceId);
      const now = new Date().toISOString();
      entry = {
        workspaceId: cloudWorkspaceId,
        rawWorkspaceId: rawId,
        title: formatCloudTitle(rawId),
        path: "/workspace",
        hubStatus: "idle",
        initSpec: rawId === "default" ? { source: "empty" } : { source: "existing_volume", workspaceId: rawId },
        sessionIds: [],
        createdAt: now,
        updatedAt: now,
      };
      this.workspaces.set(cloudWorkspaceId, entry);
    }

    const router = this.createRouter();
    const policy: SchedulingPolicy = options?.schedulingPolicy ?? "busy_fork";

    // If bound to a Hub sandbox and NOT requesting dedicated isolation, reuse when idle or wake if paused.
    // When `policy === "busy_fork"` and the sandbox is currently executing an active turn, fall through
    // to Hub's Dual-Track Scheduler so Hub forks an isolated WarmPool sandbox (~20ms) without collision.
    if (entry.hubSessionId && policy !== "dedicated") {
      if (entry.hubStatus === "paused") {
        await router.resumeSession(entry.hubSessionId);
        entry.hubStatus = "running";
        this.ensureSandboxFeeds(entry.hubSessionId);
        return { hubSessionId: entry.hubSessionId, entry };
      }
      if (entry.hubStatus === "running") {
        const busy = policy === "busy_fork" && this.hasRunningTurnInSandbox(entry.hubSessionId);
        if (!busy) {
          this.ensureSandboxFeeds(entry.hubSessionId);
          return { hubSessionId: entry.hubSessionId, entry };
        }
      }
    }

    // Claim or busy-fork a sandbox via Hub Dual-Track Scheduler (~20ms WarmPool claim)
    const initWorkspace: CloudWorkspaceInit =
      entry.initSpec ??
      (entry.rawWorkspaceId === "default"
        ? { source: "empty" }
        : { source: "existing_volume", workspaceId: entry.rawWorkspaceId });

    const conn = await router.connect({
      mode: "cloud",
      title: entry.title.replace(/^☁️\s*云端\s*·\s*/, "").trim() || "Cloud Workspace",
      workspace: initWorkspace,
      schedulingPolicy: policy,
      idempotencyKey: options?.idempotencyKey,
    });

    entry.hubSessionId = conn.sessionId;
    entry.hubStatus = "running";
    entry.updatedAt = new Date().toISOString();
    this.state.workspaceByHubSession[conn.sessionId] = entry.workspaceId;
    this.persistState();
    this.ensureSandboxFeeds(conn.sessionId);
    return { hubSessionId: conn.sessionId, entry };
  }

  /**
   * Native `session/create` handler when the user picks a Cloud Workspace in `+ 新会话` or sidebar!
   */
  async createCloudSession(request: {
    workspaceId?: string;
    sessionId?: string;
    agentPreset?: string;
  }, signal?: AbortSignal): Promise<RpcDispatchResult> {
    const cloudWsId = request.workspaceId && isCloudWorkspaceId(request.workspaceId)
      ? request.workspaceId
      : DEFAULT_CLOUD_WORKSPACE_ID;

    try {
      const { hubSessionId, entry } = await this.ensureSandboxForWorkspace(cloudWsId);
      const link = this.getOrCreateLink(hubSessionId);

      // Build remote `session/create` request targeting `/workspace` inside the cloud Linux pod
      const parsedExisting = decodeCloudSessionId(request.sessionId);
      const remoteReqBase: Record<string, unknown> = { cwd: "/workspace" };
      if (parsedExisting && parsedExisting.hubSessionId === hubSessionId) {
        remoteReqBase.sessionId = parsedExisting.remoteSessionId;
      }

      const remoteReqWithPreset =
        typeof request.agentPreset === "string" && request.agentPreset.length > 0
          ? { ...remoteReqBase, agentPreset: request.agentPreset }
          : remoteReqBase;

      let res = await link.rpc("session/create", { args: { request: remoteReqWithPreset } }, signal);

      // Graceful fallback: local desktop may default to a local-only preset (e.g. `ptc`) that the
      // cloud sandbox doesn't compose; retry cleanly without `agentPreset` so cloud default runs.
      if (!res.ok && remoteReqWithPreset !== remoteReqBase) {
        res = await link.rpc("session/create", { args: { request: remoteReqBase } }, signal);
      }

      if (!res.ok) return res;

      const created = res.value as { sessionId?: string; agentPreset?: string };
      if (!created?.sessionId) {
        return {
          ok: false,
          error: { code: "cloud/create-failed", message: "Cloud sandbox returned no sessionId" },
        };
      }

      const virtualSessionId = created.sessionId; // already rewritten by link.rpc -> cloud--<hub>--<remote>
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      // Add to workspace ownership & publish summary immediately so UI never flashes "missing session"
      if (!entry.sessionIds.includes(virtualSessionId)) {
        entry.sessionIds.unshift(virtualSessionId);
      }
      entry.updatedAt = nowIso;

      // Refresh exact summary & projections from the cloud sandbox if available
      const summary: NativeSessionSummary = {
        sessionId: virtualSessionId,
        updatedAt: nowMs,
        agentAvailable: true,
        formatStatus: "current",
        running: false,
        blank: true,
        cwd: "/workspace",
      };
      const projRes = await link.rpc("session/projections", { args: { request: { sessionId: virtualSessionId } } }, signal).catch(() => null);
      if (projRes && projRes.ok && projRes.value) {
        (summary as { projections?: unknown }).projections = projRes.value;
        this.controlProjections.set(virtualSessionId, projRes.value);
      }
      this.sessionSummaries.set(virtualSessionId, summary);

      this.emitEvent({ type: "emit", event: "api-session/added", args: [summary] });
      this.emitWorkspace({ type: "upsert", workspace: this.toWorkspaceView(entry) });

      return { ok: true, value: created };
    } catch (err) {
      return {
        ok: false,
        error: {
          code: "cloud/provision-failed",
          message: err instanceof Error ? err.message : String(err),
          details: { workspaceId: cloudWsId },
        },
      };
    }
  }

  /**
   * Broadcasts a cloud-only model catalog invalidation event to connected browsers so active
   * cloud sessions refresh their Agent Gateway model picker without disturbing local sessions.
   */
  notifyCloudModelsUpdated(hubSessionId?: string): void {
    if (hubSessionId) {
      this.modelCatalogCache.delete(hubSessionId);
    } else {
      this.modelCatalogCache.clear();
    }
    this.emitEvent({
      type: "emit",
      event: "cloud-workspace/models-updated",
      args: [{ ...(hubSessionId ? { hubSessionId } : {}), at: Date.now() }],
    });
  }

  /**
   * Triggers an immediate live sync of `dsh-plugin-agent-gateway` inside a running cloud sandbox
   * via Hub's reverse proxy (`POST /sessions/:hubSessionId/api/agent-gateway`).
   */
  async triggerSandboxAgentGatewaySync(
    hubSessionId: string,
    signal?: AbortSignal,
    options?: { notify?: boolean; force?: boolean },
  ): Promise<boolean> {
    const notify = options?.notify ?? true;
    const force = options?.force ?? false;
    const existing = this.syncGatewayInflight.get(hubSessionId);
    if (existing) {
      return existing;
    }
    const lastAt = this.lastGatewaySyncAt.get(hubSessionId) ?? 0;
    if (!force && Date.now() - lastAt < 15_000) {
      return false;
    }
    this.lastGatewaySyncAt.set(hubSessionId, Date.now());

    const run = (async () => {
      const { hubUrl, userToken } = this.getSettings();
      const url = `${hubUrl.replace(/\/+$/, "")}/sessions/${encodeURIComponent(hubSessionId)}/api/agent-gateway`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      const onParentAbort = () => controller.abort();
      signal?.addEventListener("abort", onParentAbort, { once: true });
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${userToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ action: "sync" }),
          signal: controller.signal,
        });
        if (res.ok && notify) {
          this.notifyCloudModelsUpdated(hubSessionId);
        }
        return res.ok;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onParentAbort);
      }
    })().finally(() => {
      if (this.syncGatewayInflight.get(hubSessionId) === run) {
        this.syncGatewayInflight.delete(hubSessionId);
      }
    });

    this.syncGatewayInflight.set(hubSessionId, run);
    return run;
  }

  private resolveTargetHubSessionId(sessionId?: string): string | undefined {
    const decoded = decodeCloudSessionId(sessionId);
    if (decoded?.hubSessionId) return decoded.hubSessionId;
    const defaultEntry = this.workspaces.get(DEFAULT_CLOUD_WORKSPACE_ID);
    if (defaultEntry?.hubSessionId && defaultEntry.hubStatus === "running") {
      return defaultEntry.hubSessionId;
    }
    for (const entry of this.workspaces.values()) {
      if (entry.hubSessionId && entry.hubStatus === "running") {
        return entry.hubSessionId;
      }
    }
    return defaultEntry?.hubSessionId;
  }

  private async fetchSandboxRawModelCatalog(
    hubSessionId: string,
    signal?: AbortSignal,
  ): Promise<CloudModelCatalog | null> {
    const link = this.getOrCreateLink(hubSessionId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    const onParentAbort = () => controller.abort();
    signal?.addEventListener("abort", onParentAbort, { once: true });
    try {
      const res = await link.rpc("session/modelCatalog", { args: {} }, controller.signal);
      if (!res.ok || !res.value || typeof res.value !== "object") return null;
      return res.value as CloudModelCatalog;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  /**
   * Returns the isolated Cloud Model Catalog for cloud sessions (`cloud--*`):
   *  - Strictly separated from the local machine's models.
   *  - Prefers the target cloud sandbox's live `session/modelCatalog` (filtered strictly to
   *    Agent Gateway + explicitly configured Hub cloud providers, dropping non-callable `*`
   *    wildcards and unauthenticated built-in providers).
   *  - Detects Agent Gateway model drift against Hub `/api/llm/gateway` and transparently
   *    syncs the sandbox on demand so newly added gateway models appear immediately.
   *  - Falls back cleanly to Hub `/api/llm/gateway` + `/api/llm/providers` if the sandbox is
   *    still booting or idle.
   */
  async getCloudModelCatalog(sessionId?: string, _signal?: AbortSignal): Promise<CloudModelCatalog> {
    const targetHubId = this.resolveTargetHubSessionId(sessionId);
    const cacheKey = targetHubId ?? "__default__";
    const cached = this.modelCatalogCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 5_000) {
      return cached.value;
    }
    const inflight = this.modelCatalogInflight.get(cacheKey);
    if (inflight) {
      return inflight;
    }

    const run = (async (): Promise<CloudModelCatalog> => {
      const router = this.createRouter();
      const [gatewayStatus, cloudLlmRes, initialSandboxCatalog] = await Promise.all([
        router.getAgentGatewayStatus().catch(() => null),
        router.listLlmProviders().catch(() => null),
        targetHubId ? this.fetchSandboxRawModelCatalog(targetHubId) : Promise.resolve(null),
      ]);

      if (cloudLlmRes?.providers) {
        this.cloudLlmProviders = cloudLlmRes.providers;
      }
      const cloudProviders = cloudLlmRes?.providers ?? this.cloudLlmProviders;
      const explicitCloudProviderIds = new Set(
        cloudProviders
          .filter((p) => p.enabled && p.hasApiKey && p.models.length > 0)
          .map((p) => p.id),
      );

      const liveGwIds = new Set(
        (gatewayStatus?.healthy ? gatewayStatus.models ?? [] : [])
          .filter((m) => isCallableModelId(m?.id))
          .map((m) => m.id.trim()),
      );

      let sandboxCatalog = initialSandboxCatalog;

      // Only sync drift when the sandbox actually responded to `session/modelCatalog`;
      // if the sandbox RPC timed out/errored (`null`), skip syncing and fall back to Hub.
      if (targetHubId && liveGwIds.size > 0 && sandboxCatalog !== null) {
        const sbGwGroup = sandboxCatalog.groups?.find((g) => g.id === CLOUD_AGENT_GATEWAY_PROVIDER_ID);
        const sbGwIds = new Set(
          (sbGwGroup?.models ?? []).filter((m) => isCallableModelId(m?.id)).map((m) => m.id.trim()),
        );
        let drifted = sbGwIds.size !== liveGwIds.size;
        if (!drifted) {
          for (const id of liveGwIds) {
            if (!sbGwIds.has(id)) {
              drifted = true;
              break;
            }
          }
        }
        if (drifted) {
          const synced = await this.triggerSandboxAgentGatewaySync(targetHubId, undefined, { notify: false });
          if (synced) {
            const refreshed = await this.fetchSandboxRawModelCatalog(targetHubId);
            if (refreshed) sandboxCatalog = refreshed;
          }
        }
      }

      if (sandboxCatalog && Array.isArray(sandboxCatalog.groups)) {
        const groups: CloudModelProviderGroup[] = [];
        for (const group of sandboxCatalog.groups) {
          if (!group || typeof group.id !== "string") continue;
          const isGw = group.id === CLOUD_AGENT_GATEWAY_PROVIDER_ID;
          const isExplicitCloud = explicitCloudProviderIds.has(group.id);
          if (!isGw && !isExplicitCloud) continue;

          const rawModels: readonly CloudModelCatalogModel[] = Array.isArray(group.models) ? group.models : [];
          const cleanModels = rawModels.filter((m) => isCallableModelId(m?.id));
          if (cleanModels.length === 0) continue;

          groups.push({
            id: group.id,
            name: isGw
              ? CLOUD_AGENT_GATEWAY_DISPLAY_NAME
              : group.name.startsWith("☁️")
                ? group.name
                : `☁️ ${group.name}`,
            models: cleanModels,
          });
        }

        // If Hub reports live gateway models that the sandbox still hasn't reflected,
        // merge/overlay from Hub so the picker reflects Agent Gateway accurately.
        if (groups.length > 0) {
          const hasGwGroup = groups.some((g) => g.id === CLOUD_AGENT_GATEWAY_PROVIDER_ID);
          if (!hasGwGroup && liveGwIds.size > 0) {
            const gwOnly = buildCloudCatalogFromHub(gatewayStatus, [], null);
            if (gwOnly.groups.length > 0) {
              groups.unshift(gwOnly.groups[0]!);
            }
          }

          const failures = (Array.isArray(sandboxCatalog.failures) ? sandboxCatalog.failures : []).filter(
            (f) => f && (f.id === CLOUD_AGENT_GATEWAY_PROVIDER_ID || explicitCloudProviderIds.has(f.id)),
          );

          const sbDefault = sandboxCatalog.default;
          const defaultValid =
            sbDefault &&
            groups.some(
              (g) => g.id === sbDefault.provider && g.models.some((m) => m.id === sbDefault.model),
            );
          const def = defaultValid
            ? { ...sbDefault }
            : { provider: groups[0]!.id, model: groups[0]!.models[0]!.id };

          return {
            default: def,
            routableProviders: groups.map((g) => g.id),
            groups,
            failures,
          };
        }
      }

      return buildCloudCatalogFromHub(gatewayStatus, cloudProviders, cloudLlmRes?.defaultSelection);
    })()
      .then((catalog) => {
        this.modelCatalogCache.set(cacheKey, { at: Date.now(), value: catalog });
        return catalog;
      })
      .finally(() => {
        if (this.modelCatalogInflight.get(cacheKey) === run) {
          this.modelCatalogInflight.delete(cacheKey);
        }
      });

    this.modelCatalogInflight.set(cacheKey, run);
    return run;
  }

  /**
   * Lists all known cloud `SessionSummary` items to merge into `session/list`.
   */
  async listCloudSessionSummaries(): Promise<NativeSessionSummary[]> {
    // Non-blocking quick refresh if stale
    if (Date.now() - this.lastSyncAt > 10_000) {
      await Promise.race([
        this.syncFromHub({ force: false }).catch(() => {}),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
    }
    return [...this.sessionSummaries.values()];
  }

  /**
   * Forwards a cloud waterfall `$events/result` (approval / user-questions answer) back to the
   * originating cloud sandbox.
   *
   * `@deepseek-ai/dsh-api-gateway` wraps `$events/result` inside `{ args: { clientId, eventId, outcome } }`
   * and validates exact keys on both the outer payload (`['args']`) and inner args
   * (`['clientId', 'eventId', 'outcome']`).
   */
  async forwardEventResult(payload: unknown, signal?: AbortSignal): Promise<RpcDispatchResult | null> {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const rec = payload as Record<string, unknown>;
    const rawArgs =
      rec.args && typeof rec.args === "object" && !Array.isArray(rec.args)
        ? (rec.args as Record<string, unknown>)
        : rec;
    const rawEventId = rawArgs.eventId;
    const decoded = decodeCloudEventId(rawEventId);
    if (!decoded || typeof rawEventId !== "string") return null;

    const outcome = rawArgs.outcome;
    const outcomeKind =
      outcome && typeof outcome === "object" && !Array.isArray(outcome)
        ? (outcome as { kind?: unknown }).kind
        : undefined;

    const pending = this.pendingWaterfalls.get(rawEventId);
    if (outcomeKind === "next" && pending) {
      pending.nextReplies += 1;
      // When multiple local tabs received the same cloud waterfall, wait until every local
      // subscriber delegates before telling the remote sandbox there is no answerer.
      if (pending.nextReplies < pending.deliveredTo.size) {
        return { ok: true, value: undefined };
      }
      this.pendingWaterfalls.delete(rawEventId);
    }

    const link = this.getOrCreateLink(decoded.hubSessionId);
    if (!link.remoteEventClientId) {
      return {
        ok: false,
        error: { code: "cloud/event-client-unavailable", message: "Cloud event stream not ready" },
      };
    }

    const res = await link.rpc(
      "$events/result",
      {
        args: {
          clientId: link.remoteEventClientId,
          eventId: decoded.remoteEventId,
          outcome,
        },
      },
      signal,
    );

    if (res.ok && outcomeKind !== "next") {
      this.pendingWaterfalls.delete(rawEventId);
      // Dismiss duplicate cards on any other open browser tabs; no-op on the answering tab.
      this.emitEvent({ type: "cancel", eventId: rawEventId });
    }
    return res;
  }

  renameCloudWorkspace(workspaceId: string, title: string): RpcDispatchResult {
    const entry = this.workspaces.get(workspaceId);
    if (!entry) {
      return {
        ok: false,
        error: { code: "workspace/not-found", message: `Unknown cloud workspace ${workspaceId}`, details: { workspaceId } },
      };
    }
    entry.title = formatCloudTitle(title);
    entry.updatedAt = new Date().toISOString();
    this.state.customTitles[workspaceId] = entry.title;
    this.persistState();
    const view = this.toWorkspaceView(entry);
    this.emitWorkspace({ type: "upsert", workspace: view });
    return { ok: true, value: { workspace: view } };
  }

  deleteCloudWorkspace(workspaceId: string): RpcDispatchResult {
    if (workspaceId === DEFAULT_CLOUD_WORKSPACE_ID) {
      return {
        ok: false,
        error: { code: "workspace/protected", message: "默认云端工作区不可删除" },
      };
    }
    const entry = this.workspaces.get(workspaceId);
    if (!entry) {
      return {
        ok: false,
        error: { code: "workspace/not-found", message: `Unknown cloud workspace ${workspaceId}`, details: { workspaceId } },
      };
    }
    this.workspaces.delete(workspaceId);
    this.state.registeredWorkspaces = this.state.registeredWorkspaces.filter((r) => r.workspaceId !== workspaceId);
    this.persistState();
    this.emitWorkspace({ type: "remove", workspaceId });
    return { ok: true, value: { deleted: true } };
  }

  archiveCloudSession(sessionId: string): RpcDispatchResult {
    if (!this.state.archivedSessionIds.includes(sessionId)) {
      this.state.archivedSessionIds.push(sessionId);
      this.persistState();
    }
    this.emitWorkspace({ type: "archived", archivedSessionIds: this.getArchivedSessionIds() });
    return { ok: true, value: { archivedSessionIds: this.getArchivedSessionIds() } };
  }

  unarchiveCloudSession(sessionId: string): RpcDispatchResult {
    this.state.archivedSessionIds = this.state.archivedSessionIds.filter((id) => id !== sessionId);
    this.persistState();
    this.emitWorkspace({ type: "archived", archivedSessionIds: this.getArchivedSessionIds() });
    return { ok: true, value: { archivedSessionIds: this.getArchivedSessionIds() } };
  }

  pinCloudSession(sessionId: string): RpcDispatchResult {
    this.state.pinnedSessionIds = [sessionId, ...this.state.pinnedSessionIds.filter((id) => id !== sessionId)];
    this.persistState();
    this.emitWorkspace({ type: "pinned", pinnedSessionIds: this.getPinnedSessionIds() });
    return { ok: true, value: { pinnedSessionIds: this.getPinnedSessionIds() } };
  }

  unpinCloudSession(sessionId: string): RpcDispatchResult {
    this.state.pinnedSessionIds = this.state.pinnedSessionIds.filter((id) => id !== sessionId);
    this.persistState();
    this.emitWorkspace({ type: "pinned", pinnedSessionIds: this.getPinnedSessionIds() });
    return { ok: true, value: { pinnedSessionIds: this.getPinnedSessionIds() } };
  }

  /**
   * Called after Hub lifecycle actions (pause/resume/delete) from the management panel so the
   * native sidebar immediately reflects the latest sandbox state.
   */
  notifyHubSessionMutated(hubSessionId: string, action: "pause" | "resume" | "delete"): void {
    if (action === "pause" || action === "delete") {
      this.stopSandboxFeeds(hubSessionId);
    }
    for (const entry of this.workspaces.values()) {
      if (entry.hubSessionId === hubSessionId) {
        if (action === "pause") entry.hubStatus = "paused";
        else if (action === "resume") {
          entry.hubStatus = "running";
          this.ensureSandboxFeeds(hubSessionId);
        } else if (action === "delete") {
          entry.hubSessionId = undefined;
          entry.hubStatus = "idle";
        }
        entry.updatedAt = new Date().toISOString();
        this.emitWorkspace({ type: "upsert", workspace: this.toWorkspaceView(entry) });
      }
    }
    void this.syncFromHub({ force: true }).catch(() => {});
  }

  dispose(): void {
    this.disposed = true;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    for (const timer of this.modelsUpdatedTimers.values()) clearTimeout(timer);
    this.modelsUpdatedTimers.clear();
    this.syncGatewayInflight.clear();
    this.lastGatewaySyncAt.clear();
    this.modelCatalogInflight.clear();
    this.modelCatalogCache.clear();
    for (const ac of this.feedControllers.values()) ac.abort();
    this.feedControllers.clear();
    for (const link of this.links.values()) link.dispose();
    this.links.clear();
    this.pendingWaterfalls.clear();
    this.workspaceListeners.clear();
    this.controlListeners.clear();
    this.eventListeners.clear();
  }
}
