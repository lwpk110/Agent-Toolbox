# ADR-017：支持个人自托管云端部署 Agent-Toolbox 网关（VPS / Cloudflare / GitHub / GCP 等）

本文提议在保留 Local-First 默认模式的前提下，为单用户个人自托管云端网关定义部署模式、安全基线、平台支持矩阵与分阶段实施计划。它不引入托管多租户 SaaS，用户始终掌握自己的实例、密钥与数据。

- **状态**：`Proposed`（待项目所有者评审与接受；接受前不改变任何现有运行时行为）
- **日期**：2026-12-05
- **关联**：[ADR-001](./001-single-daemon.md)（单一守护进程与 stdio-proxy）、[ADR-006](./006-gitops-and-vault.md)（GitOps 与 Local Vault）、[ADR-007](./007-cross-agent-gateway.md)（跨 Agent 本地工具网关）、[ADR-008](./008-real-path-acceptance.md)（真实路径验收）、[ADR-011](./011-sync-dedicated-branch.md)（同步专用分支）、[ADR-012](./012-console-session-auth.md)（控制台会话鉴权）、[ADR-013](./013-multi-platform-desktop-tauri.md)（多端桌面与 Rust 内核）、[ADR-014](./014-mcp-session-lifecycle.md)（MCP 会话生命周期）、[ADR-015](./015-downstream-resilience.md)（下游健康与熔断）、[ADR-016](./016-secret-intercept.md)（统一入口密钥拦截）

## 背景与问题

当前网关按 [ADR-007](./007-cross-agent-gateway.md) 定位为本机跨 Agent 工具网关：默认绑定 `127.0.0.1`（`TOOLBOX_BIND_ADDRESS`），MCP 入口与 `/api/v1` 只接受回环 `Host` / `Origin`，凭据是本机生成的 `data/mcp-token`（或 `TOOLBOX_MCP_TOKEN`），控制台会话靠 CLI 换取一次性码（[ADR-012](./012-console-session-auth.md)）。这套边界适合单机，但个人开发者越来越常遇到以下场景：

1. **多设备漫游**：办公室与家中开发机、平板或手机上的 Web 控制台，需要看到同一套下游配置、审计与 HITL 待批项，而不是每台机器各维护一份。
2. **云端或远程 AI Agent**：在云端运行的 Agent（CI 中的 Agent、远程开发环境、托管 Agent 平台）无法连到用户笔记本上的回环端口。
3. **7×24 在线聚合远程 MCP**：远程 Streamable HTTP / SSE 下游需要常驻的聚合点来维持健康检查、熔断状态（[ADR-015](./015-downstream-resilience.md)）与 `list_changed` 通知（[ADR-014](./014-mcp-session-lifecycle.md)），笔记本合盖后这些都会中断。
4. **跨端共享记忆与知识库**：Skill、知识库源文档与 Lockfile 已经能经 GitOps 同步（[ADR-006](./006-gitops-and-vault.md) / [ADR-011](./011-sync-dedicated-branch.md)），但运行时状态仍只在一台机器上。

本决策只针对**单用户个人自托管云端网关**：一个用户在自己的 VPS、云账号或开发环境里运行一份网关实例，自己持有 Bearer 令牌、Vault Master Key 与 GitOps 仓库。它**不是** [ADR-007](./007-cross-agent-gateway.md) 否决的「托管多租户 MCP SaaS 云」：本项目不运营共享服务、不引入多用户 IdP、不代管任何用户的密钥或数据。

把现有网关直接绑到公网地址不可行，原因如下：

