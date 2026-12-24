# `control-plane` 跨项目契约核对与修正清单（v1.0 → v1.1）

> **文档用途**：本文档汇总了对上游 `control-plane` 冻结契约（`HANDOFF.md` v1.0 及 `03-service-integrations.md`、`05-downstream-refactoring-and-control-loops.md`）与本机现网代码/数据库/集群/网络实测基线的逐项核对结果，以及已拍板的 4 项架构级升级共识，可直接回传给 `control-plane` 作为 **v1.1 修订依据**。
>
> **核对日期**：2026-12-22 ｜ **变更性质**：纯核对与修订建议（尚未改动任何上游仓库文件、业务代码或运行态配置）

---

## 1. 核对范围与已确认无误项

### 1.1 核对基线
- **上游契约**：`control-plane/docs/`（`HANDOFF.md` v1.0、`03-service-integrations.md`、`05-downstream-refactoring-and-control-loops.md`；当前上游处于纯文档设计阶段，`cp-auth-sdk` 尚未产出代码）。
- **`agent-hub` 实测基线**：`agent-hub`（Rust `hub-server` + React `hub-console` + `sandbox-image` + k3s `default` / `memory-e2e` 集群），以及并行工作树 `agent-hub (phase2-shared-memory)`。
- **本机 `agent-gateway`（Bifrost）实测基线**：`agent-gateway`（Maxim Bifrost OSS `v2.9.1` + Caddy `ai.bifrost.proxy` + `ai.bifrost.cloudflared` + `data/bifrost/config.db` 表结构）。
- **关联下游设计**：`mem0/murex`（`docs/openviking-adapter-design.md` v2.0）与 `filebase/cetacean`（`docs/03-integrations.md`）。

### 1.2 已验证属实项
1. **`hub-server` 3 处历史隐患全部属实**：
   - `hub-server/src/sandbox/scheduler.rs:351` 与 `hub-server/src/sandbox/lifecycle.rs:284` 将 `SANDBOX_JWT.sub` 错写为临时 `sandbox_id`，应修正为真实 `owner_principal_id`；
   - `hub-server/src/routes/mux_proxy.rs:128` 仅校验 `session.tenant_id == user.tenant_id`，缺失会话归属者与项目级权限校验；
   - `hub-server/migrations/0001_schema.sql:46` 中 `user_profiles` 主键仅 `tenant_id`，应升级为 `(tenant_id, principal_id)`。
2. **Bifrost `config_client` 全局安全开关全部就绪**：
   - `enforce_auth_on_inference = 1`、`enforce_governance_header = 1`、`enforce_vk_object_ownership = 1` 均已开启；
   - `vk_rotation_cooldown_ns` 当前为 `0`，可直接配置为 `600000000000`（10 分钟冷却窗口）以支持零停机 VK 轮换。
3. **存量对象清单与本机探活状态一致**：
   - 4 把存量 Virtual Key（`personal-external-cli`、`mem0-test`、`macmini-monitor-probe`、`agent-hub-sandboxes`）与 5 个 MCP Client（`context7`、`mac_host_monitor`、`Notion`、`Vercel`、`Cloudflare`）全部存在；
   - 本机 `macmini-monitor` 已改探 `http://127.0.0.1:8088/health` 与 `http://127.0.0.1:15021/healthz/ready`，不依赖 `:15000`。

---

## 2. 本次敲定的 4 项架构级升级共识（v1.1 方向）

### 共识 A：「统一出站 API 网关（第 1 层）」与「AI/MCP 网关（第 2 层）」分层，`agent-hub` 保持纯调度
- **`agent-hub` 职责纯粹化**：严格仅负责沙箱调度、生命周期与终端 Mux 代理，**不承载 `filebase` / `mem0` 业务代理流量**；`phase2-shared-memory` 中临时内嵌的 `routes/memory.rs` 按既定规划抽离至独立 `viking-bridge`。
- **两层出站网关拓扑**：将现网 Bifrost 前置的 Caddy `:8088`（`ai.bifrost.proxy`）定位升级为**统一沙箱出站 API 网关（Outbound Egress Gateway）**（中长期可独立为 `edge-gateway` / Envoy），站在所有数据面服务之前：
  - `/v1/*`、`/anthropic/*`、`/openai/*`、`/mcp*` → **Bifrost（`127.0.0.1:8080`，模型 + MCP 网关）**；
  - `/memory/*` → **`viking-bridge`（`mem0` REST 兼容层）**；
  - `/filebase/*` → **`filebase`（元数据 REST / 换取 S3 预签名直传 URL；`/mcp` 可直接挂入 Bifrost MCP Gateway 或经此处转发）**。
