import { useEffect, useState } from "react";
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Box,
  Check,
  Copy,
  Cpu,
  Database,
  GitFork,
  Layers,
  Moon,
  ShieldCheck,
  Sun,
  Terminal,
  Zap,
} from "lucide-react";
import { ArchitectureDiagram } from "./components/ArchitectureDiagram";

type ThemeMode = "dark" | "light";
type PreviewTab = "overview" | "telemetry" | "models";
type QuickTab = "submodules" | "compose" | "dev";

const LS_THEME = "agent_hub_site_theme";

const REPOS = {
  umbrella: "https://github.com/Xeonice/agent-hub",
  server: "https://github.com/Xeonice/hub-server",
  console: "https://github.com/Xeonice/hub-console",
  gatewayPlugin: "https://github.com/Xeonice/dsh-plugin-agent-gateway",
};

const PREVIEW_TABS: Record<
  PreviewTab,
  { label: string; dark: string; light: string; caption: string }
> = {
  overview: {
    label: "总览",
    dark: "screenshots/console-dark.png",
    light: "screenshots/console-light.png",
    caption: "3 聚焦 KPI · 顶部告警胶囊 · 活跃沙箱实时 CPU/内存",
  },
  telemetry: {
    label: "三层可观测性",
    dark: "screenshots/telemetry-dark.png",
    light: "screenshots/telemetry-light.png",
    caption: "L1 沙箱 SLO / L2 容器与 PVC / L3 GenAI · 原生 SVG 图表",
  },
  models: {
    label: "模型网关",
    dark: "screenshots/models-dark.png",
    light: "screenshots/models-light.png",
    caption: "纯独立 Agent Gateway 模型池 · TTFT/TPOT/成本 · 零内置 Vault",
  },
};

const QUICK_COMMANDS: Record<QuickTab, { label: string; desc: string; code: string }> = {
  submodules: {
    label: "Submodules 联调",
    desc: "一次克隆集成仓及全部子仓库（HTTPS 免 SSH 密钥）",
    code: `git clone --recursive https://github.com/Xeonice/agent-hub.git
cd agent-hub
make test`,
  },
  compose: {
    label: "Docker Compose",
    desc: "本地一键拉起 PostgreSQL + RustFS + Rust Hub + Nginx 控制台",
    code: `git clone --recursive https://github.com/Xeonice/agent-hub.git
cd agent-hub
make up
# 打开管理后台: http://127.0.0.1:3200`,
  },
  dev: {
    label: "源码热重载开发",
    desc: "前后端独立启动，Rust 内存模式零外部依赖即可联调",
    code: `# 终端 1：启动 Rust 控制面 (:3100)
make dev-server

# 终端 2：启动 React 管理控制台 (:3200)
make dev-console`,
  },
};

