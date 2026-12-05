# 快速上手与日常实践

本指南介绍在本机启动 Agent-Toolbox、接入宿主、管理真实 MCP 下游和使用安全能力。当前版本默认监听回环地址 `127.0.0.1:3000`；下文以仓库根目录为工作目录。

## 环境与安装

需要 Node.js 22.12+（或 24 LTS）及 Bun。Bun 是仓库脚本、测试和桌面构建的主要运行器；服务和 CLI 的开发脚本也可通过 npm 调用。Windows 使用 PowerShell 时，直接运行 `bun` / `bun.exe`，避免从 `.bin` 目录调用包装脚本。

```sh
bun install --frozen-lockfile
bun run dev
```

开发服务器默认端口为 3000，可用 `PORT` 更改。`TOOLBOX_BIND_ADDRESS` 默认 `127.0.0.1`；将监听地址改为非回环地址前，应先理解认证和网络暴露边界。打开 `http://127.0.0.1:3000/health` 可检查服务。另开终端运行 `bun run cli -- status` 查看守护进程及 Codex CLI 状态。

## 安全登录控制台

```sh
bun run cli -- console --open
```

命令请求 `POST /api/v1/console/session` 并打印一次性登录链接；`--open` 尝试打开默认浏览器。链接限时 60 秒且只能兑换一次。兑换后服务端设置 HttpOnly、SameSite=Strict 会话 Cookie，后续控制台管理 API 只接受同源会话请求。MCP / 自动化脚本可用本机 `Authorization: Bearer <token>`。令牌不放进登录 URL、Cookie 或日志。

`--allow-unauthenticated` 是本地开发绕行选项，只跳过凭据要求；仍执行本机来源校验并限制回环绑定，也不会允许未认证请求签发控制台登录码。不要把它当成远程部署认证方式。可用 `TOOLBOX_GATEWAY_URL` 指定 CLI 访问的网关 URL。

仓库提供 `bun run dev:noauth` 作为本地开发脚本，会以 `--allow-unauthenticated` 启动；只建议在隔离的本机开发环境使用。

## 接入和卸载宿主

以下命令写入对应宿主配置，发现同名已有配置时会备份原文件。默认传输是 stdio；可用 `--transport http`，Claude 还支持 `--transport sse`。HTTP 服务端入口为 `http://127.0.0.1:3000/api/mcp`，SSE 兼容入口为 `/api/mcp/sse`。

```sh
bun run cli -- install --host antigravity
bun run cli -- install --host claude
bun run cli -- install --host codex
bun run cli -- install --host opencode
```

卸载对应配置：

```sh
bun run cli -- uninstall --host antigravity
bun run cli -- uninstall --host claude
bun run cli -- uninstall --host codex
bun run cli -- uninstall --host opencode
```

Codex 可选 `--platform windows|macos|linux` 指定配置目标；WSL 情形可附加 `--distro <发行版名>`。例如 `bun run cli -- install --host codex --platform linux --distro Ubuntu`。`--platform` 与 `--distro` 也可用于 Codex 的 `uninstall`、`import` 和 `status`。

通用 stdio MCP 客户端可使用仓库桥接入口：

```sh
bun src/cli/serve-stdio.ts --host codex --port 3000
```

CLI 别名为 `agent-toolbox serve --stdio [--host codex] [--port 3000]`。桥接器会连接本机网关，stdout 保留给 JSON-RPC，诊断输出到 stderr。Streamable HTTP 客户端配置 `http://127.0.0.1:3000/api/mcp`；遗留 SSE 客户端使用 `/api/mcp/sse` 接收事件并向 `/api/mcp/messages` POST 消息。HTTP MCP 初始化由服务端签发 `Mcp-Session-Id`，客户端后续请求需回传它，结束时可 DELETE `/api/mcp` 清理会话。

会话上限默认为 256，可由 `TOOLBOX_MAX_MCP_SESSIONS` 配置；空闲过期默认关闭（0），可用 `TOOLBOX_MCP_SESSION_IDLE_MS` 设置毫秒数，最大 300000。只有没有在途请求且没有活动 SSE 流的会话才会按空闲超时回收。

## 登记真实下游 MCP

控制台 MCP 网关页面支持手动登记下游，或使用导入助手预览并确认。CLI 目前支持导入 Codex 已有服务配置：

```sh
bun run cli -- import --host codex
```