- 回环 `Host` / `Origin` 校验会拒绝所有带域名的请求，要放开就必须换成显式允许名单，否则等于取消 DNS 重绑定防护。
- 控制台 Cookie 没有 `Secure` 属性，一次性码的签发依赖本机 CLI 读令牌文件。
- `/health` 与文档路由不鉴权，且 `/health` 会返回运行指标。
- 云实例可以访问实例元数据服务与 VPC 内网，远程 MCP URL 或 GitOps 配置一旦能指向这些地址，就可能读到云 IAM 凭据。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :--- |
| **方案 A**：坚持纯回环本机部署，不支持云端 | 无改动，攻击面最小 | 上述漫游、远程 Agent、7×24 场景只能靠用户自行搭隧道和反代，且每个人各自绕过回环校验，安全性反而更差 | 否决 |
| **方案 B**：转向多租户托管 SaaS 云 | 开箱即用，运维外包 | 违背 [ADR-007](./007-cross-agent-gateway.md) 的定位，密钥与审计离开用户控制，需要多租户隔离、计费与 IdP，范围远超当前项目 | 否决（与 ADR-007 一致） |
| **方案 C（建议采用）**：保留 Local-First 为默认模式；新增显式的 `cloud` 部署模式，分层支持单用户个人自托管云网关。以 OCI 容器镜像为基线，平台适配层渐进演进 | 默认行为不变；云端边界集中在一个开关下，可以统一 fail-closed；一份镜像覆盖 VPS、GCP、Cloudflare Containers、Codespaces 与通用 PaaS | 需要新增配置项与启动校验；无服务器形态（纯 Workers）需要额外解耦内核，周期较长 | **建议采用** |

## 决策与工程后果

### 1. 部署模式与安全边界（对齐 ADR-012 / ADR-014 / ADR-016）

引入 `TOOLBOX_DEPLOY_MODE=local|cloud`，默认 `local`。

**`local` 模式**：行为与现在完全一致。默认绑定回环，`Host` / `Origin` 只认回环，令牌来自 `data/mcp-token` 或 `TOOLBOX_MCP_TOKEN`。本 ADR 不改 `local` 模式的任何校验。

**`cloud` 模式**：启动时执行下列校验，任一项不满足就拒绝启动（fail-closed），不得降级运行。下文的配置项名称是提议名称，实现时可以调整，但语义必须保留。

- **禁止无鉴权**：`cloud` 模式下出现 `--allow-unauthenticated` 一律拒绝启动，与绑定地址无关。现有「非回环绑定时拒绝 `--allow-unauthenticated`」的检查继续保留。
- **强身份认证**：必须通过平台 Secret 注入 `TOOLBOX_MCP_TOKEN`，不得回落到自动生成的令牌文件。令牌需达到最低熵要求（例如至少 32 字节随机值，即 64 位十六进制或等价 base64），不满足时拒绝启动。比较继续使用定长摘要加 `timingSafeEqual`。Cloudflare Access 或 GCP IAP 等零信任前置是**叠加层**，不替代 Bearer：即使前置代理已认证，网关仍校验 Bearer，避免前置配置错误时网关直接裸露。
- **TLS 终止**：网关进程本身可以只监听容器内网或回环端口，但对公网只能经由反向代理（Caddy / Nginx）、Tailscale 或云边缘（Cloud Run、Cloudflare）提供 HTTPS。`cloud` 模式不提供「公网明文 HTTP」配置路径；`TOOLBOX_PUBLIC_ORIGIN` 必须是 `https://` 来源。
- **显式 `Host` / `Origin` 允许名单**：用 `TOOLBOX_PUBLIC_ORIGIN`（例如 `https://toolbox.example.com`）派生默认允许名单，并可用 `TOOLBOX_ALLOWED_HOSTS` / `TOOLBOX_ALLOWED_ORIGINS` 追加。`/api/mcp`、`/api/mcp/messages`、`/api/mcp/sse` 与 `/api/v1` 继续共用同一套校验，只是把「是否回环」换成「是否在允许名单内」。允许名单为空时拒绝启动，不得默认放行任意非回环来源。ADR-014 的 CORS 规则随之改为只对允许名单内的 `Origin` 回显。
- **受信任前置代理**：默认不信任 `X-Forwarded-Host` / `X-Forwarded-Proto` / `Forwarded`。只有配置了 `TOOLBOX_TRUSTED_PROXY`（代理来源地址或网段）时，才从这些头取原始主机与协议，且取到的值仍要经过允许名单。推荐让反向代理原样传递 `Host`，从而不必依赖转发头。
- **控制台会话**：Cookie 增加 `Secure`，保留 `HttpOnly`、`SameSite=Strict` 与带端口的名字。一次性码继续由持有 Bearer 的客户端换取（例如本机 CLI 指向远程网关地址，用 Bearer 调用登录码接口），令牌不进 URL、Cookie 或日志。ADR-012 中「不做非回环绑定下的远程控制台」一条，在 `cloud` 模式下由本 ADR 修订为「仅在满足本节全部约束时允许」。接受本 ADR 时需同步在 ADR-012 注明。
- **公开路由收敛**：`cloud` 模式下 `/health` 只返回存活状态（如 `{"status":"ok"}`），运行指标移到需鉴权的 `/api/v1` 下。文档、`/raw/:slug` 与 SPA 静态资源默认也要求控制台会话或 Bearer，避免把工作区文档暴露在公网。
- **密钥拦截不变**：[ADR-016](./016-secret-intercept.md) 的参数拦截与返回打码在 `cloud` 模式下默认开启。关闭 `redact` 中间件时在启动日志中给出明确警告。

