import { copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import YAML, { isMap, isPair, isSeq } from "yaml";

const JS_CUSTOM_TAG = {
  tag: "tag:yaml.org,2002:js",
  identify: () => false,
  resolve: (str: string) => str,
};

export interface DetachLocalAgentGatewayResult {
  changed: boolean;
  removedPluginInsert: boolean;
  removedPiAiProvider: boolean;
  removedDefaultModelOverride: boolean;
  output: string;
}

/**
 * Safely removes the auto-mounted local `agent-gateway` plugin and its persisted
 * `llm-pi-ai` provider entry from a local DSH `cordis.patch.yml` so Local sessions
 * show ONLY local models while Cloud workspaces (`cloud--*`) show ONLY Agent Gateway models.
 *
 * Preserves comments, formatting, `!!js` tags, and every user-configured local provider.
 */
export function detachLocalAgentGatewayYaml(rawYaml: string): DetachLocalAgentGatewayResult {
  const result: DetachLocalAgentGatewayResult = {
    changed: false,
    removedPluginInsert: false,
    removedPiAiProvider: false,
    removedDefaultModelOverride: false,
    output: rawYaml,
  };

  if (!rawYaml.trim()) return result;

  const doc = YAML.parseDocument(rawYaml, {
    customTags: [JS_CUSTOM_TAG],
    keepSourceTokens: true,
  });

  if (doc.errors.length > 0 || !isSeq(doc.contents)) {
    return result;
  }

  const rootItems = doc.contents.items;
  for (let i = rootItems.length - 1; i >= 0; i--) {
    const entry = rootItems[i];
    if (!isMap(entry)) continue;

    // 1. Remove `id: agent-gateway` inside `- insert: [...]`
    const insertNode = entry.get("insert", true);
    if (isSeq(insertNode)) {
      let removedAny = false;
      for (let j = insertNode.items.length - 1; j >= 0; j--) {
        const sub = insertNode.items[j];
        if (!isMap(sub)) continue;
        const subId = sub.get("id");
        const subName = sub.get("name");
        if (
          subId === "agent-gateway" ||
          (typeof subName === "string" && subName.includes("dsh-plugin-agent-gateway"))
        ) {
          insertNode.items.splice(j, 1);
          removedAny = true;
          result.removedPluginInsert = true;
          result.changed = true;
        }
      }
      if (removedAny && insertNode.items.length === 0 && entry.items.length === 1) {
        rootItems.splice(i, 1);
      }
      continue;
    }

    const entryId = entry.get("id") as unknown;

    // 2. Remove `providers.agent-gateway` inside `- id: llm-pi-ai` (keep all local providers!)
    if (entryId === "llm-pi-ai") {
      const cfg = entry.get("config", true);
      if (isMap(cfg)) {
        const providers = cfg.get("providers", true);
        if (isMap(providers) && providers.has("agent-gateway")) {
          providers.delete("agent-gateway");
          result.removedPiAiProvider = true;
          result.changed = true;
        }
      }
      continue;
    }

    // 3. Remove `- id: agent-default-model` ONLY if its provider is `agent-gateway`
    if (entryId === "agent-default-model") {
      const cfg = entry.get("config", true);
      if (isMap(cfg) && cfg.get("provider") === "agent-gateway") {
        rootItems.splice(i, 1);
        result.removedDefaultModelOverride = true;
        result.changed = true;
      }
      continue;
    }

    // 4. Remove `- id: agent-gateway` settings section if present
    if (entryId === "agent-gateway") {
      rootItems.splice(i, 1);
      result.removedPluginInsert = true;
      result.changed = true;
    }
  }

  if (!result.changed) return result;

  // Ensure yaml stringify preserves `!!js` shorthand cleanly
  const visitTags = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (isMap(node)) {
      for (const pair of node.items) {
        if (isPair(pair)) {
          visitTags(pair.key);
          visitTags(pair.value);
        }
      }
      return;
    }
    if (isSeq(node)) {
      for (const item of node.items) visitTags(item);
      return;
    }
    const tagged = node as { tag?: string };
    if (tagged.tag === "tag:yaml.org,2002:js") {
      tagged.tag = "!!js";
    }
  };
  visitTags(doc.contents);

  result.output = doc.toString({ lineWidth: 0 });
  return result;
}

export function detachLocalAgentGatewayFile(patchFilePath: string): DetachLocalAgentGatewayResult {
  if (!existsSync(patchFilePath)) {
    return {
      changed: false,
      removedPluginInsert: false,
      removedPiAiProvider: false,
      removedDefaultModelOverride: false,
      output: "",
    };
  }
  const raw = readFileSync(patchFilePath, "utf8");
  const res = detachLocalAgentGatewayYaml(raw);
  if (res.changed) {
    const backupPath = `${patchFilePath}.bak.before-model-isolation`;
    if (!existsSync(backupPath)) {
      copyFileSync(patchFilePath, backupPath);
    }
    writeFileSync(patchFilePath, res.output, "utf8");
  }
  return res;
}

// CLI entry point invoked by `install.sh` when detaching local agent-gateway for strict Local/Cloud isolation
const isDirectCli = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return (
      import.meta.url === pathToFileURL(argv1).href ||
      import.meta.url === pathToFileURL(realpathSync(argv1)).href
    );
  } catch {
    return import.meta.url === pathToFileURL(argv1).href;
  }
})();

if (isDirectCli) {
  const target = process.argv[2];
  if (!target) {
    process.stderr.write("Usage: detach-local-agent-gateway <cordis.patch.yml>\n");
    process.exit(1);
  }
  const res = detachLocalAgentGatewayFile(target);
  process.stdout.write(
    JSON.stringify({
      changed: res.changed,
      removedPluginInsert: res.removedPluginInsert,
      removedPiAiProvider: res.removedPiAiProvider,
      removedDefaultModelOverride: res.removedDefaultModelOverride,
    }) + "\n",
  );
}
