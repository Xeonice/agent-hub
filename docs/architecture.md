# Agent Hub 系统架构说明

## 1. 设计目标

Agent Hub 面向云端自主智能体执行场景（如 DeepSeek Harness Creator Mode 隔离沙箱），核心解决四个工程问题：

1. **毫秒级冷启动与弹性调度**：通过 OpenKruise `SandboxSet` 预热暖池（WarmPool），实现 ~20ms 级沙箱认领。
2. **并发任务不碰撞**：通过双轨调度器（Dual-Track Scheduler）平衡资源复用与任务隔离。
3. **零信任安全边界**：严格禁止沙箱东西向直连，保障上游大模型 API Key 零明文进入沙箱。
4. **本地与云端同构部署**：单机开发（Colima k3s + RustFS）与生产云（阿里云 ACK + ACS Agent Sandbox + RDS + OSS）共享同一套镜像与协议。

---

## 2. 双轨沙箱调度（Dual-Track Scheduling）

`hub-server` 在 `POST /api/sessions` 入口统一收口沙箱调度决策，支持三种显式策略与 `Idempotency-Key`（300 秒幂等窗口）：

| 策略 | 行为 | 适用场景 |
| :--- | :--- | :--- |
| `busy_fork`（默认） | 工作区绑定沙箱空闲时直接复用（`reused_idle`）；休眠时单飞唤醒（`woke_paused`）；探测到有活跃执行 turn 时自动从 WarmPool 分叉新隔离沙箱（`busy_forked`）并记录 `parentSandboxId` | 日常多会话并发与轻负载工作区 |
| `dedicated` | 每次强制从 WarmPool 认领全新 1:1 隔离沙箱 | 独立 Git 仓库、高风险脚本执行 |
| `reuse_workspace` | 始终复用/唤醒绑定到同一 `(tenantId, workspaceId)` 的沙箱 | 极致节省算力的单任务流 |

---

## 3. 零信任网络隔离与模型出口

- **禁止东西向直连（Zero East-West）**：所有沙箱 Pod 默认应用 Default-Deny `NetworkPolicy`（阿里云 ACS 环境升级为增强型 `TrafficPolicy`），阻断沙箱间横向互访、内网数据库（`:5432`）、对象存储（`:9000`）、管理后台（`:15000` / `:3200`）与云元数据服务（`169.254.169.254`）。
- **受控南北向通道**：入站仅允许 OpenKruise Envoy Gateway 访问沙箱 `3080` 与 `49983`；出站仅允许 DNS、Hub 控制面、中心模型网关代理口（`:8088`）与公网 HTTPS（`443`）。
- **沙箱零密钥（纯独立网关托管）**：上游模型 API Key 与路由全部托管在独立 Agent Gateway 中，Hub 管理台与沙箱内部均不保存明文密钥，沙箱内仅持短时效签名 JWT。

---

## 4. L1–L3 三层可观测性与前后端解耦

- **`hub-server`（Rust）**：承载全部控制面 API、PostgreSQL 持久化、S3/OSS SigV4 快照读写、OpenKruise WarmPool / Pod 资源探针、Prometheus `/metrics` 与内部 PromQL 聚合（`/api/ops/telemetry`）、HTTP/WS 双向代理及优雅降级。
- **`hub-console`（React + Nginx）**：纯静态单页应用，零 Node BFF、零重型图表依赖（原生 SVG 渲染 L1 沙箱 SLO / L2 容器与 PVC / L3 GenAI 延迟与成本 + 告警抽屉），内置 Nginx `HUB_UPSTREAM` 反代与动态主机插件分发。