**出站 SSRF 防护（基于现有 `src/server/outboundUrlGuard.ts`）**：

现有守卫已经把以下目标判为 `denied`，任何 `allowPrivateNetwork` 都不能放开：

- 链路本地 `169.254.0.0/16`，覆盖 AWS / GCP / Azure / 多数云的 `169.254.169.254`，包括 IMDSv2 的 `/latest/api/token` 路径。
- 阿里云 `100.100.100.200`、Azure WireServer `168.63.129.16`、AWS IPv6 IMDS `fd00:ec2::/32`。
- `metadata`、`metadata.google.internal`、`instance-data` 主机名。
- 组播、未指定地址、IPv4 映射的非常规形态，以及 Teredo、6to4 等隧道前缀。

DNS 解析结果即连接目标，重定向逐跳重新校验，跨源重定向时剥离 `Authorization` / `Cookie` / `Mcp-Session-Id`。

`cloud` 模式在此基础上再收紧：

- 远程下游的 `allowPrivateNetwork`、`TOOLBOX_MCP_REGISTRY_ALLOW_PRIVATE` 与 `TOOLBOX_GITHUB_ALLOW_PRIVATE` 默认视为关闭。在云实例里，「私有网络」意味着 VPC 内网与其它云资源，而不是用户家里的局域网。需要访问内网下游时，必须设置部署级开关（例如 `TOOLBOX_CLOUD_ALLOW_PRIVATE_NETWORK=true`），并在审计中记录。
- 元数据端点清单作为守卫的单元测试夹具维护。新增云厂商（如 Oracle Cloud、腾讯云）的元数据地址时，只增不减。
- `stdio` 下游的环境变量与参数不得引用云元数据凭据，例如 `GOOGLE_APPLICATION_CREDENTIALS` 指向实例服务账号时需显式声明。容器默认以非 root 用户运行，并尽量使用权限最小的服务账号，从而即使 SSRF 失守，能拿到的凭据也有限。

### 2. 下游 MCP 能力边界与混合拓扑

不同平台能跑的下游类型不同，ADR 与文档必须如实区分以下三类：

