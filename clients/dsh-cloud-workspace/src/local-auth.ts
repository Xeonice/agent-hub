import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { CloudLlmModelSpec, CloudLlmProtocol } from "./shared/types.js";

export interface LocalDiscoveredProvider {
  id: string;
  displayName: string;
  protocol: CloudLlmProtocol;
  upstreamBaseUrl: string;
  apiKeyEnv: string;
  hasLocalKey: boolean;
  models: CloudLlmModelSpec[];
  defaultModelId: string;
}

interface InternalLocalProvider extends LocalDiscoveredProvider {
  resolvedApiKey: string;
}

function resolveDshHome(): string {
  return process.env.DSH_HOME || join(homedir(), ".dsh");
}

function readLocalCredentialsMap(): Record<string, string> {
  const out: Record<string, string> = {};
  const credPath = join(resolveDshHome(), ".credentials.yaml");
  if (existsSync(credPath)) {
    try {
      const parsed = parseYaml(readFileSync(credPath, "utf8")) as {
        refs?: Record<string, unknown>;
      } | null;
      if (parsed?.refs && typeof parsed.refs === "object") {
        for (const [k, v] of Object.entries(parsed.refs)) {
          if (typeof v === "string" && v.trim()) {
            out[k] = v.trim();
          }
        }
      }
    } catch {
      // ignore unreadable credentials file
    }
  }
  return out;
}

function resolveLocalSecret(envName: string, credRefs: Record<string, string>): string {
  if (!envName) return "";
  if (credRefs[envName]) return credRefs[envName];
  const fromEnv = process.env[envName];
  return typeof fromEnv === "string" ? fromEnv.trim() : "";
}

function normalizeProtocol(api: unknown): CloudLlmProtocol {
  if (api === "openai-responses") return "openai-responses";
  if (api === "openai-completions") return "openai-completions";
  if (api === "anthropic-messages") return "anthropic-messages";
  if (api === "deepseek-anthropic") return "deepseek-anthropic";
  return "openai-completions";
}

function scanInternal(patchPaths: string[]): InternalLocalProvider[] {
  const credRefs = readLocalCredentialsMap();
  const byId = new Map<string, InternalLocalProvider>();

  // 1. Parse local `cordis.patch.yml` files for `llm-pi-ai` providers
  for (const pPath of patchPaths) {
    if (!pPath || !existsSync(pPath)) continue;
    try {
      const parsed = parseYaml(readFileSync(pPath, "utf8")) as unknown;
      const entries = Array.isArray(parsed) ? parsed : [];
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as { id?: string; config?: { providers?: Record<string, unknown> } };
        if (rec.id !== "llm-pi-ai" || !rec.config?.providers || typeof rec.config.providers !== "object") {
          continue;
        }
        for (const [provId, rawCfg] of Object.entries(rec.config.providers)) {
          if (!rawCfg || typeof rawCfg !== "object") continue;
          const cfg = rawCfg as {
            displayName?: string;
            apiKeyEnv?: string;
            api?: string;
            baseURL?: string;
            models?: Array<{ id?: string; name?: string; reasoning?: boolean; contextWindow?: number; maxTokens?: number }>;
          };
          const apiKeyEnv = typeof cfg.apiKeyEnv === "string" ? cfg.apiKeyEnv : "";
          const secret = resolveLocalSecret(apiKeyEnv, credRefs);
          const models: CloudLlmModelSpec[] = Array.isArray(cfg.models)
            ? cfg.models
                .filter((m) => m && typeof m.id === "string" && m.id.trim().length > 0)
                .map((m) => ({
                  id: m.id!.trim(),
                  ...(m.name ? { name: m.name } : {}),
                  ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
                  ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}),
                  ...(typeof m.maxTokens === "number" ? { maxTokens: m.maxTokens } : {}),
                }))
            : [];
          if (!cfg.baseURL) continue;
          byId.set(provId, {
            id: provId,
            displayName: cfg.displayName || provId,
            protocol: normalizeProtocol(cfg.api),
            upstreamBaseUrl: cfg.baseURL.replace(/\/+$/, ""),
            apiKeyEnv,
            hasLocalKey: secret.length > 0,
            resolvedApiKey: secret,
            models,
            defaultModelId: models[0]?.id || "",
          });
        }
      }
    } catch {
      // ignore malformed YAML
    }
  }

  // 2. Built-in DeepSeek & Anthropic credentials if present locally
  const dsKey = resolveLocalSecret("DEEPSEEK_API_KEY", credRefs);
  if (dsKey && !byId.has("deepseek-official")) {
    byId.set("deepseek-official", {
      id: "deepseek-official",
      displayName: "DeepSeek Official (本机凭证)",
      protocol: "deepseek-anthropic",
      upstreamBaseUrl: (process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com/anthropic").replace(/\/+$/, ""),
      apiKeyEnv: "DEEPSEEK_API_KEY",
      hasLocalKey: true,
      resolvedApiKey: dsKey,
      models: [
        { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" },
        { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
      ],
      defaultModelId: "deepseek-flash",
    });
  }

  const anthKey = resolveLocalSecret("ANTHROPIC_API_KEY", credRefs);
  if (anthKey && !byId.has("anthropic")) {
    byId.set("anthropic", {
      id: "anthropic",
      displayName: "Anthropic Claude (本机凭证)",
      protocol: "anthropic-messages",
      upstreamBaseUrl: (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, ""),
      apiKeyEnv: "ANTHROPIC_API_KEY",
      hasLocalKey: true,
      resolvedApiKey: anthKey,
      models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
      defaultModelId: "claude-sonnet-4-5",
    });
  }

  return [...byId.values()];
}

function defaultPatchPaths(primaryPath?: string): string[] {
  const home = resolveDshHome();
  return [
    ...(primaryPath ? [primaryPath] : []),
    join(home, "profiles", "desktop", "cordis.patch.yml"),
    join(home, "profiles", "web", "cordis.patch.yml"),
  ];
}

/**
 * Returns redacted metadata of local dsh LLM providers (NEVER returns plaintext API keys).
 */
export function discoverLocalLlmProviders(primaryPatchPath?: string): LocalDiscoveredProvider[] {
  return scanInternal(defaultPatchPaths(primaryPatchPath)).map(({ resolvedApiKey: _secret, ...safe }) => safe);
}

/**
 * Host-only resolver used when the user explicitly clicks "授权同步到云端" for a specific local provider.
 * The key goes directly from local Host -> Hub encrypted vault over TLS/Tailscale, bypassing browser JS.
 */
export function resolveLocalProviderForCloudSync(
  providerId: string,
  primaryPatchPath?: string,
): InternalLocalProvider | null {
  return scanInternal(defaultPatchPaths(primaryPatchPath)).find((p) => p.id === providerId) ?? null;
}
