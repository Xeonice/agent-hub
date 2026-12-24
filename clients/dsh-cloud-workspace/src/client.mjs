// Browser half source for `@agent-platform/dsh-plugin-cloud-workspace`.
// Wrapped into `window.__ModuleLoader__.load(...)` by `scripts/build-client.mjs`.
//
// Codex / Claude Lightweight Cloud Workspace Mode:
// - ZERO heavy left-nav infra dashboard, ZERO iframe, ZERO exposed Sandbox/Volume jargon.
// - Adds a sleek `💻 本地 | ☁️ 云端` segmented toggle right inside the New Session hero row
//   (`conversation.hero.options`) so switching between Local and Cloud takes 1 click.
// - Adds a subtle `☁️ 云端` status pill in active cloud conversation headers (`conversation.session.header.actions`)
//   with a lightweight portaled popover (optional Git repo workspace, Hub settings, Ops Monitor link).
// - Adds a quiet 12px cloud mark on cloud session rows in the left sidebar (`sidebar.session.row.trailing`).

const React = require("react");
const ReactDOM = require("react-dom");
const { useEffect, useState, useRef, createElement: h } = React;

export const inject = ["slots", "uiWorkspace"];

const DEFAULT_CLOUD_WORKSPACE_ID = "cloud-ws-default";
const CORDIS_ORIGINAL = Symbol.for("cordis.original");
const CLOUD_CATALOG_TTL_MS = 60_000;
const CLOUD_CATALOG_ERROR_COOLDOWN_MS = 5_000;
const CLOUD_CATALOG_REFRESH_DEBOUNCE_MS = 400;

let hostClientCtx = null;
let lastLocalWorkspaceId = null;
const cloudCatalogsByHub = new Map();

function extractCloudHubSessionId(sessionId) {
  if (!isCloudSession(sessionId)) return "default";
  const rest = sessionId.slice("cloud--".length);
  const sep = rest.indexOf("--");
  return sep > 0 ? rest.slice(0, sep) : "default";
}

/**
 * Minimal uSES-compatible snapshot store matching `@deepseek-ai/dsh-client-store`'s
 * `ModelCatalogDirectory.store` interface (`getSnapshot`, `subscribe`, `set`, `update`).
 */
function createLocalSnapshotStore(initial) {
  let current = initial;
  const listeners = new Set();
  const notify = () => {
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch {
        // ignore subscriber errors
      }
    }
  };
  return {
    getSnapshot() {
      return current;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      if (Object.is(current, next)) return;
      current = next;
      notify();
    },
    update(mutator) {
      const draft = { ...current };
      mutator(draft);
      current = draft;
      notify();
    },
  };
}

/**
 * Per-cloud-sandbox isolated `ModelCatalogDirectory` drop-in replacement for
 * `@deepseek-ai/dsh-client-ui-model-selection`.
 *
 * Strictly fetches Cloud Agent Gateway models from
 * `GET ./api/cloud-workspace?action=cloud-model-catalog&sessionId=...` so:
 *  - Cloud sessions (`cloud--*`) show ONLY Cloud Agent Gateway / Hub cloud models
 *  - Local sessions keep the untouched Local Host `session/modelCatalog`
 */
class CloudModelCatalogDirectory {
  constructor(hubSessionId, sampleSessionId) {
    this.hubSessionId = hubSessionId;
    this.sampleSessionId = sampleSessionId || "";
    this.store = createLocalSnapshotStore({
      value: null,
      status: "idle",
      error: null,
    });
    this.reasoning = new Map();
    this.generation = 0;
    this.inflight = undefined;
    this.lastLoadedAt = 0;
    this.lastErrorAt = 0;
    this.refreshTimer = null;
    this.pendingRefresh = false;
  }

  reasoningFor(selection) {
    if (!selection) return undefined;
    return this.reasoning.get(JSON.stringify([selection.provider, selection.model]));
  }

  setSampleSessionId(sessionId) {
    if (sessionId && isCloudSession(sessionId)) {
      this.sampleSessionId = sessionId;
    }
  }

  ensureLoaded() {
    const state = this.store.getSnapshot();
    const isFresh =
      state.status === "ready" &&
      state.value !== null &&
      Date.now() - this.lastLoadedAt < CLOUD_CATALOG_TTL_MS;
    if (isFresh) return Promise.resolve(state.value);
    if (state.status === "error" && Date.now() - this.lastErrorAt < CLOUD_CATALOG_ERROR_COOLDOWN_MS) {
      return Promise.resolve(state.value);
    }
    return this.load().catch(() => null);
  }

