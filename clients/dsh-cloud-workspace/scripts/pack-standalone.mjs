import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, "..");
const repoRoot = resolve(pkgRoot, "../..");
const outDir = process.env.PLUGIN_OUT_DIR
  ? resolve(process.env.PLUGIN_OUT_DIR)
  : resolve(repoRoot, "hub-console/public/plugin");
const stageDir = resolve(pkgRoot, ".standalone-stage");
const stagePkgDir = resolve(stageDir, "package");

const require = createRequire(import.meta.url);
const esbuild = require("esbuild");

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(resolve(stagePkgDir, "lib"), { recursive: true });
mkdirSync(outDir, { recursive: true });

// Bundle Host entry with yaml + internal transport inlined (zero runtime dependencies!)
await esbuild.build({
  entryPoints: [resolve(pkgRoot, "src/index.ts")],
  outfile: resolve(stagePkgDir, "lib/index.js"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  mainFields: ["module", "main"],
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  external: ["node:*"],
});

// Bundle zero-dep YAML cleanup helper used by install.sh to isolate Local models from Cloud Agent Gateway
await esbuild.build({
  entryPoints: [resolve(pkgRoot, "src/detach-local-agent-gateway.ts")],
  outfile: resolve(stagePkgDir, "lib/detach-local-agent-gateway.js"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  mainFields: ["module", "main"],
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  external: ["node:*"],
});

// Copy pre-built browser bundle
cpSync(resolve(pkgRoot, "lib/client.js"), resolve(stagePkgDir, "lib/client.js"));

// Emit standalone package.json with zero external dependencies
const origPkg = JSON.parse(readFileSync(resolve(pkgRoot, "package.json"), "utf8"));
const standalonePkg = {
  name: origPkg.name,
  version: origPkg.version,
  license: origPkg.license,
  description: origPkg.description,
  type: "module",
  main: "./lib/index.js",
  exports: {
    ".": "./lib/index.js",
    "./client": "./lib/client.js",
    "./package.json": "./package.json",
  },
  dsh: origPkg.dsh,
};
writeFileSync(
  resolve(stagePkgDir, "package.json"),
  JSON.stringify(standalonePkg, null, 2) + "\n",
  "utf8",
);

const tgzPath = resolve(outDir, "dsh-plugin-cloud-workspace.tgz");
execFileSync("tar", ["-czf", tgzPath, "-C", stageDir, "package"]);
rmSync(stageDir, { recursive: true, force: true });

console.log(`[pack-standalone] Built self-contained tarball: ${tgzPath}`);