- **`TrafficPolicy` 零改动**：沙箱出站仍仅放行 `kube-dns`、Hub `:3100`、统一出站网关 `:8088` 与受控公网 `:443`；由出站网关统一剥离外部/沙箱自带的 `X-Service-Key`、`X-Tenant-Id`、`X-Actor-Id` 头。
- **Zero-Secret Sandbox 两步演进**：
  - **Phase 1（M1~M3，联调闭环）**：沙箱仍经 `mint-sandbox-bundle` 领票并统一经 `:8088` 出站，但对**沙箱专用**（`actor_type = "agent_runtime"`）的 `memory_token` 与 `filebase_token` 有效期**对齐 `cp.sandbox`（6 小时）**，消除 45 分钟断联风险（安全靠 `<1s` 推式撤权兜底）。
  - **Phase 2（M4+，零改造下游）**：出站网关开启原生 `Caddy forward_auth`（或 `Envoy ext_authz`），调用 `control-plane` 无状态注入接口（如 `GET /internal/v1/egress/resolve`）动态注入 LLM 项目 VK、MCP 个人主 VK 与 15 分钟短效能力票；沙箱 `/run/dsh/session.env` **彻底瘦身为仅保留 1 把 `SANDBOX_JWT`**。远期针对不可改 BaseURL 的第三方公网服务（如 `github.com`）再叠加「正向代理 + 域名绑定占位符替换」。**`control-plane` 始终是唯一凭证保管与 RBAC 真源，出站网关 100% 无状态。**

### 共识 B：MCP OAuth 分级与 LLM / MCP 双 VK 解耦（同用户跨沙箱免重复授权）
- **公共/系统 MCP**（`context7`、`mac_host_monitor`）：保持 `auth_type = none`，按角色模板精确控制工具白名单（高危 `mac_host_monitor` 默认仅授权 `platform_super_admin`）。
- **个人 SaaS MCP**（`Notion`、`Vercel`、`Cloudflare`）：从现网 `auth_type = oauth`（网关共享单管理员 Token，`mcp_oauth_tokens.auth_mode = 'shared'`）升级为 **`per_user_oauth`**，确保不同用户间凭据严格隔离。
- **双 VK 解耦（消除 OSS 版重复授权）**：实测本机 Bifrost OSS `v2.9.1` 的 `per_user_oauth` 默认按 **`(virtual_key_id, mcp_client_id)`** 索引存储 Token（`flow_mode = "vk"`，`auth_mode = 'vk'`），`oauth_user_tokens` 为 `0` 行。若每项目沙箱和 CLI 各自用不同 VK 调 MCP，用户在项目 A 授权完切到项目 B 会被迫重复授权。因此 v1.1 明确拆分为两类 VK：
  - **LLM 推理（`/v1/*`、`/anthropic/*`）** → 使用项目隔离 VK（`vk_user_project`，挂在项目 `Team` 下，按项目核算预算与限流）；
  - **MCP 调用（`/mcp`）** → 使用用户个人长期主 VK（`vk_user_mcp` / `vk_user_cli`），保证**同一用户授权一次后，跨所有项目沙箱与本机 CLI 完全通用、无需重复授权**。
  - 冻结账号时，控制面在 `<1s` 内同步将该用户的 `vk_user_mcp` 与全部 `vk_user_project` 置为 `is_active = false`。