控制台导入助手可通过官方 MCP Registry 搜索条目、校验安装计划，再预览和确认安装；远程安装执行仍受包管理器与 stdio 命令白名单约束。Registry 搜索接口为 `GET /api/v1/registry/search`，导入流程使用 `POST /api/v1/import-assistant/preview` 和 `POST /api/v1/import-assistant/:id/confirm`。不要把未审查的命令或凭证直接复制进配置。

## Pinned / Lazy 工具发现

Pinned 工具出现在标准 `tools/list` 中。将不常用工具设为 Lazy 后，Agent 可按此顺序发现、检查并调用：

1. `toolbox__discover_capabilities({ query })` 查找 Lazy 工具或待命 Skill。
2. `toolbox__inspect_schema({ toolName })` 读取工具参数 Schema。
3. `toolbox__call_tool({ toolName, arguments })` 通过统一安全入口调用。

即使宿主不会动态刷新工具列表，第三步仍可调用 Lazy 工具。工具暴露策略在控制台管理。

## 双层 Skill 目录包

Skill 包以 `SKILL.md` 提供指令，可带 `scripts/`、`references/`、`templates/` 等文件及关联工具。Agent 可通过 `toolbox__load_skill({ skillId })` 将指令和工具挂载到当前宿主上下文；`toolbox__read_skill_file({ skillId, filePath })` 按需读取资源；用完后 `toolbox__unload_skill({ skillId })` 卸载。网关校验路径并对读取结果做密钥脱敏。目录包的 SHA-256 指纹用于发现内容变化。

## Vault 与密钥拦截

Local Vault 使用 AES-256-GCM 加密保存密钥；下游配置用 `vault://KEY_NAME` 引用值，避免把凭证写入同步配置。工具调用进入下游前，网关会检测参数中的敏感凭据并阻断疑似泄露；返回文本依 `secretResponseMode` 脱敏或拒绝。默认响应模式是脱敏，可在中间件配置中设为 `reject`。审计与控制台展示应使用掩码后的值。

## Schema 锁、隔离和人工审批

网关为真实下游工具记录 Schema 指纹；变化时进入 Quarantine 并阻断调用，直至在控制台审查后放行或重新建立信任。指纹覆盖标题、注解、`outputSchema` 与 `execution` 等元数据。对于标记为高风险或具破坏性的工具，可在统一入口启用 HITL；调用会等待控制台人工批准，拒绝或超时则不执行。审批只针对该次调用。

## 知识库与 GitHub GitOps

可在控制台导入 Markdown 文档，并用 MCP 工具 `toolbox__remember` 写入跨宿主记忆、`toolbox__search_knowledge` 搜索。当前检索使用词法匹配和同义词规则，尚未接入向量引擎。GitHub 同步通过 Contents API 推送到专用分支；密钥使用 Vault 引用。同步配置和锁文件不会覆盖默认分支基线。

## 日常关闭演示数据

在控制台“数据来源”设置中关闭 demo 与 fixture。首次创建状态文件时可用以下默认值：

```sh
TOOLBOX_DEMO_DATA=off
TOOLBOX_FIXTURE=off
```

`TOOLBOX_DEMO_DATA` 未设置时默认隐藏演示数据；`TOOLBOX_FIXTURE` 未设置时默认显示测试夹具。环境变量只参与首次状态初始化；之后以控制台持久化的可见性设置为准。真实用户数据不会因关闭开关而删除。

## 常见问题

- **端口冲突**：设置 `PORT` 后重启服务，并让宿主使用同一端口；桌面壳遇到非 Agent-Toolbox 占用时会选用空闲回环端口。
- **`daemon.lock` 看似残留**：默认位置为 `~/.agent-toolbox/daemon.lock`，可用 `TOOLBOX_HOME` 指定状态目录。确认 PID 不再运行后再检查锁；网关启动器会校验进程并处理失效锁。
- **stdio 命令被拒绝**：下游进程启动受命令白名单保护。使用支持的包管理器及已固定版本的安装计划，避免尝试绕过允许列表。
- **出站 URL 被拦截**：SSRF 防护会拒绝不安全的本机、私有网络或重定向目标。确认 URL 是预期的可访问下游地址；不要关闭保护来规避错误。
- **Windows Bun 测试脚本异常**：在仓库根目录用 `bun test` 或 `bun.exe test`，避免运行 `node_modules/.bin/bun.cmd`。
- **宿主看不到新挂载工具**：确认对应 MCP 会话已初始化并重新列出工具；不能动态刷新 `tools/list` 的宿主可直接使用 `toolbox__call_tool`。

更多真实 stdio 和下游诊断示例见[stdio MCP 入口与真实下游联调](./stdio-mcp-entry.md)。
