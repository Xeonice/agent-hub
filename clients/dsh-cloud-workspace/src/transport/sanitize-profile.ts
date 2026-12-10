import YAML from "yaml";

const SECRET_KEY_PATTERNS = [
  /api[_-]?key/i,
  /secret/i,
  /token/i,
  /password/i,
  /passwd/i,
  /private[_-]?key/i,
  /credential/i,
  /authorization/i,
];

const RESERVED_CLOUD_PLUGINS = new Set([
  "@agent-platform/dsh-plugin-cloud-sync",
]);

function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERNS.some((re) => re.test(key));
}

function stripSecretsDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretsDeep(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKey(k)) {
        continue;
      }
      out[k] = stripSecretsDeep(v);
    }
    return out;
  }
  return value;
}

export interface SanitizeResult {
  sanitizedYml: string;
  strippedKeys: string[];
  plugins: string[];
}

function collectStrippedKeys(value: unknown, prefix = "", acc: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectStrippedKeys(item, `${prefix}[${idx}]`, acc));
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (isSecretKey(k)) {
        acc.push(path);
      } else {
        collectStrippedKeys(v, path, acc);
      }
    }
  }
  return acc;
}

/**
 * Sanitizes a local `cordis.yml` before syncing to the cloud Hub `user_profiles`:
 * 1. Recursively strips any plaintext `apiKey` / `token` / `secret` / `password` fields.
 * 2. Prevents user configs from overriding reserved platform cloud plugins.
 * 3. Extracts plugin names for auditing and pre-install caching.
 */
export function sanitizeCordisProfile(rawYaml: string): SanitizeResult {
  const parsed = YAML.parse(rawYaml);
  if (parsed === null || parsed === undefined) {
    return { sanitizedYml: "{}\n", strippedKeys: [], plugins: [] };
  }

  const strippedKeys = collectStrippedKeys(parsed);
  const cleaned = stripSecretsDeep(parsed) as Record<string, unknown>;

  const plugins: string[] = [];
  if (cleaned && typeof cleaned === "object" && cleaned.plugins && typeof cleaned.plugins === "object") {
    const cleanedPlugins: Record<string, unknown> = {};
    for (const [name, cfg] of Object.entries(cleaned.plugins as Record<string, unknown>)) {
      const baseName = name.split(":")[0] ?? name;
      if (RESERVED_CLOUD_PLUGINS.has(baseName)) {
        strippedKeys.push(`plugins.${name}`);
        continue;
      }
      plugins.push(baseName);
      cleanedPlugins[name] = cfg;
    }
    cleaned.plugins = cleanedPlugins;
  }

  return {
    sanitizedYml: YAML.stringify(cleaned),
    strippedKeys,
    plugins,
  };
}