### 共识 C：秒级撤权黑名单统一共用 1 个轻量 Redis
- `control-plane`、`agent-hub`、`filebase`、`mem0`（`viking-bridge`）统一共用 **1 个轻量共享 Redis**（`revoke:jti:*`、`revoke:actor:*`、`revoke:proj:*`），天然支持多副本水平扩展与 TTL 自动过期，并与 `filebase` Collabora WOPI 锁复用基础设施。
- `cp-auth-sdk` 仅允许单副本本地开发/单测在未配置 `REDIS_URL` 时回退进程内存（与 `mem0` `openviking-adapter-design.md` v2.0 保持一致）。

### 共识 D：废弃旧资产与明确唯一代码基线
- 分发卡 A 仅覆盖 `agent-hub`（Rust `hub-server` + React `hub-console` + `sandbox-image`），**移除已废弃的 TS `apps/hub`（`agent-platform`）**与对应 `@cp/auth-sdk` 要求；
- 遗留 Hub 内置加密 Vault 路径（`/api/llm/providers*`、`/llm/p/{provider_id}/*`、`SecretVault`、`cloud_llm_providers`）**直接废弃下线**，不再投入权限改造。

---

## 3. 分发卡 D（本机 Bifrost）精确修正表

| 编号 | 级别 | 原契约要求 | 本机实测事实 / 风险 | v1.1 修正要求 |
| :--- | :---: | :--- | :--- | :--- |
| **D-P0-1** | **P0** | Caddy `:15000` 改为 `http://127.0.0.1:15000, http://192.168.5.2:15000`（未配 `bind`） | macOS 宿主机网卡**无 `192.168.5.2`**（实测仅 `127.0.0.1` / `192.168.10.248` / `192.168.64.1` / `<tailscale-ip>`）。Caddy 不写 `bind 127.0.0.1` 仍会监听 `0.0.0.0:15000`；强行 `bind 192.168.5.2` 会直接启动报错。已实测 Colima 内访问 `192.168.5.2:15021` 可穿透到宿主机 `127.0.0.1:15021`（HTTP `200`）。 | `:15000` 站点块须同时配置地址匹配 `http://127.0.0.1:15000, http://192.168.5.2:15000` **与 `bind 127.0.0.1`**，既封死局域网/Tailscale 直连，又保障 Colima k3s 内 `control-plane` 经 `192.168.5.2:15000` 访问。 |
| **D-P0-2** | **P0** | M2 立即为 `:15000` 全部请求强制校验 `X-CP-Bifrost-Bridge`（缺失即 `403`） | `ai.bifrost.cloudflared` 将公网 `https://gateway-ui.example.com` 反代至 `:15000`；按原排期控制面 UI 在 M4 才交付，提前开启硬门禁会导致 M2~M4 期间彻底锁死 Bifrost Web UI 与浏览器 OAuth 重授权入口（现网 `Vercel` `oauth_configs.status` 当前正是 `failed`）。 | 调整切换门禁：**待 `control-plane` 完整接管 Bifrost 管理页与 MCP OAuth 授权流后**，再同步下线 `gateway-ui.example.com` 隧道并开启 `X-CP-Bifrost-Bridge` 硬门禁；期间先排查修复 `Vercel` OAuth 授权状态。 |
| **D-P0-3** | **P0** | 称 `Notion` / `Vercel` / `Cloudflare` 依托独立 VK 隔离每用户 OAuth | 查 `config.db`：3 个 SaaS MCP 的 `auth_type` 全部为 **`oauth`（共享单管理员 Token）**，`mcp_oauth_tokens` 为 3 条共享记录，`oauth_user_tokens` 为 `0` 行；且 OSS `per_user_oauth` 默认按 `(virtual_key_id, mcp_client_id)` 存 Token。 | 补齐「3 个 SaaS MCP 由 `oauth` 升级为 `per_user_oauth` + 用户自助授权流」任务项，并按共识 B 统一经个人长期主 VK（`vk_user_mcp`）承载 MCP OAuth。 |
| **D-P1-1** | **P1** | 要求 Customer / Team / Virtual Key 均写 `metadata.managed_by = "control-plane"` | 查 SQLite schema：仅 `governance_virtual_keys` 有 `metadata` 列，**`governance_customers` 与 `governance_teams` 均无 `metadata` 列**。 | Customer / Team 仅使用 `cp:` 命名前缀 + 控制面 `bifrost_bindings` ID 映射识别，不对这两类对象传 `metadata` 字段。 |
| **D-P1-2** | **P1** | `03-service-integrations.md` 调用样例使用 `Authorization: Basic` | 实测 `GET :15000/api/session/is-auth-enabled` 返回 `auth_type: "password"`，Bifrost OSS 管理端走 `POST /api/session/login` 签发会话令牌（`sessions` 表）。 | `control-plane` 编写 Bifrost 管理客户端前须实测确认 `/api/governance/*` 是否兼容 Basic Auth，建议统一走 `POST /api/session/login` 并缓存刷新会话令牌。 |
| **D-P2-1** | **P2** | 备注 `macmini-monitor-probe` 用于宿主机监控探活 `/v1/models` | 本机 `macmini-monitor` 已迁移为探 `:8088/health` 与 `:15021/healthz/ready`，该探针 VK 当前仅由 `./scripts/ctl.sh health` / `models` 手动调用。 | 收编为只读服务账号 `svc-host-monitor` 的 `vk_service` 时，契约描述同步更新为「仅限 `ctl.sh` 与按需模型目录探活」。 |