1. **远程 Streamable HTTP / SSE 下游**：所有平台都支持，受上节出站守卫与 [ADR-015](./015-downstream-resilience.md) 熔断约束。
2. **容器内受控 `stdio` 下游**：仅在具备完整容器进程运行时的环境中可用，包括 VPS、Compute Engine、Cloud Run、Cloudflare Containers、Codespaces 与通用容器 PaaS。仍受 `stdioCommandPolicy` 命令允许名单约束，`cloud` 模式下 `allowCustomCommand` 默认关闭。所需运行时（`node` / `npx`、`uv` / `uvx`、`python`）在镜像构建时预装，不在运行时临时下载。
3. **仅存于用户本地开发机的私有 `stdio` 下游**：例如访问本地文件系统、本地数据库或桌面应用的工具，不应、也无法搬到云端。支持两种接入：
   - **本机 `stdio-proxy` → 个人云网关**：现有 `bin/stdio-proxy.mjs` 已支持 `TOOLBOX_GATEWAY_URL` 与 `TOOLBOX_MCP_TOKEN`。本机宿主可以直接把云网关当作上游，前提是云网关的 `Host` 允许名单包含该域名。
   - **本机轻网关 ↔ 个人云网关（混合拓扑）**：本机仍运行一份 `local` 模式网关，持有本地敏感 `stdio` 下游，敏感工具继续在本机执行。云网关把本机网关当作远程 HTTP 下游聚合，反方向也可以。连接方向优先由本机主动出站（经 Cloudflare Tunnel 或 Tailscale），不在本机开放入站端口。两侧各自执行指纹锁（[ADR-004](./004-schema-integrity.md)）与密钥拦截。

```mermaid
flowchart LR
    subgraph Laptop["本机开发机"]
        HostA["宿主 Claude Code / Codex CLI"]
        Proxy["stdio-proxy"]
        LocalGW["本机轻网关 local 模式"]
        LocalStdio["私有 stdio 下游"]
    end
    subgraph Cloud["个人云网关 cloud 模式"]
        Edge["TLS 终止 + 可选 Access / IAP"]
        CloudGW["Agent-Toolbox 网关"]
        CStdio["容器内受控 stdio 下游"]
    end
    Remote["远程 HTTP / SSE 下游 MCP"]
    Mobile["平板 / 手机 Web 控制台"]
    CloudAgent["云端 / 远程 AI Agent"]

    HostA -->|"stdio"| Proxy
    Proxy -->|"HTTPS + Bearer"| Edge
    Mobile -->|"HTTPS + 会话 Cookie"| Edge
    CloudAgent -->|"HTTPS + Bearer"| Edge
    Edge --> CloudGW
    CloudGW --> CStdio
    CloudGW -->|"出站守卫"| Remote
    LocalGW --> LocalStdio
    LocalGW -->|"主动出站隧道"| Edge
```

### 3. 状态持久化、会话粘性与 Vault 密钥托管

- **单实例约束**：网关是有状态的单进程（[ADR-001](./001-single-daemon.md)）。[ADR-014](./014-mcp-session-lifecycle.md) 的会话表、SSE 通知流，[ADR-015](./015-downstream-resilience.md) 的健康快照与熔断状态都只在内存中，`server.health` 明确不持久化。因此每个用户只运行**一个**实例，所有平台都必须把最大实例数限制为 1。本 ADR 不提供水平扩展。
- **重启与缩容到零的后果**：实例重启、重新部署、缩容到零或容器休眠后，所有 `Mcp-Session-Id` 失效，SSE 流断开，下游健康与熔断状态归零。客户端收到 404 `Session not found` 后必须重新 `initialize`。这与 ADR-014 现有语义一致，不另做会话持久化。文档需明确说明，并在平台矩阵中标出哪些形态会频繁触发。
- **持久卷**：`TOOLBOX_HOME`（守护锁目录）与 `TOOLBOX_DATA_FILE`（运行时状态，其所在目录同时存放 `mcp-token` 与 `.vault-key` 回退文件）必须放在持久卷上，不得写进镜像层，也不得写进仓库的 `data/`（[ADR-008](./008-real-path-acceptance.md)）。`TOOLBOX_LOCK_FILE` 同样指向持久卷，不覆盖仓库基线锁（[ADR-011](./011-sync-dedicated-branch.md)）。网络文件系统（GCS FUSE、R2 挂载）的写入语义与本地磁盘不同，例如重命名不是原子操作、没有文件锁。Phase 2 必须验证现有持久化的写入方式在这些挂载上是否安全；不安全时，改为本地盘加定期快照，或换用 Filestore 等 POSIX 语义的存储。
- **Vault Master Key**：`cloud` 模式必须通过 `TOOLBOX_VAULT_MASTER_KEY` 注入 Master Key，来源是平台 Secret 机制：环境变量、Docker Secret、GCP Secret Manager、Cloudflare Secrets、GitHub Codespaces / Actions Secrets。不得回落到在持久卷上自动生成 `.vault-key`，不得硬编码，不得写入镜像、Compose 文件或仓库。缺失时拒绝启动。`TOOLBOX_MCP_TOKEN` 同理。
- **GitOps 灾备与重建**：配置、`toolbox.manifest.json`、Lockfile、`skills/*/SKILL.md` 与知识库源文档继续按 [ADR-006](./006-gitops-and-vault.md) / [ADR-011](./011-sync-dedicated-branch.md) 推送到用户私有 GitHub 仓库的专用分支（默认 `toolbox-sync`），推送门禁不变。云实例丢失时，用户用同一镜像、同一 Secret 与同一 GitOps 仓库重建实例：拉取同步分支，`vault://` 引用由注入的 Master Key 解密已有密文库；若密文库也丢失，按 ADR-006 的恢复流程补全。知识库索引在实例上本地重建，不同步二进制索引。