function loadInitialTheme(): ThemeMode {
  if (typeof window === "undefined") return "dark";
  return window.localStorage.getItem(LS_THEME) === "light" ? "light" : "dark";
}

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(() => loadInitialTheme());
  const [previewTab, setPreviewTab] = useState<PreviewTab>("overview");
  const [quickTab, setQuickTab] = useState<QuickTab>("submodules");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    window.localStorage.setItem(LS_THEME, theme);
  }, [theme]);

  const base = import.meta.env.BASE_URL;
  const activePreview = PREVIEW_TABS[previewTab];
  const screenshotSrc = `${base}${theme === "dark" ? activePreview.dark : activePreview.light}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(QUICK_COMMANDS[quickTab].code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const capabilities = [
    {
      icon: GitFork,
      title: "双轨沙箱调度",
      desc: "默认 busy_fork 空载复用、并发忙时自动从暖池分叉新隔离沙箱，兼顾秒级体验与零碰撞；支持 dedicated 独占与 Idempotency-Key 防重试多开。",
    },
    {
      icon: Zap,
      title: "毫秒暖池与过期自愈",
      desc: "原生对接 OpenKruise SandboxSet WarmPool，认领 P95 约 36ms；单飞唤醒锁与 TTL 过期自动重领恢复，透明代理 HTTP 与 WS Mux 通道。",
    },
    {
      icon: Activity,
      title: "L1–L3 三层可观测与告警",
      desc: "Rust 控制面聚合 Prometheus、Kubelet 与 KSM 指标，内置原生 SVG 趋势图、16 条告警规则与 8 探针抽屉，并一键衔接 Grafana 深度排障。",
    },
    {
      icon: ShieldCheck,
      title: "零信任东西向隔离",
      desc: "Default-Deny NetworkPolicy / 阿里云 ACS TrafficPolicy 严格禁止沙箱横向互访；沙箱仅持有短时效签名 JWT，无内网横向穿透风险。",
    },
    {
      icon: Cpu,
      title: "纯独立模型网关协同",
      desc: "所有上游模型 API Key 与路由统一由独立 Agent Gateway（LLM / MCP / A2A）托管，Hub 与沙箱零内置 Vault、零明文密钥，实时统计 TTFT / TPOT 与美元成本。",
    },
    {
      icon: Database,
      title: "S3 / RustFS / OSS 快照",
      desc: "Rust 原生 AWS SigV4 零 SDK 对象存储客户端，实时监测 PVC 磁盘 / Inode 水位与快照 SLO；单机用 RustFS，生产无缝切阿里云 OSS。",
    },
  ];

  return (
    <div className="min-h-screen" style={{ background: "var(--site-bg)", color: "var(--site-text)" }}>
      {/* Sticky Minimal Header */}
      <header
        className="sticky top-0 z-30 backdrop-blur-md"
        style={{
          background: "var(--site-header)",
          borderBottom: "1px solid var(--site-border)",
        }}
      >
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-6">
          <a href="#" className="flex items-center gap-2.5 no-underline" style={{ color: "var(--site-text)" }}>
            <div
              className="flex h-7 w-7 items-center justify-center rounded-lg"
              style={{ background: "var(--site-logo-bg)", color: "var(--site-logo-fg)" }}
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.1"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 2.5 3.5 7.2v9.6L12 21.5l8.5-4.7V7.2L12 2.5Z" />
                <path d="M12 12 20.5 7.2" />
                <path d="M12 12v9.5" />
                <path d="M12 12 3.5 7.2" />
              </svg>
            </div>
            <span className="text-sm font-semibold tracking-tight">Agent Hub</span>
          </a>

          <nav className="hidden items-center gap-6 text-[13px] md:flex" style={{ color: "var(--site-text-2)" }}>
            <a href="#capabilities" className="no-underline transition hover:opacity-100" style={{ color: "inherit" }}>
              核心能力
            </a>
            <a href="#architecture" className="no-underline transition hover:opacity-100" style={{ color: "inherit" }}>
              系统架构
            </a>
            <a href="#repositories" className="no-underline transition hover:opacity-100" style={{ color: "inherit" }}>
              子仓库
            </a>
            <a href="#quickstart" className="no-underline transition hover:opacity-100" style={{ color: "inherit" }}>
              快速开始
            </a>
          </nav>

          <div className="flex items-center gap-2">
            <div className="site-seg" role="group" aria-label="深浅色主题切换">
              <button
                type="button"
                onClick={() => setTheme("dark")}
                className={`site-seg-btn ${theme === "dark" ? "active" : ""}`}
                aria-label="深色主题"
              >
                <Moon className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span className="hidden sm:inline">深色</span>
              </button>
              <button
                type="button"
                onClick={() => setTheme("light")}
                className={`site-seg-btn ${theme === "light" ? "active" : ""}`}
                aria-label="浅色主题"
              >
                <Sun className="h-3.5 w-3.5" strokeWidth={1.7} />
                <span className="hidden sm:inline">浅色</span>
              </button>
            </div>

            <a
              href={REPOS.umbrella}
              target="_blank"
              rel="noreferrer"
              className="site-btn site-btn-sm"
            >
              <span>GitHub</span>
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.7} />
            </a>
          </div>
        </div>
      </header>

      {/* Hero Section */}
      <section className="mx-auto max-w-6xl px-6 pb-16 pt-16 sm:pt-20">
        <div className="mx-auto max-w-3xl text-center">
          <div
            className="inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs"
            style={{
              background: "var(--site-surface)",
              border: "1px solid var(--site-border)",
              color: "var(--site-text-2)",
            }}
          >
            <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: "var(--site-ok)" }} />
            <span className="site-mono">v2.4 · GPL-3.0</span>
            <span style={{ color: "var(--site-text-3)" }}>·</span>
            <span>Rust 控制面 + 原生 SVG 三层可观测控制台</span>
          </div>

          <h1 className="mt-6 text-3xl font-semibold tracking-tight sm:text-5xl sm:leading-[1.15]">
            云端智能体沙箱控制面，
            <br />
            毫秒认领、零信任隔离与全栈可观测
          </h1>

          <p className="mx-auto mt-5 max-w-2xl text-[15px] leading-relaxed" style={{ color: "var(--site-text-2)" }}>
            Agent Hub 将 Rust 高性能编排控制面（<code className="site-mono text-[13.5px]">hub-server</code>）与零 Node BFF 纯静态管理台（<code className="site-mono text-[13.5px]">hub-console</code>）彻底解耦，面向 OpenKruise / E2B 沙箱池提供双轨调度、纯独立 Agent Gateway 零密钥协同、S3/OSS 持久化与 L1–L3 实时遥测。
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <a href="#quickstart" className="site-btn site-btn-primary">
              <Terminal className="h-4 w-4" strokeWidth={1.7} />
              <span>快速开始</span>
            </a>
            <a href={REPOS.umbrella} target="_blank" rel="noreferrer" className="site-btn">
              <span>浏览 GitHub 集成仓</span>
              <ArrowUpRight className="h-4 w-4" strokeWidth={1.7} />
            </a>
          </div>
        </div>

        {/* Real Live Hub Console v2.4 Multi-View Screenshot Frame */}
        <div className="mt-12">
          <div
            className="overflow-hidden rounded-xl"
            style={{
              background: "var(--site-surface)",
              border: "1px solid var(--site-border-strong)",
              boxShadow: "var(--site-shadow)",
            }}
          >
            <div
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
              style={{ borderBottom: "1px solid var(--site-border)", color: "var(--site-text-3)" }}
            >
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--site-border-strong)" }} />
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--site-border-strong)" }} />
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: "var(--site-border-strong)" }} />
                </div>
                <span className="site-mono ml-1 hidden md:inline">
                  Hub Console v2.4 · {activePreview.caption}
                </span>
              </div>

              <div className="site-seg" role="tablist" aria-label="控制台实机视图切换">
                {(Object.keys(PREVIEW_TABS) as PreviewTab[]).map((k) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={previewTab === k}
                    onClick={() => setPreviewTab(k)}
                    className={`site-seg-btn ${previewTab === k ? "active" : ""}`}
                  >
                    {PREVIEW_TABS[k].label}
                  </button>
                ))}
              </div>
            </div>
            <img
              src={screenshotSrc}
              alt={`Agent Hub Console v2.4 ${activePreview.label} 实机界面预览`}
              className="block h-auto w-full"
            />
          </div>
        </div>

        {/* Benchmark Proof Strip */}
        <div className="mt-10 grid grid-cols-2 gap-4 md:grid-cols-4">
          {[
            { num: "~14 MiB", label: "Rust 控制面常驻内存", sub: "含 Prometheus 聚合零 GC" },
            { num: "~36 ms", label: "WarmPool P95 认领", sub: "OpenKruise SandboxSet" },
            { num: "95 kB", label: "原生 SVG 控制台 gzip", sub: "零重型图表库 · 零 Node BFF" },
            { num: "16 / 8", label: "告警规则与采集探针", sub: "L1 沙箱 · L2 容器 · L3 GenAI" },
          ].map((stat) => (
            <div key={stat.label} className="site-card px-5 py-4">
              <div className="site-mono text-2xl font-semibold tracking-tight">{stat.num}</div>
              <div className="mt-1 text-xs font-medium">{stat.label}</div>
              <div className="mt-0.5 text-[11px]" style={{ color: "var(--site-text-3)" }}>
                {stat.sub}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Core Capabilities */}
      <section
        id="capabilities"
        className="py-16"
        style={{ borderTop: "1px solid var(--site-border)" }}
      >
        <div className="mx-auto max-w-6xl px-6">
          <div className="max-w-xl">
            <div className="site-mono text-xs uppercase tracking-wider" style={{ color: "var(--site-text-3)" }}>
              Capabilities
            </div>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight">为生产级智能体编排打磨的核心能力</h2>
            <p className="mt-2 text-sm" style={{ color: "var(--site-text-2)" }}>
              去掉冗余胶水层与重复密钥库，将调度、隔离、快照与三层可观测收敛到极简而稳固的 Rust 控制面。
            </p>
          </div>

          <div className="mt-8 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {capabilities.map((cap) => {
              const Icon = cap.icon;
              return (
                <div key={cap.title} className="site-card flex flex-col gap-3 p-5">
                  <div
                    className="flex h-9 w-9 items-center justify-center rounded-lg"
                    style={{
                      background: "var(--site-surface-2)",
                      border: "1px solid var(--site-border)",
                      color: "var(--site-text)",
                    }}
                  >
                    <Icon className="h-[18px] w-[18px]" strokeWidth={1.65} />
                  </div>
                  <h3 className="text-sm font-semibold">{cap.title}</h3>
                  <p className="text-xs leading-relaxed" style={{ color: "var(--site-text-2)" }}>
                    {cap.desc}
                  </p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Architecture */}
      <section
        id="architecture"
        className="py-16"
        style={{ borderTop: "1px solid var(--site-border)" }}
      >
        <div className="mx-auto max-w-6xl px-6">
          <div className="max-w-xl">
            <div className="site-mono text-xs uppercase tracking-wider" style={{ color: "var(--site-text-3)" }}>
              Architecture
            </div>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight">前后端解耦、零东西向隔离与三层遥测拓扑</h2>
            <p className="mt-2 text-sm" style={{ color: "var(--site-text-2)" }}>
              单机 Colima k3s 与阿里云 ACK / ACS 生产环境共用同一套镜像、网络隔离模型与 Prometheus / Grafana 指标体系。
            </p>
          </div>

          <div className="mt-8">
            <ArchitectureDiagram />
          </div>
        </div>
      </section>

      {/* Sub-Repositories */}
      <section
        id="repositories"
        className="py-16"
        style={{ borderTop: "1px solid var(--site-border)" }}
      >
        <div className="mx-auto max-w-6xl px-6">
          <div className="max-w-xl">
            <div className="site-mono text-xs uppercase tracking-wider" style={{ color: "var(--site-text-3)" }}>
              Sub-Repositories
            </div>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight">集成总仓分管的两个独立子仓库</h2>
            <p className="mt-2 text-sm" style={{ color: "var(--site-text-2)" }}>
              各子仓独立构建、独立发版、独立容器化，同时通过 <code className="site-mono text-xs">agent-hub</code> 的 Git Submodules 统一编排与版本锁定。
            </p>
          </div>

          <div className="mt-8 grid grid-cols-1 gap-5 md:grid-cols-2">
            <div className="site-card flex flex-col justify-between gap-5 p-6">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Box className="h-4 w-4" strokeWidth={1.7} />
                    <span className="site-mono text-sm font-semibold">Xeonice/hub-server</span>
                  </div>
                  <span className="site-tag site-mono">GPL-3.0</span>
                </div>
                <p className="mt-3 text-xs leading-relaxed" style={{ color: "var(--site-text-2)" }}>
                  独立 Rust 后端控制面服务：实现双轨沙箱调度、Idempotency-Key 幂等、OpenKruise WarmPool 与 Pod 资源映射、PostgreSQL 冷历史、S3/OSS SigV4 快照、Prometheus 三层遥测聚合（`/api/ops/telemetry`）及 HTTP/WS 双向代理。
                </p>
                <div className="mt-4 flex flex-wrap gap-1.5">
                  {["Rust 1.90", "Axum 0.8", "Tokio", "SQLx", "Tungstenite", "Prometheus"].map((t) => (
                    <span key={t} className="site-tag site-mono">
                      {t}
                    </span>
                  ))}
                </div>
              </div>
              <div className="pt-3" style={{ borderTop: "1px solid var(--site-border)" }}>
                <a href={REPOS.server} target="_blank" rel="noreferrer" className="site-btn site-btn-sm">
                  <span>进入 hub-server 仓库</span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                </a>
              </div>
            </div>

            <div className="site-card flex flex-col justify-between gap-5 p-6">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <Layers className="h-4 w-4" strokeWidth={1.7} />
                    <span className="site-mono text-sm font-semibold">Xeonice/hub-console</span>
                  </div>
                  <span className="site-tag site-mono">GPL-3.0</span>
                </div>
                <p className="mt-3 text-xs leading-relaxed" style={{ color: "var(--site-text-2)" }}>
                  独立纯静态前端控制台：基于 React 19 + TypeScript + Tailwind v4 构建，Nginx Alpine 托管，内置石墨深色 / 极简浅色双主题、零依赖原生 SVG 三层遥测图表、告警与探针抽屉、纯独立 Agent Gateway 模型视图及动态主机 DSH 插件一键安装。
                </p>
                <div className="mt-4 flex flex-wrap gap-1.5">
                  {["React 19", "TypeScript", "Native SVG", "Tailwind v4", "Nginx Alpine"].map((t) => (
                    <span key={t} className="site-tag site-mono">
                      {t}
                    </span>
                  ))}
                </div>
              </div>
              <div className="pt-3" style={{ borderTop: "1px solid var(--site-border)" }}>
                <a href={REPOS.console} target="_blank" rel="noreferrer" className="site-btn site-btn-sm">
                  <span>进入 hub-console 仓库</span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.7} />
                </a>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Quick Start */}
      <section
        id="quickstart"
        className="py-16"
        style={{ borderTop: "1px solid var(--site-border)" }}
      >
        <div className="mx-auto max-w-4xl px-6">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="site-mono text-xs uppercase tracking-wider" style={{ color: "var(--site-text-3)" }}>
                Quick Start
              </div>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight">一分钟本地拉起全栈</h2>
            </div>

            <div className="site-seg">
              {(Object.keys(QUICK_COMMANDS) as QuickTab[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setQuickTab(k)}
                  className={`site-seg-btn ${quickTab === k ? "active" : ""}`}
                >
                  {QUICK_COMMANDS[k].label}
                </button>
              ))}
            </div>
          </div>

          <div className="site-card mt-6 overflow-hidden">
            <div
              className="flex items-center justify-between gap-3 px-4 py-3 text-xs"
              style={{ borderBottom: "1px solid var(--site-border)", color: "var(--site-text-2)" }}
            >
              <span>{QUICK_COMMANDS[quickTab].desc}</span>
              <button type="button" onClick={() => void handleCopy()} className="site-btn site-btn-sm">
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5" strokeWidth={1.8} style={{ color: "var(--site-ok)" }} />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.7} />
                    <span>复制命令</span>
                  </>
                )}
              </button>
            </div>
            <pre
              className="site-mono m-0 overflow-x-auto p-5 text-[12.5px] leading-relaxed"
              style={{ background: "var(--site-code-bg)", color: "var(--site-code-fg)" }}
            >
              <code>{QUICK_COMMANDS[quickTab].code}</code>
            </pre>
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="py-10" style={{ borderTop: "1px solid var(--site-border)" }}>
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 text-xs" style={{ color: "var(--site-text-3)" }}>
          <div className="flex items-center gap-2.5">
            <span className="font-semibold" style={{ color: "var(--site-text)" }}>
              Agent Hub
            </span>
            <span>·</span>
            <span>Licensed under GNU GPL-3.0</span>
          </div>
          <div className="flex flex-wrap items-center gap-5">
            <a href={REPOS.umbrella} target="_blank" rel="noreferrer" className="no-underline hover:underline" style={{ color: "inherit" }}>
              agent-hub
            </a>
            <a href={REPOS.server} target="_blank" rel="noreferrer" className="no-underline hover:underline" style={{ color: "inherit" }}>
              hub-server
            </a>
            <a href={REPOS.console} target="_blank" rel="noreferrer" className="no-underline hover:underline" style={{ color: "inherit" }}>
              hub-console
            </a>
            <a href={REPOS.gatewayPlugin} target="_blank" rel="noreferrer" className="no-underline hover:underline" style={{ color: "inherit" }}>
              dsh-plugin-agent-gateway
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
