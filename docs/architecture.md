# Agent Hub 整体分层架构设计（v3.0）

> **架构基线**：2026-12-22 整体分层协同与零密钥沙箱（Zero-Secret Sandbox）架构定稿
> **关联契约修订**：[control-plane 契约核对与 v1.1 修正清单](./control-plane-handoff-review-v1.1.md)

---

## 1. 设计目标与平台职责边界

Agent Hub 面向云端自主智能体执行场景（如 DeepSeek Harness 隔离沙箱），在平台整体分层体系中保持**纯粹的沙箱资源调度与终端代理引擎**定位。平台各层职责严格正交，杜绝双控制面与职责蔓延：

| 平台层级 / 组件 | 核心定位 | 明确红线（不做什么） |
| :--- | :--- | :--- |
| **`control-plane`** | 唯一身份、RBAC、凭证密库/签发（Ed25519 JWKS）、推式撤权与统一审计真源 | 不承载高频推理、文件字节流或沙箱运行时调度 |
| **`agent-hub`（本项目）** | 纯粹的云端沙箱资源调度（WarmPool / 双轨调度）、生命周期管理与 HTTP/WS Mux 终端代理（`hub-server` + `hub-console`） | 不维护用户/角色/密码表；不代理 `filebase`/`mem0` 业务流量；**无内置 LLM Key Vault** |
| **第 1 层：统一出站 API 网关（`:8088`）** | 沙箱唯一业务出网口（现阶段复用宿主机 Caddy `ai.bifrost.proxy`，中长期独立为 `edge-gateway` / Envoy）；负责路径分发、伪造内网头剥离、访问日志与未来 Zero-Secret 凭证注入 | 不建独立数据库、不自持 RBAC 策略（100% 无状态执行） |
| **第 2 层：专业数据面服务** | `Bifrost`（`127.0.0.1:8080`，LLM 模型路由/计费 + MCP OAuth 聚合）、`viking-bridge`（独立三域共享记忆适配层 / OpenViking）、`filebase`（独立产物与资料空间 / Collabora WOPI） | 不自行实现用户登录与角色表；只消费控制面公钥验签与撤权通知 |
| **共享基础底座** | PostgreSQL（各服务业务表与元数据）、S3 / RustFS / Aliyun OSS（快照与对象）、**共用轻量 Redis**（全站 `<1s` 撤权黑名单与 WOPI 锁）、Prometheus + Grafana（L1–L3 可观测） | 严格禁止沙箱 Pod 直连任何底层存储或管理端口 |

---

## 2. 全局分层全景架构图

```mermaid
flowchart TB
    subgraph Entry["接入与控制入口"]
        Client["DSH 客户端 / 浏览器"]
        Console["Hub Console (React 19 + Nginx :3200)"]
        CP["control-plane (Ed25519 JWKS / RBAC / 凭证真源)"]
    end

    subgraph HubLayer["Agent Hub 纯调度控制面 (:3100)"]
        Hub["Rust hub-server (DualTrackScheduler / Lifecycle / Mux Proxy / PromQL)"]
    end

    subgraph SandboxPool["OpenKruise WarmPool (Zero East-West TrafficPolicy)"]
        Envoy["Envoy sandbox-gateway (:7788)"]
        PodA["Sandbox Pod A (dsh + envd)"]
        PodB["Sandbox Pod B (busy_forked)"]
    end

    subgraph Egress["第 1 层：统一出站 API 网关 (:8088 · Caddy / 未来 Envoy)"]
        Edge["Outbound Egress Gateway (路径路由 / 头剥离 / 未来 forward_auth 注入)"]
    end

    subgraph DataPlanes["第 2 层：专业数据面服务"]
        Bifrost["Bifrost AI & MCP Gateway (127.0.0.1:8080)"]
        Mem["viking-bridge (OpenViking 三域记忆)"]
        FB["filebase (产物空间 / 预签名直传)"]
    end

    subgraph Infra["共享基础底座与监控"]
        PG[("PostgreSQL")]
        S3[("S3 / RustFS / Aliyun OSS")]
        Redis[("共享轻量 Redis (撤权黑名单)")]
        Obs["Prometheus + KSM + Grafana (18 条分层告警)"]
    end

    Client -->|"cp.access JWT / WS Mux"| Hub
    Console -->|"Nginx 反代 /api"| Hub
    CP -.->|"JWKS 公钥 & <1s 推式撤权"| Hub
    CP -.->|"JWKS & 撤权"| Mem
    CP -.->|"JWKS & 撤权"| FB
    CP -.->|"治理编排 (:15000 收口)"| Bifrost

    Hub -->|"Claim / HTTP & WS Proxy"| Envoy
    Envoy --> PodA
    Envoy --> PodB
    PodA -->|"内部事件与快照 (:3100)"| Hub

    PodA -.->|"唯一业务出网口 (:8088)"| Edge
    PodB -.->|"唯一业务出网口 (:8088)"| Edge

    Edge -->|"/v1/*, /anthropic/*, /mcp"| Bifrost
    Edge -->|"/memory/*"| Mem
    Edge -->|"/filebase/*"| FB

    Hub --> PG
    Hub --> S3
    Hub --> Redis
    Mem --> Redis
    FB --> Redis
    Hub -.->|"PromQL / Alerts"| Obs
    Bifrost -.->|":15020/metrics"| Obs
```