---

## 4. 分发卡 A（`agent-hub`）精确修正表

| 编号 | 级别 | 原契约要求 | 现网代码 / 集群实测事实 | v1.1 修正要求 |
| :--- | :---: | :--- | :--- | :--- |
| **A-P0-1** | **P0** | 同时改造 `agent-platform`（TS `apps/hub`）与 `agent-hub`（Rust） | `agent-platform` 为早期 TS 原型（已停更）；唯一线上运行与演进主仓是 `agent-hub`（Rust `hub-server` + React `hub-console`）。 | 分发卡 A 目标仓库收敛为 **`agent-hub` 唯一仓库**，删除 TS `apps/hub` 与 `@cp/auth-sdk` 改造要求。 |
| **A-P0-2** | **P0** | `POST /internal/auth/revoke` 写入 Redis 黑名单 | `hub-server/Cargo.toml` 无 Redis 依赖；k3s `default` / `memory-e2e` 与 Helm Chart 中目前只有 Postgres + MinIO，无 Redis。 | 按共识 C 在 Helm Chart 与部署清单中接入平台共用轻量 Redis，`hub-server` 通过 `cp-auth-sdk` 接入 `REDIS_URL`（仅本地单测允许内存回退）。 |
| **A-P0-3** | **P0** | 直接废除全局 `AGENT_GATEWAY_SANDBOX_KEY` 并退役 `agent-hub-sandboxes` | `hub-server/src/llm/gateway.rs:77-85` 依赖该全局 Key 调 `:8088/v1/models` 做网关健康探活并向所有沙箱推送全局模型列表；直接删除会导致 `ops/overview` 报 `401 unhealthy`，或用服务 Key 把用户无权模型塞进 DSH 选择器。 | ① Hub 自身网关健康探活改为免 Key `GET :8088/health`；② 沙箱模型同步改为持该沙箱自己的 `vk_user_project`（或交由沙箱内插件）按人拉取 `/v1/models`。 |
| **A-P0-4** | **P0** | 唤醒或到期前 30 分钟覆写 `/run/dsh/session.env` 完成无感续签 | `sandbox-image/entrypoint.sh` 与 `sandbox-image/sync-tailer.mjs:13` 仅在 Pod 首次启动读取一次环境变量；`memory-providers.json` 也是静态生成；仅重写文件对已在跑的进程无效，45 分钟能力票必断联。 | **Phase 1**：`mint-sandbox-bundle` 对沙箱专用能力票 TTL 对齐 `cp.sandbox`（6h），同时改造 `sync-tailer.mjs` 每次上报动态重读 `/run/dsh/session.env`、`lifecycle.rs` 的 `ensure_running` 在 `resume_sandbox` 时同步重签；**Phase 2**：切换至出站网关 `forward_auth` 动态注入，彻底消除沙箱内续票。 |
| **A-P0-5** | **P0** | 「严禁改 `TrafficPolicy`」同时向沙箱发 `filebase_token` / `memory_token` 直连独立服务 | `deploy/helm/agent-platform/templates/trafficpolicy.yaml` 仅放行 `kube-dns`、Hub `:3100`、Bifrost `:8088` 与公网 `:443`（封死全部 RFC1918 私网），沙箱无法直连独立 `filebase` 或 `viking-bridge`。 | 按共识 A 统一经前置出站网关 `:8088`（`/memory/*`、`/filebase/*`）转发；**保持 `TrafficPolicy` 零改动**与 `agent-hub` 纯调度定位。 |
| **A-P1-1** | **P1** | A.1 权限表遗漏部分路由且仍给 `/api/llm/providers*` 加权；`03` 文档写 `/internal/workspaces/*` | 实查源码存在 `GET /api/ops/telemetry`（`telemetry.rs:19`）、`GET /api/usage`、`GET /api/llm/gateway`；快照内部路径实际为单数 **`/internal/workspace/snapshot`**；且内置 LLM Vault 已决定彻底移除。 | 增补 `/api/ops/telemetry`（`agent.ops:read`）、`/api/usage`（`agent.session:read` 或 `agent.ops:read`）、`/api/llm/gateway`（已登录或 `agent.ops:read`）；修正快照路径为单数；明确 `/api/llm/providers*` 直接下线废弃。 |
| **A-P1-2** | **P1** | 直接新增 `0004_principal_ownership.sql` 修改 `user_profiles` 主键 | `hub-server/src/db/postgres.rs:35-53` 无迁移版本表，每次启动用 `SCHEMA_SQL.split(';')` 全量重跑 DDL；且 `main` 只有 `0001_schema.sql`，`phase2-shared-memory` 有 `0001` + `0003`。 | 先引入正规版本化迁移 runner（如 `sqlx::migrate!`），再执行 `0004_principal_ownership.sql`；同时明确先以 `main` 接入控制面还是先完成 `phase2` 中 `routes/memory.rs` 向 `viking-bridge` 的抽离。 |