  load(options = {}) {
    const force = Boolean(options.force);
    const state = this.store.getSnapshot();
    if (
      !force &&
      state.status === "ready" &&
      state.value !== null &&
      Date.now() - this.lastLoadedAt < CLOUD_CATALOG_TTL_MS
    ) {
      return Promise.resolve(state.value);
    }
    if (this.inflight !== undefined) return this.inflight;

    const generation = this.generation;
    const hadReadyValue = state.status === "ready" && state.value !== null;
    if (!hadReadyValue) {
      this.store.update((draft) => {
        draft.status = "loading";
        draft.error = null;
      });
    }

    const params = this.sampleSessionId ? { sessionId: this.sampleSessionId } : {};
    const operation = apiGet("cloud-model-catalog", params)
      .then((res) => {
        const catalog = res && res.catalog;
        if (!catalog || typeof catalog !== "object") {
          throw new Error("云端模型目录返回格式无效");
        }
        if (generation === this.generation) {
          this.reasoning.clear();
          const groups = Array.isArray(catalog.groups) ? catalog.groups : [];
          for (const group of groups) {
            const models = Array.isArray(group?.models) ? group.models : [];
            for (const model of models) {
              if (model?.reasoning !== undefined) {
                this.reasoning.set(JSON.stringify([group.id, model.id]), model.reasoning);
              }
            }
          }
          this.lastLoadedAt = Date.now();
          this.lastErrorAt = 0;
          this.store.set({ value: catalog, status: "ready", error: null });
        }
        return catalog;
      })
      .catch((error) => {
        this.lastErrorAt = Date.now();
        if (generation === this.generation && !hadReadyValue) {
          this.store.update((draft) => {
            draft.status = "error";
            draft.error = error instanceof Error ? error.message : String(error);
          });
        }
        throw error;
      })
      .finally(() => {
        if (this.inflight === operation) {
          this.inflight = undefined;
        }
        if (generation === this.generation && this.pendingRefresh) {
          this.pendingRefresh = false;
          this.scheduleRefresh(CLOUD_CATALOG_REFRESH_DEBOUNCE_MS);
        }
      });

    this.inflight = operation;
    return operation;
  }

  scheduleRefresh(delayMs = CLOUD_CATALOG_REFRESH_DEBOUNCE_MS) {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    const run = () => {
      this.refreshTimer = null;
      this.lastLoadedAt = 0;
      void this.load({ force: true }).catch(() => {});
    };
    if (delayMs <= 0) {
      run();
    } else {
      this.refreshTimer = setTimeout(run, delayMs);
    }
  }

  refresh(options = {}) {
    if (this.inflight !== undefined) {
      this.pendingRefresh = true;
      return;
    }
    this.scheduleRefresh(options && options.immediate ? 0 : CLOUD_CATALOG_REFRESH_DEBOUNCE_MS);
  }

  resetGeneration() {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.pendingRefresh = false;
    this.reasoning.clear();
    this.generation += 1;
    this.inflight = undefined;
    this.lastLoadedAt = 0;
    this.lastErrorAt = 0;
    this.store.set({ value: null, status: "idle", error: null });
    this.scheduleRefresh(100);
  }
}

function getOrCreateCloudCatalog(sessionId) {
  const hubKey = extractCloudHubSessionId(sessionId);
  let cat = cloudCatalogsByHub.get(hubKey);
  if (!cat) {
    cat = new CloudModelCatalogDirectory(hubKey, sessionId);
    cloudCatalogsByHub.set(hubKey, cat);
  } else {
    cat.setSampleSessionId(sessionId);
  }
  return cat;
}

function refreshAllCloudCatalogs(targetHubSessionId, options) {
  for (const [hubKey, cat] of cloudCatalogsByHub.entries()) {
    if (!targetHubSessionId || hubKey === targetHubSessionId || hubKey === "default") {
      cat.refresh(options);
    }
  }
}

/**
 * Cooperatively hooks `@deepseek-ai/dsh-client-ui-model-selection`'s `ctx.modelDirectories`
 * so `cloud--*` sessions resolve their per-session `ModelDirectory` against the isolated
 * Cloud Agent Gateway catalog while local sessions stay 100% bound to the local Host catalog.
 */
