export type WorkspaceMode = "local" | "cloud";

export type CloudWorkspaceSource =
  | "empty"
  | "existing_volume"
  | "git"
  | "upload_archive";

export type SandboxLifecycleStatus =
  | "provisioning"
  | "waking"
  | "running"
  | "paused"
  | "terminated"
  | "error";

export type SchedulingPolicy = "busy_fork" | "reuse_workspace" | "dedicated";

export type SchedulingDecision =
  | "claimed_fresh"
  | "reused_idle"
  | "busy_forked"
  | "woke_paused"
  | "idempotency_hit";

export interface CloudWorkspaceInit {
  source: CloudWorkspaceSource;
  workspaceId?: string;
  gitUrl?: string;
  branch?: string;
}

export interface CreateSessionRequest {
  workspaceMode: "cloud";
  title?: string;
  template?: string;
  workspace: CloudWorkspaceInit;
  profileSync?: {
    useCloudProfile?: boolean;
  };
  schedulingPolicy?: SchedulingPolicy;
  idempotencyKey?: string;
}

export interface CreateSessionResponse {
  sessionId: string;
  sandboxId: string;
  groupId: string; // V2 pre-buried: equals sessionId in V1
  workspaceId: string;
  status: SandboxLifecycleStatus;
  muxUrl: string;
  httpBaseUrl: string;
  historyEndpoint: string;
  reused?: boolean;
  schedulingPolicy?: SchedulingPolicy;
  schedulingDecision?: SchedulingDecision;
  forkedFromSandboxId?: string;
}

export interface SessionSummary {
  sessionId: string;
  tenantId: string;
  title: string;
  workspaceMode: WorkspaceMode;
  workspaceId: string;
  status: SandboxLifecycleStatus;
  sandboxId?: string;
  groupId: string;
  schedulingPolicy?: SchedulingPolicy;
  parentSandboxId?: string;
  createdAt: string;
  lastActiveAt: string;
}

/**
 * Short-lived JWT injected into every cloud sandbox.
 * Pre-buries `groupId` and `role` so V2 multi-sandbox `/mesh/*` routes
 * can reuse the exact same token without changing sandbox auth or TrafficPolicy.
 */
export interface SandboxJwtClaims {
  sub: string; // sandboxId
  tenantId: string;
  sessionId: string;
  groupId: string; // V1: === sessionId; V2: shared across task group
  sandboxId: string;
  role: "primary" | "worker";
  iat?: number;
  exp?: number;
}

export interface EventLogEntry {
  sessionId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface AppendEventsRequest {
  sessionId: string;
  events: Array<{
    seq: number;
    type: string;
    payload: Record<string, unknown>;
    createdAt?: string;
  }>;
}

export interface AppendEventsResponse {
  accepted: number;
  lastSeq: number;
}

export interface GetEventsResponse {
  sessionId: string;
  events: EventLogEntry[];
  lastSeq: number;
}

export interface UserProfilePayload {
  cordisYml: string;
  plugins: string[];
  preferences?: Record<string, unknown>;
}

/**
 * Verified Step-A OpenKruise Envoy `sandbox-gateway` routing headers.
 * Allows routing HTTP & WebSocket directly to arbitrary sandbox ports
 * (e.g. 3080 for `dsh web`, 49983 for `envd`) without wildcard DNS.
 */
export interface KruiseGatewayHeaders {
  "e2b-sandbox-id": string;
  "e2b-sandbox-port": string;
  "X-Access-Token": string;
}

export interface WorkspaceSnapshotSummary {
  workspaceId: string;
  tenantId: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface LlmUsageRecord {
  id: string;
  tenantId: string;
  sessionId: string;
  sandboxId: string;
  provider: string;
  path: string;
  statusCode: number;
  durationMs: number;
  createdAt: string;
}

export interface TenantUsageSummary {
  tenantId: string;
  totalRequests: number;
  rateLimitRpm: number;
  byProvider: Record<string, number>;
  recent: LlmUsageRecord[];
}

export type CloudLlmProtocol =
  | "deepseek-anthropic"
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses";

export interface CloudLlmModelSpec {
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

/**
 * Redacted DTO returned by Hub `/api/llm/providers`.
 * Plaintext API keys are NEVER returned over the wire and NEVER enter sandbox pods.
 */
export interface CloudLlmProviderView {
  id: string;
  tenantId: string;
  displayName: string;
  protocol: CloudLlmProtocol;
  upstreamBaseUrl: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  models: CloudLlmModelSpec[];
  isDefault: boolean;
  defaultModelId: string;
  enabled: boolean;
  updatedAt: string;
}

export interface UpsertCloudLlmProviderRequest {
  displayName: string;
  protocol: CloudLlmProtocol;
  upstreamBaseUrl: string;
  /** Optional on update: omit or pass empty string to keep existing encrypted key in Hub vault. */
  apiKey?: string;
  models: CloudLlmModelSpec[];
  isDefault?: boolean;
  defaultModelId?: string;
  enabled?: boolean;
}

export interface CloudLlmProvidersResponse {
  providers: CloudLlmProviderView[];
  defaultSelection: { providerId: string; modelId: string } | null;
}

export interface TestCloudLlmProviderResponse {
  ok: boolean;
  status: number;
  latencyMs: number;
  message: string;
}

export interface AgentGatewayDiscoveredModel {
  id: string;
  ownedBy?: string;
}

export interface AgentGatewayStatusResponse {
  enabled: boolean;
  healthy: boolean;
  publicProxyUrl: string;
  internalProxyUrl: string;
  uiPublicUrl: string;
  endpoints: {
    openaiBaseUrl: string;
    anthropicBaseUrl: string;
    mcpUrl: string;
  };
  models: AgentGatewayDiscoveredModel[];
  error?: string;
}
