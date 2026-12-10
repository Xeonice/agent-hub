import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(__dirname, "..");
const srcPath = resolve(pkgRoot, "src/client.mjs");
const outPath = resolve(pkgRoot, "lib/client.js");

const pkg = JSON.parse(readFileSync(resolve(pkgRoot, "package.json"), "utf8"));
const rawSrc = readFileSync(srcPath, "utf8");

// Convert ESM `export const/function` declarations to CJS `exports.*` assignments
// inside dsh's `window.__ModuleLoader__.load({ id, factory })` wrapper.
const body = rawSrc
  .replace(/^export const (\w+)\s*=/gm, "const $1 =")
  .replace(/^export function (\w+)\s*\(/gm, "function $1(");

const wrapped = `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:function(require){var module={exports:{}};var exports=module.exports;Object.defineProperty(exports,Symbol.toStringTag,{value:"Module"});\n${body}\nexports.inject=inject;exports.apply=apply;return module.exports;}});\n`;

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, wrapped, "utf8");
console.log(`[build-client] Emitted ${outPath} (${Buffer.byteLength(wrapped)} bytes)`);