### 4. 多平台支持矩阵

| 平台与形态 | 等级 | 远程 HTTP/SSE 下游 | 容器内 `stdio` 下游 | SSE 长连接 | 持久状态 | 主要限制 | 适合谁 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| VPS（Docker Compose / systemd + Caddy / Nginx 或 Tailscale） | **Tier 1 一等推荐** | 支持 | 支持 | 支持，无平台超时 | 本地持久卷 | 需自行打补丁与备份 | 想要完整能力与最低复杂度的用户 |
| GCP Cloud Run（单实例） | **Tier 1 云原生推荐** | 支持 | 支持 | 支持，受请求超时上限约束 | Volume Mounts（GCS FUSE / Filestore） | 冷启动与重部署会重置会话；需固定单实例 | 已在 GCP、希望托管运维的用户 |
| GCP Compute Engine（VM + Docker Compose / systemd） | **Tier 1** | 支持 | 支持，适合重度进程池 | 支持 | 持久盘 | 运维同 VPS | 需要大量 `stdio` 下游、不接受冷启动的用户 |
| Cloudflare Tunnel + Zero Trust Access | **Tier 1 接入路径** | 取决于背后网关 | 取决于背后网关 | 支持 | 取决于背后网关 | 本身不是运行环境 | 想零端口暴露本机或 VPS 网关的用户 |
| Cloudflare Containers | **Tier 2** | 支持 | 支持 | 支持 | R2 快照（容器磁盘是临时的） | 容器休眠后会话重置；状态需落 R2 | 已在 Cloudflare 生态、想要边缘托管容器的用户 |
| Cloudflare Workers + Durable Objects | **Tier 3 远期** | 支持 | **不支持** | 支持（经 Durable Object） | Durable Object 存储 + R2 | 需要 Phase 3 内核解耦 | 只聚合远程下游、追求极简无服务器的用户 |
| GitHub Codespaces | **Tier 2 即开即用** | 支持 | 支持 | 支持 | Codespace 磁盘（删除即丢失） | 空闲超时会停机，不适合 7×24 | 想零自备服务器、按需开发的用户 |
| GitHub 仓库 + GHCR + Actions | **配套能力** | 不适用 | 不适用 | 不适用 | GitOps 仓库 | 只负责构建、发布与部署 | 所有平台的用户 |
| GitHub Pages | **不支持运行网关** | 不支持 | 不支持 | 不支持 | 无 | 只能托管静态站点 | 只用于文档站或静态原型 |
| Fly.io / Railway / Render / 自建 Kubernetes | **Tier 2 兼容** | 支持 | 支持 | 依平台超时而定 | 平台持久卷 | 需各自配置单实例与卷 | 已有偏好平台的用户 |

#### 4.1 VPS（Tier 1 一等推荐）

