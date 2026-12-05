# 当前实现与设计边界

本文记录 `origin/main` 当前源码中的可运行能力，并将已落地、部分落地和仍属规划的内容分开说明。仓库包含真实网关路径，也包含控制台演示/夹具数据和沙箱；演示状态不代表真实下游执行。

## 当前能力

| 区域 | 已落地行为 | 边界 |
| --- | --- | --- |
| 进程与宿主 | `agent-toolbox install/uninstall` 支持 Antigravity、Claude Code、Codex CLI、OpenCode；Codex 支持 Windows/macOS/Linux 配置目标和 WSL 发行版。守护进程锁由 `TOOLBOX_HOME` 管理。 | 宿主传输能力依适配器而异；非内置宿主没有一键安装器。 |
| MCP 统一入口 | Streamable HTTP `/api/mcp` 会签发 Session ID，按 owner/host 校验，提供容量和空闲过期、DELETE 清理及 CORS；SSE 兼容入口仍可用。工具变更通过 `notifications/tools/list_changed` 推送。 | 会话与连接状态属于运行态；不是远程多租户托管服务。 |
| 下游连接 | stdio 与 HTTP MCP 真实连接、连接池、健康探测、指数退避重启及熔断；下游能力变更可刷新工具目录。 | 连接由配置启用，协议能力取决于下游支持和安全策略。 |
| MCP 协议 | 工具调用、Resources、Resource Templates、Prompts、Completion、Progress 和 Cancellation 有转发路径；服务端治理 `initialize.instructions` 并向宿主提供网关工作流指引。 | Elicitation、Sampling、Tasks、Roots、Logging、Subscription 尚未完整转发。 |
| 工具安全 | 指纹锁覆盖 `title`、`annotations`、`outputSchema`、`execution`；变化会隔离。统一入口支持 HITL 阻塞审批、Vault 引用注入、调用前密钥拦截和返回 `redact` / `reject` 模式。 | 频率、并发和返回大小限制、通用可配置策略/拦截器仍待实现。 |
| Registry 与导入 | 官方 MCP Registry 搜索、安装预览/校验/确认；Codex 配置导入；控制台导入助手可解析手动配置。 | 安装受命令白名单、固定版本和支持的包类型限制。 |
| Skill 与知识 | 双层目录包可按宿主挂载，文件可按需读取，挂载会推送工具列表变化；文档导入与跨宿主记忆可用。 | 知识检索是词法检索；本地向量引擎和语义路由未落地。 |
| GitOps 与 Vault | Vault 使用 AES-256-GCM 加密落盘；GitHub Contents API 真实同步到专用分支。 | 远程 OAuth 授权/刷新、跨设备密钥恢复流程仍未完整实现。 |
| 控制台 | `/api/v1` 默认受 MCP Bearer 令牌或同源会话保护；CLI 产生 60 秒一次性登录链接，兑换后设置 HttpOnly、SameSite=Strict Cookie。 | `--allow-unauthenticated` 仅用于受限的本机开发场景。 |
| 桌面 | Tauri v2 Phase 1 Linux x86_64 AppImage 构建路径；桌面壳托管网关 Sidecar。 | Windows/macOS 有构建准备说明，尚非已验证的发布产物。 |

## CLI 与常用入口

CLI 源码入口为 `src/cli.ts`，包提供的 `agent-toolbox` bin 入口指向 stdio 服务。仓库开发命令包括 `bun run dev`、`bun run cli -- console [--port N] [--open]`、`bun run cli -- install --host antigravity|claude|codex|opencode`、相应 `uninstall`、`import --host codex`、`status` 及 `serve --stdio [--host codex] [--port 3000]`。默认 HTTP 端口 3000，可用 `PORT` 指定。`TOOLBOX_GATEWAY_URL` 可指定 CLI / 桥接使用的网关地址。

真实 stdio 主机桥接见 [stdio MCP 入口](./stdio-mcp-entry.md)。主要 HTTP 路由包括 `GET /health`、控制台会话 `POST /api/v1/console/session`、Registry `GET /api/v1/registry/search`、导入助手 preview/confirm，以及 MCP `/api/mcp`、`/api/mcp/sse` 和 `/api/mcp/messages`。

## 状态、数据和安全变量

网关默认监听 `127.0.0.1`，可用 `TOOLBOX_BIND_ADDRESS` 配置。`TOOLBOX_HOME` 决定默认 `~/.agent-toolbox` 守护进程状态目录；`TOOLBOX_DATA_FILE` 指定 JSON 状态文件；`TOOLBOX_LOCK_FILE` 可指定 Schema 锁文件。`TOOLBOX_MCP_TOKEN` 可提供 MCP Bearer 凭证。演示与夹具的首次默认值由 `TOOLBOX_DEMO_DATA`、`TOOLBOX_FIXTURE` 控制，之后由持久化可见性设置管理。敏感返回策略字段为 `secretResponseMode`，可为 `redact` 或 `reject`。

演示/夹具种子及 JSON-RPC 沙箱服务于控制台展示和验证；真实 MCP 下游的发现与调用经 `downstreamPool` / `downstreamMcp` 处理。不要将演示数据或沙箱结果描述成真实外部服务执行结果。

## 仍未落地的目标

- 远程 MCP OAuth 授权和令牌刷新、按项目 Profiles。
- 工具调用频率、并发、返回大小限制，以及基于 annotations 的完整策略、自定义拦截器和审计导出。
- Claude Desktop、Cursor、Windsurf 等宿主一键安装。
- 本地向量数据库/嵌入模型与语义检索（见 [ADR-009](../adr/009-lexical-search-first.md)）。
- Elicitation、Sampling、Tasks 等协议扩展；完整跨平台 Tauri 桌面发布（见 [ADR-013](../adr/013-multi-platform-desktop-tauri.md)）。

## 代码入口

| 路径 | 职责 |
| --- | --- |
| `server.ts` | Express API、控制台同源会话、Registry/导入助手及 MCP HTTP/SSE 入口 |
| `src/cli.ts` | 宿主安装器、控制台登录、Codex 导入、状态与 stdio 命令 |
| `src/server/gatewayStore.ts` | 网关状态、持久化、策略、知识、Vault 与工具目录 |
| `src/server/mcpHandler.ts` | MCP 请求治理、工具调用及下游能力转发 |
| `src/server/downstreamMcp.ts`、`src/server/downstreamPool.ts` | 下游 stdio / HTTP 会话、连接复用与韧性 |
| `src/server/adapters/` | 四个宿主配置读写适配器 |

数据来源开关的具体语义及真实下游联调步骤见[快速上手](./getting-started.md)和[stdio 入口指南](./stdio-mcp-entry.md)。