---

## 3. 双轨沙箱调度与会话生命周期（Agent Hub 核心）

`hub-server` 在 `POST /api/sessions` 入口统一收口沙箱调度决策，基于 OpenKruise `SandboxSet` 预热暖池（WarmPool）实现 ~20ms 级冷启动认领，并支持 `Idempotency-Key`（300 秒幂等窗口）防重复创建：

| 策略 | 行为 | 适用场景 |
| :--- | :--- | :--- |
| `busy_fork`（默认） | 工作区绑定沙箱空闲时直接复用（`reused_idle`）；休眠时单飞唤醒（`woke_paused`）；探测到有活跃执行 turn 时自动从 WarmPool 分叉新隔离沙箱（`busy_forked`）并记录 `parentSandboxId` | 日常多会话并发与轻负载工作区 |
| `dedicated` | 每次强制从 WarmPool 认领全新 1:1 隔离沙箱 | 独立 Git 仓库、高风险脚本执行 |
| `reuse_workspace` | 始终复用/唤醒绑定到同一 `(tenantId, workspaceId)` 的沙箱 | 极致节省算力的单任务流 |

- **生命周期与归属隔离演进**：
  - 闲置 30 分钟自动触发工作区快照并休眠释放算力，唤醒时由单飞锁自愈拉起；
  - `sessions` / `sandboxes` 增补 `owner_principal_id` 字段，与 `control-plane` 对齐会话级归属校验；`user_profiles` 主键由 `tenant_id` 升级为 `(tenant_id, principal_id)`；
  - `mux_proxy.rs` 新增内存 `ActiveWsRegistry`，收到 `<1s` 撤权通知时即时切断目标用户的在线 WebSocket 终端并按需暂停活跃沙箱；
  - 数据库迁移从全量 `split(';')` 升级为版本化迁移（如 `sqlx::migrate!`）。

---

## 4. 两层出站网关与 Zero-Secret Sandbox 演进路线

### 4.1 为什么将「通用出站 API 网关」与「模型/MCP 网关」前后分层
- **AI 网关（Bifrost）**专注于模型协议转换、Token 计费、Virtual Key 预算限流与 MCP 工具/OAuth 聚合，天生不适合转发普通业务 REST；
- **统一出站 API 网关（`:8088`）**站在最前方守住沙箱唯一业务出网口，平级分发 `/v1/*` + `/mcp`（Bifrost）、`/memory/*`（`viking-bridge`）和 `/filebase/*`（`filebase`），并统一剥离外部/沙箱自带的 `X-Service-Key`、`X-Tenant-Id`、`X-Actor-Id` 头。
- **网络隔离策略零改动**：沙箱 `NetworkPolicy`（阿里云 ACS 环境升级为增强型 `TrafficPolicy`）继续严格保持 Default-Deny——禁止东西向互访，阻断数据库（`:5432`）、对象存储（`:9000`）、管理后台（`:15000` / `:3200`）与云元数据（`169.254.169.254`）；出站仅放行 DNS、Hub `:3100`、统一出站网关 `:8088` 与受控公网 HTTPS（`:443`）。

### 4.2 Zero-Secret Sandbox 三阶段演进

| 阶段 | 沙箱内持有凭据 | 出站网关（`:8088`）职责 | 下游服务与插件改动 |
| :--- | :--- | :--- | :--- |
| **Phase 1（当前联调）** | `SANDBOX_JWT` + `mint-sandbox-bundle` 签发的隔离 VK 与沙箱专用能力票（`memory_token`/`filebase_token` **对齐 6h TTL**） | 按路径平级分发至 Bifrost / `viking-bridge` / `filebase`，统一剥离伪造内网头，记录访问日志 | `sync-tailer.mjs` 动态重读 `/run/dsh/session.env`；`resume_sandbox` 自动续签 |
| **Phase 2（内部 Zero-Secret 闭环）** | **仅保留 1 把 `SANDBOX_JWT`**（彻底零真实下游密钥） | 启用原生 `Caddy forward_auth`（或 `Envoy ext_authz`）调用 `control-plane` 无状态接口动态注入 LLM 项目 VK、MCP 个人主 VK 与 15m 短效能力票 | **`Bifrost` / `filebase` / `viking-bridge` 零代码改动**；长会话永不因短效票过期中断 |
| **Phase 3（全外网零信任）** | 同上（第三方 CLI 仅持假占位符） | 叠加正向代理、公网域名级白名单（替代全放开 `:443`）与域名绑定占位符替换（如 `github.com`） | 防护 Prompt Injection 窃取令牌与数据外泄 |