VPS 部署使用 Docker Compose（或 systemd 直接运行）。网关容器只在 Compose 内网监听，由 Caddy 自动申请证书并终止 TLS 后反代。也可以不开公网端口，只经 Tailscale 或 Cloudflare Tunnel 暴露。网关运行形态与本机几乎相同，没有架构折损：完整支持远程 MCP、容器内 `stdio` 下游、无超时的 SSE 长连接，`TOOLBOX_HOME` / `TOOLBOX_DATA_FILE` 挂在本地持久卷上。运维成本是系统补丁、镜像更新与卷备份。

```mermaid
flowchart LR
    Client["宿主 / 浏览器"] -->|"HTTPS"| Caddy["Caddy TLS 反代"]
    Caddy -->|"Compose 内网 HTTP"| GW["网关容器 cloud 模式"]
    GW --> Vol[("持久卷 TOOLBOX_HOME / TOOLBOX_DATA_FILE")]
    GW --> Stdio["容器内 stdio 下游"]
    GW -->|"出站守卫"| Remote["远程 MCP"]
```

#### 4.2 GCP（Tier 1 云原生推荐）

**Cloud Run**：

- 设置 `max-instances=1`，保证会话表与熔断状态只有一份。开启会话亲和（Session Affinity）。单实例时会话亲和主要用于重部署期间的新旧修订切换，它是尽力而为，不能代替单实例约束。
- 请求超时设为平台允许的较大值（Cloud Run 上限为 60 分钟），以支撑 Streamable HTTP 的 GET 通知流与遗留 SSE。超时到期时流会断开，客户端按 MCP 规范重连即可，会话本身不受影响，除非实例同时被回收。
- `min-instances=1`：实例常驻，避免冷启动，下游健康检查与熔断定时器持续运行。需配合「CPU 始终分配」（基于实例计费），否则请求之外的定时器得不到 CPU。代价是持续计费。
- `min-instances=0`：空闲时缩容到零以省费。代价是每次冷启动都会重置全部会话、SSE 流与内存健康态，客户端需重新 `initialize`，`stdio` 下游需重新拉起。只适合低频、能接受重连的用户。
- 持久化使用 Cloud Run Volume Mounts：GCS FUSE 或 Filestore（NFS）。写入语义的验证要求见第 3 节。Master Key 与令牌来自 Secret Manager 并以环境变量注入。
- 入口可以叠加 IAP 或仅限内部的入口设置，Bearer 仍然必须。

**Compute Engine**：VM 加 Docker Compose 或 systemd，入口用 IAP TCP 转发、Caddy，或 Cloudflare Tunnel。适合需要重度 `stdio` 进程池、不能接受冷启动与请求超时限制的用户。持久盘存放状态，Secret Manager 提供密钥。VM 的服务账号使用最小权限，并保持元数据守卫生效。

```mermaid
flowchart LR
    Client["宿主 / 浏览器"] -->|"HTTPS"| Front["Cloud Run 入口 / 可选 IAP"]
    Front --> Run["Cloud Run 单实例 max-instances=1"]
    SM["Secret Manager"] -->|"TOOLBOX_MCP_TOKEN / TOOLBOX_VAULT_MASTER_KEY"| Run
    Run --> Mount[("GCS FUSE 或 Filestore 卷")]
    Run -->|"出站守卫"| Remote["远程 MCP"]
```

#### 4.3 Cloudflare

Cloudflare 有三条路径，它们的成熟度与限制差别很大，不能混为一谈。