function attachCloudModelIsolation(modelCtx) {
  const resolverProxy = modelCtx?.modelDirectories;
  if (!resolverProxy || typeof resolverProxy !== "object") return () => {};
  const origResolver = Reflect.get(resolverProxy, CORDIS_ORIGINAL) || resolverProxy;
  if (!origResolver || typeof origResolver.directoryFor !== "function") return () => {};

  const origDirectoryFor = origResolver.directoryFor;
  const wrappedDirectoryFor = function wrappedDirectoryFor(sessionId) {
    if (!isCloudSession(sessionId)) {
      return origDirectoryFor.call(this, sessionId);
    }
    const cloudCatalog = getOrCreateCloudCatalog(sessionId);
    void cloudCatalog.ensureLoaded();
    const prevCatalog = origResolver.catalog;
    origResolver.catalog = cloudCatalog;
    try {
      const dir = origDirectoryFor.call(this, sessionId);
      // Defensive rebind if the session's directory was created prior to our hook attaching.
      if (dir && dir.catalog && dir.catalog !== cloudCatalog) {
        rebindDirectoryToCloudCatalog(dir, cloudCatalog);
      }
      return dir;
    } finally {
      origResolver.catalog = prevCatalog;
    }
  };

  function rebindDirectoryToCloudCatalog(dir, cloudCatalog) {
    try {
      if (typeof dir.unsubscribeCatalog === "function") {
        dir.unsubscribeCatalog();
      }
    } catch {
      // ignore
    }
    dir.catalog = cloudCatalog;
    dir.unsubscribeCatalog = cloudCatalog.store.subscribe(() => {
      try {
        if (typeof dir.syncInputs === "function") dir.syncInputs();
      } catch {
        // ignore
      }
    });
    try {
      if (typeof dir.syncInputs === "function") dir.syncInputs();
    } catch {
      // ignore
    }
    void cloudCatalog.ensureLoaded();
  }

  origResolver.directoryFor = wrappedDirectoryFor;

  // Retroactively rebind any cloud ModelDirectory created before our plugin mounted
  // (e.g. browser hard-refreshed directly on a cloud--* URL).
  try {
    const existingDirs = origResolver.live?.directories?.values;
    if (existingDirs) {
      for (const dir of existingDirs) {
        if (dir && isCloudSession(dir.sessionId)) {
          rebindDirectoryToCloudCatalog(dir, getOrCreateCloudCatalog(dir.sessionId));
        }
      }
    }
  } catch {
    // ignore
  }

  const disposers = [];
  try {
    if (modelCtx.remote && typeof modelCtx.remote.$on === "function") {
      const offCloudUpdated = modelCtx.remote.$on("cloud-workspace/models-updated", (payload) => {
        const hubId = payload && typeof payload === "object" ? payload.hubSessionId : undefined;
        refreshAllCloudCatalogs(typeof hubId === "string" ? hubId : undefined);
      });
      if (typeof offCloudUpdated === "function") disposers.push(offCloudUpdated);
    }
  } catch {
    // ignore
  }
  try {
    if (typeof modelCtx.on === "function") {
      const offReset = modelCtx.on("connection/reset", () => {
        for (const cat of cloudCatalogsByHub.values()) {
          cat.resetGeneration();
        }
      });
      if (typeof offReset === "function") disposers.push(offReset);
    }
  } catch {
    // ignore
  }

  return () => {
    if (origResolver.directoryFor === wrappedDirectoryFor) {
      origResolver.directoryFor = origDirectoryFor;
    }
    for (const off of disposers) {
      try {
        off();
      } catch {
        // ignore
      }
    }
  };
}

function getUiWorkspace() {
  if (!hostClientCtx) return null;
  try {
    return typeof hostClientCtx.get === "function"
      ? hostClientCtx.get("uiWorkspace")
      : hostClientCtx.uiWorkspace || null;
  } catch {
    return null;
  }
}

function isCloudSession(sessionId) {
  return typeof sessionId === "string" && sessionId.startsWith("cloud--");
}

function findLocalWorkspaceId(uiWs) {
  try {
    const items = uiWs?.workspaces?.list?.getSnapshot?.()?.items || [];
    if (lastLocalWorkspaceId && items.some((w) => w.workspaceId === lastLocalWorkspaceId)) {
      return lastLocalWorkspaceId;
    }
    const local = items.find((w) => !String(w.workspaceId || "").startsWith("cloud-ws-"));
    return local ? local.workspaceId : null;
  } catch {
    return lastLocalWorkspaceId;
  }
}

function rememberCurrentLocalWorkspace(uiWs, sessionId) {
  if (!sessionId || isCloudSession(sessionId)) return;
  try {
    const items = uiWs?.workspaces?.list?.getSnapshot?.()?.items || [];
    const owner = items.find(
      (w) => !String(w.workspaceId || "").startsWith("cloud-ws-") && (w.sessionIds || []).includes(sessionId),
    );
    if (owner) lastLocalWorkspaceId = owner.workspaceId;
  } catch {
    // ignore
  }
}

