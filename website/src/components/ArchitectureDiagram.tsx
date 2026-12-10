export function ArchitectureDiagram() {
  return (
    <div
      className="overflow-x-auto rounded-xl p-5 sm:p-6"
      style={{
        background: "var(--site-surface)",
        border: "1px solid var(--site-border)",
        boxShadow: "var(--site-card-top)",
      }}
    >
      <svg
        viewBox="0 0 860 326"
        className="mx-auto block h-auto w-full min-w-[640px]"
        role="img"
        aria-label="Agent Hub 系统架构、零信任网络隔离与三层可观测拓扑示意图"
      >
        <defs>
          <marker
            id="archArrOk"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--site-ok)" />
          </marker>
          <marker
            id="archArrNeu"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--site-text-3)" />
          </marker>
          <marker
            id="archArrBrand"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--site-brand)" />
          </marker>
        </defs>

        {/* Row 1: Clients + Grafana Drilldown */}
        <rect
          x="24"
          y="14"
          width="244"
          height="52"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="146" y="36" textAnchor="middle" fill="var(--site-text)" fontSize="12.5" fontWeight="600">
          hub-console v2.4 (Nginx SPA)
        </text>
        <text x="146" y="53" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          Native SVG L1–L3 · Alert Drawer · Zero BFF
        </text>

        <rect
          x="308"
          y="14"
          width="244"
          height="52"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="430" y="36" textAnchor="middle" fill="var(--site-text)" fontSize="12.5" fontWeight="600">
          DSH Client / Cordis Plugin
        </text>
        <text x="430" y="53" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          Local | Cloud Switch · Model Isolation
        </text>

        <rect
          x="592"
          y="14"
          width="244"
          height="52"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border)"
          strokeWidth="1.1"
        />
        <text x="714" y="36" textAnchor="middle" fill="var(--site-text)" fontSize="12" fontWeight="600">
          Prometheus · KSM · Grafana
        </text>
        <text x="714" y="53" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          15d PVC · 16 Alert Rules · 8 Targets
        </text>

        {/* Arrows Row 1 -> Row 2 */}
        <path d="M 146 66 L 320 104" stroke="var(--site-text-3)" strokeWidth="1.25" fill="none" markerEnd="url(#archArrNeu)" />
        <path d="M 430 66 L 430 100" stroke="var(--site-text-3)" strokeWidth="1.25" fill="none" markerEnd="url(#archArrNeu)" />
        <path d="M 714 66 L 548 104" stroke="var(--site-brand)" strokeWidth="1.25" strokeDasharray="3 2" fill="none" markerEnd="url(#archArrBrand)" />

        {/* Row 2: PostgreSQL + Rust Hub Control Plane + S3/OSS */}
        <rect
          x="24"
          y="108"
          width="176"
          height="62"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border)"
          strokeWidth="1.1"
        />
        <text x="112" y="133" textAnchor="middle" fill="var(--site-text)" fontSize="12" fontWeight="600">
          PostgreSQL
        </text>
        <text x="112" y="151" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          Sessions · Cold Events
        </text>

        <rect
          x="250"
          y="104"
          width="360"
          height="70"
          rx="10"
          fill="var(--site-bg)"
          stroke="var(--site-brand)"
          strokeWidth="1.4"
        />
        <text x="430" y="130" textAnchor="middle" fill="var(--site-text)" fontSize="13.5" fontWeight="700">
          hub-server (Rust · Axum · ~14 MiB RSS)
        </text>
        <text x="430" y="149" textAnchor="middle" fill="var(--site-text-2)" fontSize="10.5" fontFamily="ui-monospace, monospace">
          Dual-Track Scheduler (busy_fork) · Idempotency · HTTP/WS Proxy
        </text>
        <text x="430" y="164" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          WarmPool &amp; Pod Probe · /api/ops/telemetry · Zero Key Vault
        </text>

        <rect
          x="660"
          y="108"
          width="176"
          height="62"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border)"
          strokeWidth="1.1"
        />
        <text x="748" y="133" textAnchor="middle" fill="var(--site-text)" fontSize="12" fontWeight="600">
          S3 / RustFS / OSS
        </text>
        <text x="748" y="151" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          SigV4 Workspace Snapshots
        </text>

        {/* Horizontal links Row 2 */}
        <line x1="250" y1="139" x2="204" y2="139" stroke="var(--site-text-3)" strokeWidth="1.2" markerEnd="url(#archArrNeu)" />
        <line x1="610" y1="139" x2="656" y2="139" stroke="var(--site-text-3)" strokeWidth="1.2" markerEnd="url(#archArrNeu)" />

        {/* Row 3: OpenKruise WarmPool & Sandboxes + Standalone Agent Gateway */}
        <rect
          x="24"
          y="218"
          width="576"
          height="92"
          rx="10"
          fill="var(--site-bg)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
          strokeDasharray="4 3"
        />
        <text x="40" y="236" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          OpenKruise SandboxSet WarmPool · Default-Deny TrafficPolicy (Zero East-West)
        </text>

        <rect
          x="44"
          y="246"
          width="156"
          height="50"
          rx="7"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="122" y="268" textAnchor="middle" fill="var(--site-text)" fontSize="11.5" fontWeight="600">
          Sandbox Pod A
        </text>
        <text x="122" y="284" textAnchor="middle" fill="var(--site-text-3)" fontSize="9.5" fontFamily="ui-monospace, monospace">
          dsh + envd · Zero Secret
        </text>

        <rect
          x="252"
          y="246"
          width="156"
          height="50"
          rx="7"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="330" y="268" textAnchor="middle" fill="var(--site-text)" fontSize="11.5" fontWeight="600">
          Sandbox Pod B
        </text>
        <text x="330" y="284" textAnchor="middle" fill="var(--site-text-3)" fontSize="9.5" fontFamily="ui-monospace, monospace">
          Busy-Forked Isolated
        </text>

        <rect
          x="442"
          y="246"
          width="140"
          height="50"
          rx="7"
          fill="transparent"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
          strokeDasharray="3 3"
        />
        <text x="512" y="268" textAnchor="middle" fill="var(--site-text-2)" fontSize="11" fontWeight="500">
          Warm Standby
        </text>
        <text x="512" y="284" textAnchor="middle" fill="var(--site-text-3)" fontSize="9.5" fontFamily="ui-monospace, monospace">
          ~36ms P95 Claim
        </text>

        {/* East-West Blocked symbol between Pod A and Pod B */}
        <line x1="200" y1="271" x2="252" y2="271" stroke="var(--site-err)" strokeWidth="1.4" strokeDasharray="3 3" />
        <circle cx="226" cy="271" r="9" fill="var(--site-surface)" stroke="var(--site-err)" strokeWidth="1.2" />
        <text x="226" y="275" textAnchor="middle" fill="var(--site-err)" fontSize="10" fontWeight="700">
          ✕
        </text>

        {/* Standalone Agent Gateway */}
        <rect
          x="644"
          y="224"
          width="192"
          height="80"
          rx="9"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="740" y="248" textAnchor="middle" fill="var(--site-text)" fontSize="12" fontWeight="600">
          Agent Gateway
        </text>
        <text x="740" y="265" textAnchor="middle" fill="var(--site-text-2)" fontSize="10" fontFamily="ui-monospace, monospace">
          :8088 LLM / MCP / A2A
        </text>
        <text x="740" y="281" textAnchor="middle" fill="var(--site-ok)" fontSize="9.5" fontFamily="ui-monospace, monospace">
          Keys Hosted Here · :15020 Metrics
        </text>

        {/* Arrows Hub -> Pool & Pool -> Agent Gateway */}
        <path d="M 380 174 L 330 242" stroke="var(--site-ok)" strokeWidth="1.35" fill="none" markerEnd="url(#archArrOk)" />
        <path d="M 340 174 L 148 242" stroke="var(--site-ok)" strokeWidth="1.35" fill="none" markerEnd="url(#archArrOk)" />
        <path d="M 480 174 L 512 242" stroke="var(--site-text-3)" strokeWidth="1.2" strokeDasharray="3 2" fill="none" markerEnd="url(#archArrNeu)" />
        <line x1="600" y1="264" x2="640" y2="264" stroke="var(--site-ok)" strokeWidth="1.35" markerEnd="url(#archArrOk)" />
      </svg>
    </div>
  );
}
