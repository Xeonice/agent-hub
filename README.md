# Agent Hub

**开源云端智能体沙箱控制面与管理平台** —— 采用彻底前后端分离架构，以 **Rust 控制面（`hub-server`）** 与 **React 纯静态控制台（`hub-console`）** 为核心，面向 OpenKruise / E2B 沙箱池提供毫秒级认领、双轨调度、零信任网络隔离与 S3 / OSS 工作区持久化能力。

- **官网托管**：[Vercel](./vercel.json)（通过 Git Integration 自动构建发布，零配置导入）
- **开源协议**：GNU General Public License v3.0 ([GPL-3.0](./LICENSE))

---

## 仓库拓扑（Umbrella & Submodules）

本仓库为 **Agent Hub 集成总仓**，负责整体架构文档、一键编排与项目官网维护，并通过 Git Submodules 分管两个独立子仓库：

| 目录 / 仓库 | 角色 | 技术栈 | 仓库地址 |
| :--- | :--- | :--- | :--- |
| [`hub-server/`](./hub-server) | 独立控制面后端与双轨调度器 | Rust · Axum · Tokio · SQLx · Tungstenite | https://github.com/Xeonice/hub-server |
| [`hub-console/`](./hub-console) | 纯静态前端管理控制台（零 Node BFF） | React 19 · TypeScript · Vite 6 · Tailwind v4 · Nginx | https://github.com/Xeonice/hub-console |
| [`website/`](./website) | 项目官网源码（Vercel 自动构建发布） | React 19 · TypeScript · Vite 6 · Tailwind v4 | 本仓维护 |
| [`docs/`](./docs/architecture.md) | 架构设计、安全边界与云端部署说明 | Markdown | 本仓维护 |

---

## 核心架构

```mermaid
flowchart TB
    Client["DSH Client / Hub Console (Nginx SPA :3200)"]
    Hub["Rust hub-server (:3100 · ~10 MiB RSS)<br/>Dual-Track Scheduler · Auth · HTTP/WS Mux Proxy"]
    Envoy["OpenKruise Envoy Sandbox Gateway (:7788)"]
    PG[("PostgreSQL<br/>Sessions · Cold Events · Vault")]
    S3[("S3 / RustFS / Aliyun OSS<br/>Workspace Snapshots")]
    GW["Standalone Agent Gateway (:8088)<br/>LLM · MCP · A2A (Zero Sandbox Secrets)"]

    subgraph Pool["OpenKruise SandboxSet WarmPool (Zero East-West TrafficPolicy)"]
        S1["Sandbox Pod A<br/>dsh + envd"]
        S2["Sandbox Pod B<br/>Busy-Forked Isolated Pod"]
    end

    Client -->|"REST / CORS / WS"| Hub
    Hub --> PG
    Hub --> S3
    Hub -->|"Claim / Proxy"| Envoy
    Envoy --> S1
    Envoy --> S2
    S1 -.->|"Egress :8088 Only"| GW
    S2 -.->|"Egress :8088 Only"| GW
```

### 核心特性

- **双轨沙箱调度（Dual-Track Scheduling）**：
  - `busy_fork`（默认推荐）：工作区空闲时直接复用原沙箱；探测到 Agent 正在执行时，自动从 WarmPool 分叉一台全新隔离沙箱并记录 `parentSandboxId` 谱系。
  - `dedicated`：1:1 强制独占全新隔离沙箱，适用于高风险或独立 Git 仓库任务。
  - `reuse_workspace`：优先复用/唤醒绑定同一工作区卷的沙箱。
  - 全链路支持 `Idempotency-Key` 幂等去重，防止弱网重试产生孤儿 Pod。
- **极致轻量与前后端彻底分离**：Rust 控制面生产镜像仅 ~37 MiB、常驻内存 ~10 MiB；前端控制台构建为纯静态 Nginx 镜像，无 Node.js 运行时依赖。
- **零信任安全边界**：沙箱默认禁止东西向互访（Default-Deny `NetworkPolicy` / 阿里云 ACS `TrafficPolicy`），上游模型密钥托管于独立 Agent Gateway 或 Hub `AES-256-GCM` Vault，沙箱内零明文密钥。
- **本地与云端零代码切换**：本地单机可跑 Colima k3s + RustFS，生产环境直接切换至阿里云 ACK + ACS Agent Sandbox + RDS PostgreSQL + 阿里云 OSS。

---

## 快速开始

### 1. 克隆集成仓库及子仓库

```bash
git clone --recursive https://github.com/Xeonice/agent-hub.git
cd agent-hub
```

如果已克隆主仓但未初始化子模块：

```bash
make init
```

### 2. Docker Compose 本地一键联调（PostgreSQL + RustFS + Hub + Console）

```bash
make up
# 访问管理后台：http://127.0.0.1:3200
# Rust 控制面健康检查：http://127.0.0.1:3100/healthz
```

### 3. 本地源码开发模式

```bash
make dev-server    # 启动 Rust hub-server (:3100, memory 模式)
make dev-console   # 启动 React hub-console (:3200, 自动代理 /api 到 :3100)
make dev-site      # 启动项目官网本地预览 (:4173)
```

### 4. 同步子仓库最新代码

```bash
make update
```

### 5. 部署官网到 Vercel

本仓根目录已提供 [`vercel.json`](./vercel.json)（同时 [`website/vercel.json`](./website/vercel.json) 兼容子目录导入）：

- **Vercel Dashboard（推荐）**：在 Vercel 中导入 `Xeonice/agent-hub`，保持默认配置即可自动构建 `website/` 并绑定 Git 推送自动发布。
- **Vercel CLI**：在仓库根目录执行 `npx vercel --prod` 即可发布。

---

## 文档导航

- [系统架构与双轨调度详解](./docs/architecture.md)
- [Rust 控制面 `hub-server` 说明](./hub-server/README.md)
- [React 管理台 `hub-console` 说明](./hub-console/README.md)

---

## License

Copyright (C) 2026 DouglasDong (`Xeonice`).

This project and its official sub-repositories are licensed under the **GNU General Public License v3.0 (`GPL-3.0`)**. See [LICENSE](./LICENSE) for the full license text.