- **路径 (a)：Cloudflare Tunnel + Zero Trust Access**。现在就能用，不需要改网关运行时。`cloudflared` 在本机或 VPS 上主动出站建立隧道，把 `local` 或 `cloud` 模式网关暴露到用户自己的域名，入站端口为零。Access 策略限定只有用户本人（邮箱 / IdP）可访问；非浏览器的 MCP 客户端使用 Access Service Token。网关侧仍需 `cloud` 模式（或至少把隧道域名加入允许名单）与 Bearer 校验，Access 只是叠加层。
- **路径 (b)：Cloudflare Containers**。以同一 OCI 镜像运行完整的 TS 网关（以及后续的 Rust 网关），支持远程下游与容器内受控 `stdio` 下游。Containers 由 Durable Object 寻址与路由：固定使用单一 Durable Object 名称，就能保证只有一个网关实例。容器磁盘是临时的，状态需定期快照到 R2，并在启动时恢复。容器空闲休眠或重新部署时，会话按第 3 节重置。
- **路径 (c)：纯 Cloudflare Workers + Durable Objects（边缘无服务器形态）**。这是远期选项，有以下硬性架构约束：
  - Workers 没有 Node 或 POSIX 子进程运行时，无法拉起 `stdio` 下游。
  - Workers 也不能直接运行依赖 `express`、本地文件系统与 `node:http` 服务端的现有网关代码。
  - 要实现这一形态，必须先把路由、鉴权与会话状态机抽离为 Web Fetch API 兼容的核心（`Request` → `Response`）。之后由单个 Durable Object 承载会话表、SSE 流与下游健康状态，R2 保存持久化快照，出站守卫改用 Workers 的 `fetch`。
  - 这一形态只代理远程 HTTP / SSE 下游，适合只聚合远程 MCP、追求极简无服务器部署的用户。

#### 4.4 GitHub 生态

- **(a) GitHub Codespaces**：仓库提供 `.devcontainer`，一键拉起带网关、Web 控制台与预装 `stdio` 运行时的开发环境。转发端口保持「私有」可见性，GitHub 会先要求用户本人的 GitHub 身份认证，网关侧仍校验 Bearer。Codespaces 完整支持容器内 `stdio`、远程 MCP 与控制台，适合零自备服务器的即开即用体验。限制：空闲超时会停机，停止后会话重置；删除 Codespace 后磁盘状态丢失，因此不适合作为 7×24 网关，配置需依赖 GitOps 同步恢复。转发域名需加入 `Host` / `Origin` 允许名单。
- **(b) GitHub 仓库 + GHCR + Actions**：网关镜像由 GitHub Actions 构建并发布到 GHCR，镜像带版本标签与来源证明。用户的配置、Lockfile、Skill 与知识库源文档存于私有 GitOps 仓库的专用分支（ADR-006 / ADR-011）。Actions 工作流使用 GitHub Secrets 与 OIDC（例如 GCP Workload Identity Federation）部署到用户的 VPS、Cloud Run 或 Cloudflare，不在仓库中保存长期云凭据。
- **(c) GitHub Pages 边界**：GitHub Pages 只能托管静态站点，适合部署工程文档站或静态原型展示。它**无法**运行动态 MCP 网关后端，也不能保管任何密钥。文档中不得把 Pages 描述为网关部署目标。

#### 4.5 其他通用容器 / PaaS（Fly.io / Railway / Render / 自建 Kubernetes）

不为单一云厂商写专属代码。只要平台满足以下统一契约，就视为兼容：

- 同一 OCI 镜像。
- `/health` 存活探针（`cloud` 模式下只返回存活状态）。
- 一个挂载到 `TOOLBOX_HOME` / `TOOLBOX_DATA_FILE` 所在目录的持久卷。
- 经平台 Secret 注入 `TOOLBOX_MCP_TOKEN` 与 `TOOLBOX_VAULT_MASTER_KEY`。
- 设置 `TOOLBOX_DEPLOY_MODE=cloud` 与 `TOOLBOX_PUBLIC_ORIGIN`。
- 副本数固定为 1。Kubernetes 用 `replicas: 1` 加 `Recreate` 更新策略，避免滚动更新期间出现两个实例。
- `SIGTERM` 优雅退出，并清理下游进程树（ADR-001 / ADR-015）。

### 5. 分阶段实施计划