async function apiGet(action, params = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const res = await fetch(`./api/cloud-workspace?${qs.toString()}`, {
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

async function apiPost(action, body = {}) {
  const qs = new URLSearchParams({ action });
  const res = await fetch(`./api/cloud-workspace?${qs.toString()}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

function CloudGlyph({ size = 13, strokeWidth = 1.9 }) {
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      style: { flexShrink: 0, display: "block" },
      "aria-hidden": "true",
    },
    h("path", { d: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" }),
  );
}

function LaptopGlyph({ size = 13 }) {
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.9,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      style: { flexShrink: 0, display: "block" },
      "aria-hidden": "true",
    },
    h("rect", { x: 3, y: 4, width: 18, height: 12, rx: 2 }),
    h("path", { d: "M2 20h20" }),
  );
}

function SettingsGlyph({ size = 13 }) {
  return h(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.8,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      style: { flexShrink: 0, display: "block" },
      "aria-hidden": "true",
    },
    h("circle", { cx: 12, cy: 12, r: 3 }),
    h("path", {
      d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z",
    }),
  );
}

const popStyles = {
  backdrop: {
    position: "fixed",
    inset: 0,
    zIndex: 9998,
    background: "transparent",
  },
  card: {
    position: "fixed",
    width: "320px",
    maxWidth: "calc(100vw - 24px)",
    background: "var(--dsw-alias-surface-elevated, var(--dsw-alias-surface-primary, #171b22))",
    color: "var(--dsw-alias-label-primary, #e6edf7)",
    border: "1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.22))",
    borderRadius: "12px",
    padding: "12px 14px",
    boxShadow: "0 14px 40px rgba(0,0,0,0.36)",
    zIndex: 9999,
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    fontSize: "12px",
  },
  titleRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  },
  muted: {
    color: "var(--dsw-alias-label-secondary, #8fa3bf)",
    fontSize: "11px",
    lineHeight: 1.45,
  },
  divider: {
    height: "1px",
    background: "var(--dsw-alias-border-primary, rgba(148,163,184,0.16))",
  },
  input: {
    width: "100%",
    boxSizing: "border-box",
    padding: "6px 8px",
    borderRadius: "7px",
    border: "1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.26))",
    background: "var(--dsw-alias-surface-primary, rgba(0,0,0,0.14))",
    color: "var(--dsw-alias-label-primary, inherit)",
    fontSize: "12px",
    outline: "none",
  },
  btn: {
    border: "1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.26))",
    background: "var(--dsw-alias-surface-secondary, rgba(148,163,184,0.08))",
    color: "var(--dsw-alias-label-primary, inherit)",
    borderRadius: "7px",
    padding: "5px 10px",
    fontSize: "11.5px",
    fontWeight: 500,
    cursor: "pointer",
  },
  btnPrimary: {
    border: "1px solid #2563eb",
    background: "#2563eb",
    color: "#ffffff",
    borderRadius: "7px",
    padding: "5px 10px",
    fontSize: "11.5px",
    fontWeight: 600,
    cursor: "pointer",
  },
};

/**
 * Lightweight portaled popover for:
 *  - Cloud Model & Authorization status (with 1-click Local->Cloud auth sync or quick API Key setup)
 *  - Optional Git Repo quick-start in Cloud
 *  - Hub connection settings & 1-click link to Cloud Ops & Models Center (`:3200`)
 */
function CloudQuickPopover({ anchorRect, onClose }) {
  const [config, setConfig] = useState({
    hubUrl: "",
    userToken: "",
    opsPortalUrl: "",
    agentGatewayUrl: "",
    agentGatewayUiUrl: "",
  });
  const [llmState, setLlmState] = useState({
    cloud: { providers: [], defaultSelection: null },
    gateway: null,
    local: [],
  });
  const [showAuthForm, setShowAuthForm] = useState(false);
  const [authPreset, setAuthPreset] = useState("deepseek");
  const [authId, setAuthId] = useState("deepseek-official");
  const [authName, setAuthName] = useState("DeepSeek Official");
  const [authProtocol, setAuthProtocol] = useState("deepseek-anthropic");
  const [authBaseUrl, setAuthBaseUrl] = useState("https://api.deepseek.com/anthropic");
  const [authApiKey, setAuthApiKey] = useState("");
  const [authModel, setAuthModel] = useState("deepseek-flash");

  const [gitUrl, setGitUrl] = useState("");
  const [gitBranch, setGitBranch] = useState("");
  const [showHubSettings, setShowHubSettings] = useState(false);
  const [hubUrl, setHubUrl] = useState("");
  const [userToken, setUserToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");

  const loadAll = async () => {
    const [cfg, llm] = await Promise.all([
      apiGet("config").catch(() => ({})),
      apiGet("llm-providers").catch(() => ({ cloud: { providers: [], defaultSelection: null }, gateway: null, local: [] })),
    ]);
    setConfig(cfg);
    setHubUrl(cfg.hubUrl || "");
    setUserToken(cfg.userToken || "");
    setLlmState(llm);
    const hasGwModels = Boolean(llm?.gateway?.healthy && (llm?.gateway?.models?.length || 0) > 0);
    if (!llm?.cloud?.defaultSelection && !hasGwModels) {
      setShowAuthForm(false);
    }
  };

  useEffect(() => {
    void loadAll();
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const applyQuickPreset = (preset) => {
    setAuthPreset(preset);
    if (preset === "deepseek") {
      setAuthId("deepseek-official");
      setAuthName("DeepSeek Official");
      setAuthProtocol("deepseek-anthropic");
      setAuthBaseUrl("https://api.deepseek.com/anthropic");
      setAuthModel("deepseek-flash");
    } else if (preset === "anthropic") {
      setAuthId("anthropic");
      setAuthName("Anthropic Claude");
      setAuthProtocol("anthropic-messages");
      setAuthBaseUrl("https://api.anthropic.com");
      setAuthModel("claude-sonnet-4-5");
    } else if (preset === "openai") {
      setAuthId("openai-cloud");
      setAuthName("OpenAI / 兼容中转");
      setAuthProtocol("openai-responses");
      setAuthBaseUrl("https://api.openai.com/v1");
      setAuthModel("gpt-5.4");
    }
  };

  const handleImportLocalAuth = async (localId) => {
    setBusy(true);
    setStatusMsg("");
    try {
      const res = await apiPost("llm-save-provider", { importFromLocalId: localId, isDefault: true });
      const synced = res.sandboxSync?.synced ?? 0;
      setStatusMsg(`✅ 已加密同步本机授权 ${localId} 至云端并热生效（${synced} 个沙箱）`);
      setShowAuthForm(false);
      refreshAllCloudCatalogs(undefined, { immediate: true });
      await loadAll();
    } catch (err) {
      setStatusMsg("❌ " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCloudAuth = async (e) => {
    e.preventDefault();
    if (!authBaseUrl.trim() || !authApiKey.trim()) {
      setStatusMsg("❌ 请填写 Base URL 和 API Key");
      return;
    }
    setBusy(true);
    setStatusMsg("");
    try {
      const modelId = authModel.trim() || "deepseek-flash";
      const res = await apiPost("llm-save-provider", {
        id: authId.trim() || "custom-cloud",
        displayName: authName.trim() || authId.trim(),
        protocol: authProtocol,
        upstreamBaseUrl: authBaseUrl.trim(),
        apiKey: authApiKey.trim(),
        models: [{ id: modelId }],
        defaultModelId: modelId,
        isDefault: true,
      });
      setAuthApiKey("");
      const synced = res.sandboxSync?.synced ?? 0;
      setStatusMsg(`✅ 云端模型授权已加密保存并热生效（${synced} 个沙箱）`);
      setShowAuthForm(false);
      refreshAllCloudCatalogs(undefined, { immediate: true });
      await loadAll();
    } catch (err) {
      setStatusMsg("❌ " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const top = Math.min(window.innerHeight - 440, Math.max(12, (anchorRect?.bottom || 60) + 6));
  const left = Math.min(window.innerWidth - 360, Math.max(12, (anchorRect?.right || 360) - 348));

  const handleLaunchDedicatedSandbox = async () => {
    setBusy(true);
    setStatusMsg("");
    try {
      const label = `独立沙箱 ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
      const res = await apiPost("create-workspace", {
        title: label,
        workspace: { source: "empty" },
        schedulingPolicy: "dedicated",
        idempotencyKey: `dsh-dedicated-${Date.now()}`,
      });
      const uiWs = getUiWorkspace();
      if (res.workspace?.workspaceId && uiWs?.openWorkspace) {
        await uiWs.openWorkspace(res.workspace.workspaceId);
      }
      onClose();
    } catch (err) {
      setStatusMsg("❌ " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const handleOpenGitInCloud = async (e) => {
    e.preventDefault();
    const trimmed = gitUrl.trim();
    if (!trimmed) return;
    setBusy(true);
    setStatusMsg("");
    try {
      const repoName =
        trimmed
          .replace(/\/+$/, "")
          .replace(/\.git$/i, "")
          .split(/[/:]/)
          .pop() || "cloud-repo";
      const res = await apiPost("create-workspace", {
        title: repoName,
        schedulingPolicy: "dedicated",
        workspace: {
          source: "git",
          gitUrl: trimmed,
          ...(gitBranch.trim() ? { branch: gitBranch.trim() } : {}),
        },
      });
      const uiWs = getUiWorkspace();
      if (res.workspace?.workspaceId && uiWs?.openWorkspace) {
        await uiWs.openWorkspace(res.workspace.workspaceId);
      }
      onClose();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveHub = async (e) => {
    e.preventDefault();
    setBusy(true);
    setStatusMsg("");
    try {
      await apiPost("save-config", { hubUrl, userToken });
      setStatusMsg("✅ 已保存，正在同步云端连接");
      setShowHubSettings(false);
      await loadAll();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const defSel = llmState?.cloud?.defaultSelection || null;
  const gw = llmState?.gateway || null;
  const gwModels = gw?.models || [];
  const gwUiUrl = gw?.uiPublicUrl || config.agentGatewayUiUrl || "";
  const localReady = (llmState?.local || []).filter((p) => p.hasLocalKey);

  const handleSyncGatewayModels = async () => {
    setBusy(true);
    setStatusMsg("");
    try {
      const res = await apiPost("llm-sync-sandboxes", {});
      setStatusMsg(`✅ 已同步 ${res.gatewayModels ?? gwModels.length} 个网关模型到 ${res.synced ?? 0} 个运行中云端沙箱`);
      refreshAllCloudCatalogs(undefined, { immediate: true });
      await loadAll();
    } catch (err) {
      setStatusMsg("❌ " + (err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  };

  const portal = h(
    React.Fragment,
    null,
    h("div", { style: popStyles.backdrop, onClick: onClose }),
    h(
      "div",
      {
        style: { ...popStyles.card, width: "348px", maxHeight: "82vh", overflowY: "auto", top: `${top}px`, left: `${left}px` },
        onClick: (e) => e.stopPropagation(),
      },
      h(
        "div",
        { style: popStyles.titleRow },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: "6px", fontWeight: 600 } },
          h(CloudGlyph, { size: 14 }),
          h("span", null, "云端环境与模型授权"),
        ),
        h(
          "button",
          {
            type: "button",
            style: { ...popStyles.btn, padding: "2px 8px", fontSize: "11px" },
            onClick: () => setShowAuthForm((v) => !v),
          },
          showAuthForm ? "收起配置" : "配置授权",
        ),
      ),

      // Central Agent Gateway status bar
      h(
        "div",
        {
          style: {
            padding: "8px 10px",
            borderRadius: "8px",
            fontSize: "11.5px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            border:
              defSel || (gw?.healthy && gwModels.length > 0)
                ? "1px solid rgba(16,185,129,0.35)"
                : "1px solid rgba(59,130,246,0.38)",
            background:
              defSel || (gw?.healthy && gwModels.length > 0)
                ? "rgba(16,185,129,0.1)"
                : "rgba(59,130,246,0.08)",
          },
        },
        h(
          "div",
          {
            style: {
              color: defSel || (gw?.healthy && gwModels.length > 0) ? "#34d399" : "#93c5fd",
              fontWeight: 500,
            },
          },
          defSel
            ? `● 云端默认模型：${defSel.providerId} / ${defSel.modelId}`
            : gw?.healthy && gwModels.length > 0
              ? `● Central Agent Gateway 在线（${gwModels.length} 个模型 · ${gwModels[0].id}）`
              : gw?.healthy
                ? "● Central Agent Gateway 在线（尚未在网关添加模型）"
                : "⚠️ 未检测到已配置的云端模型（点击下方配置网关或快速授权）",
        ),
        gwUiUrl
          ? h(
              "div",
              { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
              h(
                "button",
                {
                  type: "button",
                  style: popStyles.btnPrimary,
                  onClick: () => {
                    window.open(gwUiUrl, "_blank");
                    onClose();
                  },
                },
                "🛡️ 打开 Agent Gateway 控制台 ↗",
              ),
              gw?.healthy
                ? h(
                    "button",
                    {
                      type: "button",
                      style: popStyles.btn,
                      disabled: busy,
                      onClick: () => void handleSyncGatewayModels(),
                    },
                    "同步网关模型",
                  )
                : null,
            )
          : null,
      ),

      // Expandable Cloud Model & Auth Sync section
      showAuthForm
        ? h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: "8px" } },
            localReady.length > 0
              ? h(
                  "div",
                  { style: { display: "flex", flexDirection: "column", gap: "5px" } },
                  h("div", { style: { fontWeight: 500, fontSize: "11.5px" } }, "一键传递本机已授权模型（加密存 Hub，不进沙箱）"),
                  localReady.map((lp) =>
                    h(
                      "div",
                      {
                        key: lp.id,
                        style: {
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "6px",
                          padding: "5px 8px",
                          borderRadius: "7px",
                          border: "1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.2))",
                        },
                      },
                      h(
                        "div",
                        { style: { minWidth: 0 } },
                        h("div", { style: { fontWeight: 500, fontSize: "11.5px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, lp.displayName),
                        h("div", { style: popStyles.muted }, `${lp.defaultModelId || lp.id}`),
                      ),
                      h(
                        "button",
                        {
                          type: "button",
                          style: popStyles.btnPrimary,
                          disabled: busy,
                          onClick: () => void handleImportLocalAuth(lp.id),
                        },
                        "同步授权",
                      ),
                    ),
                  ),
                )
              : null,

            h(
              "form",
              { onSubmit: handleSaveCloudAuth, style: { display: "flex", flexDirection: "column", gap: "6px" } },
              h(
                "div",
                { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" } },
                h("span", { style: { fontWeight: 500, fontSize: "11.5px" } }, "快速填入云端 API Key"),
                h(
                  "div",
                  { style: { display: "flex", gap: "4px" } },
                  [
                    ["deepseek", "DeepSeek"],
                    ["anthropic", "Claude"],
                    ["openai", "OpenAI/中转"],
                  ].map(([k, label]) =>
                    h(
                      "button",
                      {
                        key: k,
                        type: "button",
                        style: {
                          ...popStyles.btn,
                          padding: "2px 6px",
                          fontSize: "10.5px",
                          ...(authPreset === k ? { borderColor: "#2563eb", color: "#60a5fa" } : {}),
                        },
                        onClick: () => applyQuickPreset(k),
                      },
                      label,
                    ),
                  ),
                ),
              ),
              h("input", {
                style: popStyles.input,
                placeholder: "Base URL (如 https://api.deepseek.com/anthropic)",
                value: authBaseUrl,
                onChange: (e) => setAuthBaseUrl(e.target.value),
              }),
              h("input", {
                style: popStyles.input,
                type: "password",
                placeholder: "API Key (sk-...，仅加密存于 Hub)",
                value: authApiKey,
                onChange: (e) => setAuthApiKey(e.target.value),
              }),
              h(
                "div",
                { style: { display: "flex", gap: "6px" } },
                h("input", {
                  style: { ...popStyles.input, flex: 1 },
                  placeholder: "默认模型 (如 deepseek-flash)",
                  value: authModel,
                  onChange: (e) => setAuthModel(e.target.value),
                }),
                h("button", { type: "submit", style: popStyles.btnPrimary, disabled: busy }, busy ? "保存中..." : "保存生效"),
              ),
            ),
          )
        : null,

      h("div", { style: popStyles.divider }),

      // Quick Git repo cloud workspace + Dedicated 1:1 Sandbox launcher
      h(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" } },
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "2px" } },
          h("span", { style: { fontWeight: 500, fontSize: "11.5px" } }, "双轨沙箱调度（忙碌自动分叉）"),
          h("span", { style: popStyles.muted }, "默认空载复用、并发忙时自动分叉；也可手动起独立沙箱"),
        ),
        h(
          "button",
          {
            type: "button",
            style: { ...popStyles.btnPrimary, whiteSpace: "nowrap", flexShrink: 0 },
            disabled: busy,
            onClick: () => void handleLaunchDedicatedSandbox(),
          },
          "+ 独立沙箱",
        ),
      ),

      h("div", { style: popStyles.divider }),

      h(
        "form",
        { onSubmit: handleOpenGitInCloud, style: { display: "flex", flexDirection: "column", gap: "6px" } },
        h("div", { style: { fontWeight: 500, fontSize: "11.5px" } }, "在云端打开 Git 仓库（独立沙箱）"),
        h("input", {
          style: popStyles.input,
          placeholder: "https://github.com/org/repo.git",
          value: gitUrl,
          onChange: (e) => setGitUrl(e.target.value),
        }),
        h(
          "div",
          { style: { display: "flex", gap: "6px" } },
          h("input", {
            style: { ...popStyles.input, flex: 1 },
            placeholder: "分支（默认 main）",
            value: gitBranch,
            onChange: (e) => setGitBranch(e.target.value),
          }),
          h(
            "button",
            { type: "submit", style: popStyles.btnPrimary, disabled: busy || !gitUrl.trim() },
            busy ? "打开中..." : "云端打开",
          ),
        ),
      ),

      h("div", { style: popStyles.divider }),

      // Footer actions: Monitoring Portal + Hub Connection Settings
      h(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" } },
        h(
          "button",
          {
            type: "button",
            style: popStyles.btn,
            onClick: () => setShowHubSettings((v) => !v),
          },
          showHubSettings ? "收起 Hub 配置" : "Hub 连接",
        ),
        config.opsPortalUrl
          ? h(
              "button",
              {
                type: "button",
                style: popStyles.btn,
                onClick: () => {
                  window.open(`${config.opsPortalUrl}#models`, "_blank");
                  onClose();
                },
              },
              "模型与监看中心 ↗",
            )
          : null,
      ),

      showHubSettings
        ? h(
            "form",
            { onSubmit: handleSaveHub, style: { display: "flex", flexDirection: "column", gap: "6px", marginTop: "2px" } },
            h("input", {
              style: popStyles.input,
              placeholder: "Hub URL (http://127.0.0.1:3100)",
              value: hubUrl,
              onChange: (e) => setHubUrl(e.target.value),
            }),
            h("input", {
              style: popStyles.input,
              placeholder: "Auth Token",
              value: userToken,
              onChange: (e) => setUserToken(e.target.value),
            }),
            h(
              "div",
              { style: { display: "flex", justifyContent: "flex-end" } },
              h("button", { type: "submit", style: popStyles.btnPrimary, disabled: busy }, "保存"),
            ),
          )
        : null,

      statusMsg ? h("div", { style: { fontSize: "11px", color: statusMsg.startsWith("❌") ? "#f87171" : "#34d399" } }, statusMsg) : null,
    ),
  );

  return ReactDOM.createPortal(portal, document.body);
}

/**
 * Codex / Claude-style lightweight segmented switcher in New Session Hero (`conversation.hero.options`):
 *   [ 💻 本地 | ☁️ 云端 ] [ ⚙ ]
 */
function HeroEnvironmentSwitch(props) {
  const sessionId = props.sessionId;
  const inCloud = isCloudSession(sessionId);
  const [switching, setSwitching] = useState(false);
  const [popoverRect, setPopoverRect] = useState(null);
  const gearRef = useRef(null);

  useEffect(() => {
    rememberCurrentLocalWorkspace(getUiWorkspace(), sessionId);
  }, [sessionId]);

  const switchTo = async (mode) => {
    const uiWs = getUiWorkspace();
    if (!uiWs || typeof uiWs.openWorkspace !== "function") return;
    if (mode === "cloud" && inCloud) return;
    if (mode === "local" && !inCloud) return;

    const targetWsId = mode === "cloud" ? DEFAULT_CLOUD_WORKSPACE_ID : findLocalWorkspaceId(uiWs);
    if (!targetWsId) return;

    setSwitching(true);
    try {
      await uiWs.openWorkspace(targetWsId);
    } catch {
      // toast handled natively by uiWorkspace
    } finally {
      setSwitching(false);
    }
  };

  const pillContainerStyle = {
    display: "inline-flex",
    alignItems: "center",
    gap: "2px",
    padding: "2px",
    borderRadius: "999px",
    border: "1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.22))",
    background: "var(--dsw-alias-surface-secondary, rgba(148,163,184,0.08))",
    opacity: switching ? 0.65 : 1,
  };

  const segStyle = (active, accent) => ({
    display: "inline-flex",
    alignItems: "center",
    gap: "5px",
    height: "24px",
    padding: "0 9px",
    borderRadius: "999px",
    border: "none",
    cursor: switching ? "wait" : "pointer",
    fontSize: "12px",
    fontWeight: active ? 600 : 500,
    lineHeight: 1,
    transition: "background 120ms ease, color 120ms ease",
    background: active
      ? accent
        ? "rgba(37, 99, 235, 0.22)"
        : "var(--dsw-alias-surface-primary, rgba(255,255,255,0.12))"
      : "transparent",
    color: active
      ? accent
        ? "#60a5fa"
        : "var(--dsw-alias-label-primary, inherit)"
      : "var(--dsw-alias-label-secondary, #8fa3bf)",
  });

  const gearBtnStyle = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "24px",
    height: "24px",
    borderRadius: "999px",
    border: "none",
    background: "transparent",
    color: "var(--dsw-alias-label-secondary, #8fa3bf)",
    cursor: "pointer",
    padding: 0,
  };

  return h(
    "div",
    {
      "data-cloud-env-switch": "true",
      style: { display: "inline-flex", alignItems: "center", gap: "4px" },
    },
    h(
      "div",
      { style: pillContainerStyle, role: "group", "aria-label": "执行环境" },
      h(
        "button",
        {
          type: "button",
          "data-env-mode": "local",
          "aria-pressed": !inCloud,
          style: segStyle(!inCloud, false),
          disabled: switching,
          onClick: () => void switchTo("local"),
          title: "在本机运行此会话",
        },
        h(LaptopGlyph, { size: 12 }),
        h("span", null, "本地"),
      ),
      h(
        "button",
        {
          type: "button",
          "data-env-mode": "cloud",
          "aria-pressed": inCloud,
          style: segStyle(inCloud, true),
          disabled: switching,
          onClick: () => void switchTo("cloud"),
          title: "在云端隔离沙箱运行此会话",
        },
        h(CloudGlyph, { size: 12 }),
        h("span", null, "云端"),
      ),
    ),
    h(
      "button",
      {
        ref: gearRef,
        type: "button",
        "data-cloud-env-options": "true",
        style: gearBtnStyle,
        title: "云端环境选项（Git 仓库 / 连接 / 监看面板）",
        onClick: () => {
          const rect = gearRef.current?.getBoundingClientRect?.();
          setPopoverRect((cur) => (cur ? null : rect || { bottom: 60, right: 340 }));
        },
      },
      h(SettingsGlyph, { size: 13 }),
    ),
    popoverRect ? h(CloudQuickPopover, { anchorRect: popoverRect, onClose: () => setPopoverRect(null) }) : null,
  );
}

/**
 * Subtle header indicator shown ONLY for active Cloud Sessions (`conversation.session.header.actions`).
 */
function CloudHeaderBadge(props) {
  const sessionId = props.sessionId;
  const [popoverRect, setPopoverRect] = useState(null);
  const btnRef = useRef(null);

  if (!isCloudSession(sessionId)) return null;

  return h(
    React.Fragment,
    null,
    h(
      "button",
      {
        ref: btnRef,
        type: "button",
        "data-cloud-session-badge": "true",
        title: "当前会话运行在云端隔离沙箱，点击查看选项",
        style: {
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
          height: "24px",
          padding: "0 9px",
          borderRadius: "999px",
          border: "1px solid rgba(59, 130, 246, 0.35)",
          background: "rgba(37, 99, 235, 0.14)",
          color: "#60a5fa",
          fontSize: "11.5px",
          fontWeight: 500,
          cursor: "pointer",
          flexShrink: 0,
        },
        onClick: () => {
          const rect = btnRef.current?.getBoundingClientRect?.();
          setPopoverRect((cur) => (cur ? null : rect || { bottom: 52, right: 420 }));
        },
      },
      h("span", {
        style: {
          width: "6px",
          height: "6px",
          borderRadius: "50%",
          background: "#34d399",
          flexShrink: 0,
        },
      }),
      h(CloudGlyph, { size: 12 }),
      h("span", null, "云端"),
    ),
    popoverRect ? h(CloudQuickPopover, { anchorRect: popoverRect, onClose: () => setPopoverRect(null) }) : null,
  );
}

/**
 * Quiet 12px cloud icon on cloud session rows in the left sidebar (`sidebar.session.row.trailing`).
 */
function CloudSessionRowMark(props) {
  if (!isCloudSession(props?.sessionId)) return null;
  return h(
    "span",
    {
      title: "云端沙箱会话",
      "data-cloud-row-mark": "true",
      style: {
        display: "inline-flex",
        alignItems: "center",
        color: "#60a5fa",
        opacity: 0.8,
        marginLeft: "2px",
      },
    },
    h(CloudGlyph, { size: 12, strokeWidth: 2 }),
  );
}

export function apply(ctx) {
  hostClientCtx = ctx;

  // 1. Codex / Claude lightweight `本地 | 云端` segmented toggle on New Session screen
  ctx.slots.inject("conversation.hero.options", () =>
    ctx.slots.register(
      {
        name: "conversation.hero.options",
        id: "cloud-env-switch",
        order: 10,
        inject: (sessionId) => ({ sessionId }),
      },
      HeroEnvironmentSwitch,
    ),
  );

  // 2. Subtle `☁️ 云端` status badge in active cloud conversation header
  ctx.slots.inject("conversation.session.header.actions", () =>
    ctx.slots.register(
      {
        name: "conversation.session.header.actions",
        id: "cloud-session-badge",
        order: -5,
        inject: (sessionId) => ({ sessionId }),
      },
      CloudHeaderBadge,
    ),
  );

  // 3. Quiet `☁️` trailing icon on cloud sessions in the left sidebar
  ctx.slots.inject("sidebar.session.row.trailing", () =>
    ctx.slots.register(
      {
        name: "sidebar.session.row.trailing",
        id: "cloud-session-mark",
        order: 10,
      },
      CloudSessionRowMark,
    ),
  );

  // 4. Strict per-session Local vs Cloud model catalog isolation:
  //    Cloud sessions (`cloud--*`) load ONLY Cloud Agent Gateway models;
  //    Local sessions keep ONLY Local Host models.
  if (typeof ctx.inject === "function") {
    ctx.inject(["modelDirectories", "remote"], (modelCtx) => {
      const detach = attachCloudModelIsolation(modelCtx);
      if (typeof modelCtx.effect === "function") {
        modelCtx.effect(() => detach, "cloud-workspace: per-session cloud model catalog isolation");
      }
    });
  }
}