---

## 5. 上游文档内部 3 处字段/命名不一致修正

| 序号 | 冲突位置 | 当前两种写法 | 建议统一为 |
| :---: | :--- | :--- | :--- |
| 1 | `HANDOFF.md` 1.4 vs `03-service-integrations.md` §1.2 | `"pause_sandboxes": true` vs `terminate_active_sandboxes: true` | **`"pause_sandboxes"`** |
| 2 | `HANDOFF.md` 1.1 vs `HANDOFF.md` 1.2 / A.3 | `AUTH_COMPAT_LEGACY=true` vs `CP_AUTH_MODE=dual` | 删除 `AUTH_COMPAT_LEGACY`，统一保留 **`CP_AUTH_MODE`** |
| 3 | `HANDOFF.md` C.1 vs `03-service-integrations.md` §3.2 | Memory JWT `"sub"` vs `"actor_id"` | 统一以 **`"sub"`** 为必填主字段（可选防御性同值附带 `actor_id`） |

---

## 6. 建议修订后的协作排期与 Zero-Secret 衔接

```text
M0（契约冻结）  control-plane 按本清单发布 HANDOFF v1.1 + 输出测试版 Rust cp-auth-sdk
M1（底座就绪）  部署平台共用轻量 Redis + 完成 control-plane 登录 / RBAC / JWKS / mint-sandbox-bundle（含双 VK 与 6h 沙箱票选项）
M2（边缘与下游）Caddy :8088 补 /memory/*、/filebase/* 与头剥离；filebase 与独立 viking-bridge 联调 JWKS / Redis 撤权 / 审计回流
M3（Hub 灰度）  agent-hub 引入 sqlx::migrate!、接入 cp-auth-sdk 与 ActiveWsRegistry、退役内置 Vault 与全局 VK；Bifrost 升级 SaaS MCP 为 per_user_oauth 并修复 Vercel OAuth
M4（终态收口）  control-plane 管理台完整接管 Bifrost UI/OAuth 后锁死 :15000（bind 127.0.0.1 + X-CP-Bifrost-Bridge）并下线 gateway-ui 隧道；出站网关开启 forward_auth 切入 Zero-Secret Phase 2（沙箱仅留 SANDBOX_JWT）
```