- **Phase 1（容器化与安全远程基线）**：
  - 提供 `Dockerfile`（非 root 用户、预装 `stdio` 运行时、`HEALTHCHECK` 指向 `/health`）与 `docker-compose.yml`（含 Caddy TLS 示例与持久卷）。
  - 实现 `TOOLBOX_DEPLOY_MODE=cloud` 的启动校验：无鉴权拒绝、令牌熵、Master Key 必填、允许名单非空、`TOOLBOX_PUBLIC_ORIGIN` 为 HTTPS。
  - 实现 `Host` / `Origin` 允许名单与 `TOOLBOX_TRUSTED_PROXY`，控制台 Cookie 加 `Secure`，收敛公开路由。
  - 在 `cloud` 模式下默认关闭各类 `allowPrivateNetwork`，补齐云元数据端点的守卫测试夹具。
  - 容器内 `SIGTERM` 优雅退出与进程树清理。
- **Phase 2（云平台一键模板与 GitHub Actions / Codespaces）**：
  - 提供 `.devcontainer`（Codespaces）。
  - 提供 GCP Cloud Run 与 Compute Engine 部署模板，含 `gcloud` 与 Terraform 示例，覆盖单实例、会话亲和、超时、卷与 Secret Manager。
  - 编写 Cloudflare Tunnel / Access 指南与 Cloudflare Containers 示例。
  - 提供 GitHub Actions → GHCR → VPS / GCP / Cloudflare 的发布流水线。
  - 验证持久化在 GCS FUSE、Filestore 与 R2 快照上的写入安全性。
- **Phase 3（无服务器 Web Fetch 核心适配与本地/云端混合联邦）**：
  - 在 TS 路由层或 [ADR-013](./013-multi-platform-desktop-tauri.md) 的 Rust `gateway-core` 中解耦 Express 绑定，形成 Web Fetch 兼容核心，以适配 Cloudflare Workers + Durable Objects。
  - 完善「本机轻网关 ↔ 个人云网关」的工具聚合（命名空间、指纹锁、密钥拦截在两侧的职责划分）与记忆同步。
  - Phase 3 开始前需要单独评估，必要时另开 ADR。

### 6. 验收门禁（对齐 ADR-008）

每个 Phase 的验收必须使用 `TOOLBOX_DEMO_DATA=off`、真实监听端口、真实 TLS 终止或真实反代头、真实 Bearer 鉴权与真实下游夹具（真实 `stdio` 子进程与真实远程 HTTP 夹具）。不得用内存假网关、演示数据或 `--allow-unauthenticated` 顶替。至少覆盖：

- `cloud` 模式下携带 `--allow-unauthenticated` 时进程拒绝启动；缺少 `TOOLBOX_MCP_TOKEN`、令牌熵不足、缺少 `TOOLBOX_VAULT_MASTER_KEY` 或允许名单为空时同样拒绝启动。
- 伪造的公网 `Host` 或 `Origin`（不在允许名单内）在 MCP 三条路由与 `/api/v1` 上都返回 403。未配置受信任代理时，伪造的 `X-Forwarded-Host` 不生效。
- 缺失或错误的 Bearer 返回 401；控制台 Cookie 带 `Secure`；公开的 `/health` 不返回运行指标。
- 远程下游 URL 指向 `169.254.169.254`、`metadata.google.internal`、`100.100.100.200`、`fd00:ec2::254`，或经重定向、DNS 解析落到这些地址时，都被出站守卫拒绝。`cloud` 模式下未显式开启部署级开关时，私有网段同样被拒绝。
- 跨公网反代环境中，本机 `stdio-proxy`（`TOOLBOX_GATEWAY_URL` 指向云网关）与 Streamable HTTP 客户端都能完成 `initialize`、`tools/list`、`tools/call`；下游增删时，宿主能收到 `notifications/tools/list_changed` SSE 通知。
- 实例重启后旧 `Mcp-Session-Id` 返回 404，客户端重新 `initialize` 后恢复正常。ADR-016 的密钥参数拦截在云端入口上同样生效。

本项只提出决策，不改变任何现有运行时行为。接受后，由各 Phase 的实现 PR 落地，并同步更新 [ADR-012](./012-console-session-auth.md) 中关于远程控制台的条款，以及[当前实现](../guides/current-implementation.md)文档。