---

## 5. 统一身份鉴权、MCP OAuth 分级与秒级撤权闭环

1. **Ed25519 JWKS 本地验签**：`hub-server`、`filebase`、`viking-bridge` 统一接入 `cp-auth-sdk`，仅拉取 `control-plane` 公钥（`/.well-known/jwks.json`）本地 `0.1ms` 验签，`SANDBOX_JWT.sub` 填真实 `owner_principal_id`。
2. **共享轻量 Redis 秒级撤权**：冻结账号、移出项目或添加显式 Deny 时，`control-plane` 并发推送撤权通知，各服务写入共用轻量 Redis 黑名单（支持多副本扩容与 TTL 自动回收）；`agent-hub` 同步断开在线 WebSocket 并暂停活跃沙箱，全链路 `<1s` 封杀。
3. **MCP OAuth 分级与 LLM / MCP 双 VK 解耦**：
   - 公共/系统 MCP（`context7`、`mac_host_monitor`）保持 `auth_type = none` 并按角色控制工具白名单（`mac_host_monitor` 仅授权 `platform_super_admin`）；
   - 个人 SaaS MCP（`Notion`、`Vercel`、`Cloudflare`）升级为 **`per_user_oauth`**，用户间凭据严格隔离；
   - **双 VK 解耦**：因 Bifrost OSS `v2.9.1` 的 `per_user_oauth` 默认按 `(virtual_key_id, mcp_client_id)` 存 Token，**LLM 推理**使用项目隔离 VK（`vk_user_project` 按项目独立计费限流），**MCP 调用**使用个人长期主 VK（`vk_user_mcp` / `vk_user_cli`），实现**同一用户一次授权、跨所有项目沙箱与本机 CLI 完全通用**。
4. **Bifrost `:15000` 管理面锁死时机**：待 `control-plane` 管理台完整接管 Bifrost 配置页与 MCP OAuth 授权流后，再同步下线 `gateway-ui.example.com` 隧道，并将 Caddy `:15000` 收窄为 `bind 127.0.0.1` + 地址匹配 `127.0.0.1:15000, 192.168.5.2:15000` + `X-CP-Bifrost-Bridge` 硬门禁。

---

## 6. 持久化、记忆解耦与 L1–L3 三层可观测性

- **状态分层与物理隔离**：沙箱运行时凭证置于 `/run/dsh/`，与 `/workspace` 工作区 S3/OSS SigV4 快照物理分离；冷会话事件持久化于 PostgreSQL。
- **共享记忆独立解耦**：`phase2-shared-memory` 验证完成的 OpenViking（PG+S3）+ 气隙离线 `memory-embedder`（`egress: []`）三域记忆控制面，按既定方向抽离为独立 **`viking-bridge`** 服务，通过统一出站网关 `/memory/*` 对沙箱提供兼容接口。
- **彻底移除内置 LLM Vault**：下线历史遗留的 `/api/llm/providers*`、`/llm/p/*`、`SecretVault` 与 `cloud_llm_providers`；`hub-server` 网关健康探活改为免 Key `GET :8088/health`，模型发现按沙箱自身 VK 执行。
- **L1–L3 三层可观测性**：
  - **`hub-server`（Rust）**：内置 Prometheus `/metrics` 与 1.5s 超时 / 5s 缓存 PromQL 聚合层（`/api/ops/telemetry`，需 `agent.ops:read` 权限），纳管 `bifrost-gateway` 指标采集（8 / 8 Targets `UP`）与 **18 条**分层告警规则（L1: 5 / L2: 5 / L3: 8）。
  - **`hub-console`（React + Nginx）**：纯静态单页应用，零 Node BFF、零重型图表依赖（原生 SVG 渲染 L1 沙箱 SLO / L2 容器与 PVC / L3 GenAI 延迟与成本），未来移除手填 Token 框并接入 `control-plane` 统一登录与权限显隐。

---

## 7. 本地与云端同构部署

- **本地开发（Mac mini）**：Colima k3s + RustFS + 独立 `launchd` 托管的 `bifrost-gateway` / `ai.bifrost.proxy` / `ai.bifrost.cloudflared` 与 5 路端口转发，宿主机服务与 k3s 集群解耦常驻。
- **生产云（阿里云）**：ACK + ACS Agent Sandbox（增强型 `TrafficPolicy`）+ RDS PostgreSQL + 阿里云 OSS + 云 Redis，共享同一套镜像、Helm Chart 与控制面协议。
