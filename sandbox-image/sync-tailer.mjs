#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * Lightweight zero-dependency background daemon running alongside `dsh web` inside the sandbox:
 * 1. Dynamically hot-reloads `SANDBOX_JWT` from `/run/dsh/session.env` whenever Hub refreshes credentials.
 * 2. Mirrors new JSONL session log lines to Hub `/internal/events` (idempotent monotonic seq).
 * 3. Snapshots `/workspace` as tar.gz to Hub `/internal/workspace/snapshot` (backed by MinIO/OSS)
 *    on explicit `/run/dsh/snapshot.trigger` OR debounced periodic changes.
 */
const SESSION_ENV_FILE = "/run/dsh/session.env";
const hubUrl = (process.env.HUB_INTERNAL_URL || "").replace(/\/+$/, "");
const initialSandboxJwt = process.env.SANDBOX_JWT || "";
const sessionId = process.env.DSH_SESSION_ID || "";
const sessionsDir = join(process.env.DSH_HOME || "/root/.dsh", "sessions");
const workspaceDir = process.env.WORKSPACE_DIR || "/workspace";
const triggerFile = "/run/dsh/snapshot.trigger";
const archivePath = "/tmp/workspace-snap.tar.gz";

if (!hubUrl || !initialSandboxJwt || !sessionId) {
  process.exit(0);
}

let cachedJwt = initialSandboxJwt;
let cachedEnvMtime = 0;

function readActiveSandboxJwt() {
  try {
    const st = statSync(SESSION_ENV_FILE);
    if (st.mtimeMs === cachedEnvMtime) {
      return cachedJwt;
    }
    const content = readFileSync(SESSION_ENV_FILE, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const m = line.match(/^(?:export\s+)?SANDBOX_JWT=(.+)$/);
      if (!m) continue;
      let val = m[1].trim();
      if (val.startsWith("'") && val.endsWith("'")) {
        val = val.slice(1, -1).replace(/'\\''/g, "'");
      } else if (val.startsWith('"') && val.endsWith('"')) {
        val = val.slice(1, -1);
      }
      if (val) {
        cachedJwt = val;
        cachedEnvMtime = st.mtimeMs;
        break;
      }
    }
  } catch {
    // Non-fatal: keep last known JWT
  }
  return cachedJwt;
}

const fileOffsets = new Map();
let nextSeq = 1;
let lastWorkspaceFingerprint = "";
let lastAutoSnapAt = 0;
let snapping = false;

function walkJsonl(dir, acc = []) {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walkJsonl(full, acc);
      } else if (entry.name.endsWith(".jsonl")) {
        acc.push(full);
      }
    }
  } catch {
    // sessions dir may not exist yet before first turn
  }
  return acc;
}

function computeWorkspaceFingerprint(dir, depth = 0) {
  if (depth > 3) return "";
  let parts = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = join(dir, entry.name);
      const st = statSync(full);
      parts.push(`${entry.name}:${st.size}:${Math.floor(st.mtimeMs)}`);
      if (entry.isDirectory()) {
        parts.push(computeWorkspaceFingerprint(full, depth + 1));
      }
    }
  } catch {
    return "";
  }
  return parts.sort().join("|");
}

async function uploadWorkspaceSnapshot(force = false) {
  if (snapping) return;
  const fp = computeWorkspaceFingerprint(workspaceDir);
  if (!force && (!fp || fp === lastWorkspaceFingerprint)) {
    return;
  }

  snapping = true;
  try {
    execFileSync("tar", [
      "-czf",
      archivePath,
      "--exclude=node_modules",
      "-C",
      workspaceDir,
      ".",
    ]);
    const buf = readFileSync(archivePath);
    const jwt = readActiveSandboxJwt();
    const res = await fetch(`${hubUrl}/internal/workspace/snapshot`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/gzip",
        Authorization: `Bearer ${jwt}`,
      },
      body: buf,
    });
    if (res.ok) {
      lastWorkspaceFingerprint = fp;
      lastAutoSnapAt = Date.now();
    }
  } catch {
    // Non-fatal: retry on next cycle
  } finally {
    try {
      unlinkSync(archivePath);
    } catch {
      // ignore
    }
    snapping = false;
  }
}

async function pollEvents() {
  const files = walkJsonl(sessionsDir);
  const events = [];

  for (const file of files) {
    try {
      const st = statSync(file);
      const prev = fileOffsets.get(file) ?? 0;
      if (st.size <= prev) continue;
      const buf = readFileSync(file);
      const chunk = buf.subarray(prev).toString("utf8");
      const lastNl = chunk.lastIndexOf("\n");
      if (lastNl === -1) continue;
      fileOffsets.set(file, prev + Buffer.byteLength(chunk.slice(0, lastNl + 1)));

      for (const line of chunk.slice(0, lastNl).split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let payload;
        try {
          payload = JSON.parse(trimmed);
        } catch {
          payload = { raw: trimmed };
        }
        events.push({
          seq: nextSeq++,
          type: typeof payload?.type === "string" ? payload.type : "dsh.jsonl",
          payload: typeof payload === "object" && payload !== null ? payload : { value: payload },
          createdAt: new Date().toISOString(),
        });
      }
    } catch {
      // ignore concurrent rotation
    }
  }

  if (events.length === 0) return;

  try {
    const jwt = readActiveSandboxJwt();
    await fetch(`${hubUrl}/internal/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`,
      },
      body: JSON.stringify({ sessionId, events }),
    });
  } catch {
    // Non-fatal
  }
}

async function pollSnapshotTrigger() {
  if (existsSync(triggerFile)) {
    try {
      unlinkSync(triggerFile);
    } catch {
      // ignore
    }
    await uploadWorkspaceSnapshot(true);
    return;
  }

  if (Date.now() - lastAutoSnapAt >= 30_000) {
    await uploadWorkspaceSnapshot(false);
  }
}

setInterval(() => {
  void pollEvents();
}, 1000);

setInterval(() => {
  void pollSnapshotTrigger();
}, 250);
