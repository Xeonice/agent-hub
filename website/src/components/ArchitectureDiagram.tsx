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
        viewBox="0 0 860 308"
        className="mx-auto block h-auto w-full min-w-[640px]"
        role="img"
        aria-label="Agent Hub 系统架构与零信任网络隔离示意图"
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
        </defs>

        {/* Row 1: Clients */}
        <rect
          x="140"
          y="14"
          width="240"
          height="50"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="260" y="35" textAnchor="middle" fill="var(--site-text)" fontSize="12.5" fontWeight="600">
          hub-console (Nginx SPA)
        </text>
        <text x="260" y="52" textAnchor="middle" fill="var(--site-text-3)" fontSize="10.5" fontFamily="ui-monospace, monospace">
          React 19 · Pure Static · Zero Node BFF
        </text>

        <rect
          x="480"
          y="14"
          width="240"
          height="50"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="600" y="35" textAnchor="middle" fill="var(--site-text)" fontSize="12.5" fontWeight="600">
          DSH Client / Cordis Plugin
        </text>
        <text x="600" y="52" textAnchor="middle" fill="var(--site-text-3)" fontSize="10.5" fontFamily="ui-monospace, monospace">
          Local | Cloud Switch · Model Isolation
        </text>

        {/* Arrows Row 1 -> Row 2 */}
        <path d="M 260 64 L 370 102" stroke="var(--site-text-3)" strokeWidth="1.25" fill="none" markerEnd="url(#archArrNeu)" />
        <path d="M 600 64 L 490 102" stroke="var(--site-text-3)" strokeWidth="1.25" fill="none" markerEnd="url(#archArrNeu)" />

        {/* Row 2: Rust Hub Control Plane + Postgres + S3 */}
        <rect
          x="24"
          y="104"
          width="176"
          height="62"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border)"
          strokeWidth="1.1"
        />
        <text x="112" y="129" textAnchor="middle" fill="var(--site-text)" fontSize="12" fontWeight="600">
          PostgreSQL
        </text>
        <text x="112" y="147" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          Sessions · Cold Events · Vault
        </text>

        <rect
          x="250"
          y="100"
          width="360"
          height="70"
          rx="10"
          fill="var(--site-bg)"
          stroke="var(--site-brand)"
          strokeWidth="1.4"
        />
        <text x="430" y="126" textAnchor="middle" fill="var(--site-text)" fontSize="13.5" fontWeight="700">
          hub-server (Rust · Axum · ~10 MiB RSS)
        </text>
        <text x="430" y="145" textAnchor="middle" fill="var(--site-text-2)" fontSize="10.5" fontFamily="ui-monospace, monospace">
          Dual-Track Scheduler (busy_fork) · Idempotency · HTTP/WS Proxy
        </text>
        <text x="430" y="160" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          WarmPool Probe · Prometheus /metrics · AES-256-GCM
        </text>

        <rect
          x="660"
          y="104"
          width="176"
          height="62"
          rx="8"
          fill="var(--site-surface-2)"
          stroke="var(--site-border)"
          strokeWidth="1.1"
        />
        <text x="748" y="129" textAnchor="middle" fill="var(--site-text)" fontSize="12" fontWeight="600">
          S3 / RustFS / OSS
        </text>
        <text x="748" y="147" textAnchor="middle" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          SigV4 Workspace Snapshots
        </text>

        {/* Horizontal links Row 2 */}
        <line x1="250" y1="135" x2="204" y2="135" stroke="var(--site-text-3)" strokeWidth="1.2" markerEnd="url(#archArrNeu)" />
        <line x1="610" y1="135" x2="656" y2="135" stroke="var(--site-text-3)" strokeWidth="1.2" markerEnd="url(#archArrNeu)" />

        {/* Row 3: OpenKruise WarmPool & Sandboxes + Standalone Agent Gateway */}
        <rect
          x="24"
          y="206"
          width="576"
          height="88"
          rx="10"
          fill="var(--site-bg)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
          strokeDasharray="4 3"
        />
        <text x="40" y="224" fill="var(--site-text-3)" fontSize="10" fontFamily="ui-monospace, monospace">
          OpenKruise SandboxSet WarmPool · Default-Deny TrafficPolicy (Zero East-West)
        </text>

        <rect
          x="44"
          y="234"
          width="156"
          height="48"
          rx="7"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="122" y="255" textAnchor="middle" fill="var(--site-text)" fontSize="11.5" fontWeight="600">
          Sandbox Pod A
        </text>
        <text x="122" y="271" textAnchor="middle" fill="var(--site-text-3)" fontSize="9.5" fontFamily="ui-monospace, monospace">
          dsh + envd · Zero Secret
        </text>

        <rect
          x="252"
          y="234"
          width="156"
          height="48"
          rx="7"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="330" y="255" textAnchor="middle" fill="var(--site-text)" fontSize="11.5" fontWeight="600">
          Sandbox Pod B
        </text>
        <text x="330" y="271" textAnchor="middle" fill="var(--site-text-3)" fontSize="9.5" fontFamily="ui-monospace, monospace">
          Busy-Forked Isolated
        </text>

        <rect
          x="442"
          y="234"
          width="140"
          height="48"
          rx="7"
          fill="transparent"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
          strokeDasharray="3 3"
        />
        <text x="512" y="255" textAnchor="middle" fill="var(--site-text-2)" fontSize="11" fontWeight="500">
          Warm Standby
        </text>
        <text x="512" y="271" textAnchor="middle" fill="var(--site-text-3)" fontSize="9.5" fontFamily="ui-monospace, monospace">
          ~18ms Claim Ready
        </text>

        {/* East-West Blocked symbol between Pod A and Pod B */}
        <line x1="200" y1="258" x2="252" y2="258" stroke="var(--site-err)" strokeWidth="1.4" strokeDasharray="3 3" />
        <circle cx="226" cy="258" r="9" fill="var(--site-surface)" stroke="var(--site-err)" strokeWidth="1.2" />
        <text x="226" y="262" textAnchor="middle" fill="var(--site-err)" fontSize="10" fontWeight="700">
          ✕
        </text>

        {/* Standalone Agent Gateway */}
        <rect
          x="644"
          y="214"
          width="192"
          height="74"
          rx="9"
          fill="var(--site-surface-2)"
          stroke="var(--site-border-strong)"
          strokeWidth="1.1"
        />
        <text x="740" y="239" textAnchor="middle" fill="var(--site-text)" fontSize="12" fontWeight="600">
          Agent Gateway
        </text>
        <text x="740" y="256" textAnchor="middle" fill="var(--site-text-2)" fontSize="10" fontFamily="ui-monospace, monospace">
          :8088 LLM / MCP / A2A
        </text>
        <text x="740" y="272" textAnchor="middle" fill="var(--site-ok)" fontSize="9.5" fontFamily="ui-monospace, monospace">
          Admin :15000 Blocked
        </text>

        {/* Arrows Hub -> Pool & Pool -> Agent Gateway */}
        <path d="M 380 170 L 330 230" stroke="var(--site-ok)" strokeWidth="1.35" fill="none" markerEnd="url(#archArrOk)" />
        <path d="M 340 170 L 148 230" stroke="var(--site-ok)" strokeWidth="1.35" fill="none" markerEnd="url(#archArrOk)" />
        <path d="M 480 170 L 512 230" stroke="var(--site-text-3)" strokeWidth="1.2" strokeDasharray="3 2" fill="none" markerEnd="url(#archArrNeu)" />
        <line x1="600" y1="251" x2="640" y2="251" stroke="var(--site-ok)" strokeWidth="1.35" markerEnd="url(#archArrOk)" />
      </svg>
    </div>
  );
}
