# Agent-Toolbox：跨 Agent 本地 MCP 网关

面向多 AI Agent 宿主的跨 Agent 统一本地 MCP 网关：一次接入、多宿主复用、省 Token、防投毒、防泄密，并支持双层 Skill 按需热挂载。网关连接真实 MCP 下游，提供本机控制台、CLI 与 stdio / Streamable HTTP 接入。

## 为什么使用 Agent-Toolbox

- **Local-First 单守护进程**：四个宿主共享一个本机网关和下游连接池，减少重复子进程及本地状态并发写入。
- **统一宿主入口**：内置 Antigravity、Claude Code、Codex CLI、OpenCode 配置适配器，也可使用通用 stdio 或 Streamable HTTP；Claude 适配器还支持 SSE。
- **按需发现**：Pinned 工具常驻暴露，Lazy 工具通过 `toolbox__discover_capabilities`、`toolbox__inspect_schema`、`toolbox__call_tool` 工作流发现和调用，控制工具列表上下文规模。
- **安全链路**：工具 Schema SHA-256 指纹校验与 Quarantine；高风险工具可 HITL 审批；Local Vault 使用 AES-256-GCM 保存密钥；统一入口调用前检查密钥泄露，返回可脱敏或拒绝；下游 URL 执行 SSRF 防护，stdio 命令受白名单约束。
- **真实路径优先**：按 [ADR-008](./docs/adr/008-real-path-acceptance.md) 区分真实下游和演示数据，演示数据默认不进入日常视图。
- **可选的个人云端延展**：本地网关是当前核心定位；VPS、Cloudflare、GitHub 或 GCP 等自托管方案属于后续可选演进，见 [ADR-017](./docs/adr/017-personal-cloud-deployment.md)。

## 架构总览

```mermaid
flowchart LR
  Hosts["AI Agent 宿主<br/>Antigravity / Claude Code / Codex CLI / OpenCode"]
  Adapter["接入适配<br/>stdio-proxy / Streamable HTTP / SSE"]
  Gateway["本机 Express 网关<br/>MCP 会话 / 路由 / 安全检查"]
  Pool["真实下游 MCP 连接池<br/>stdio / HTTP"]
  Console["Web 控制台<br/>同源会话鉴权"]
  State["本地状态与 Vault<br/>JSON 持久化 / AES-256-GCM"]
  Hosts --> Adapter --> Gateway --> Pool
  Console <--> Gateway
  Gateway <--> State
```

实现状态和模块职责见[系统架构](./docs/architecture/architecture.md)与[当前实现](./docs/guides/current-implementation.md)。

## 已落地能力

- 四宿主 CLI 安装、卸载；Codex 支持平台与 WSL 目标选项。统一 MCP 入口提供由服务端签发的会话 ID、容量和空闲超时管理、DELETE 清理、CORS 控制及工具列表变更通知。
- 真实下游 stdio / HTTP 连接管理、工具发现与调用转发；包括健康探测、指数退避恢复和熔断。Resources、Resource Templates、Prompts、Completion、Progress 与取消等已有转发实现，具体能力受下游支持情况约束。
- Registry 搜索与安装预览/确认、Codex MCP 配置导入、手动登记助手；Schema 锁覆盖工具标题、注解、输出 Schema 和执行元数据。
- 工具隔离、HITL 审批、Vault 凭证解析、调用前密钥拦截及返回脱敏/拒绝模式；GitHub Contents API 同步使用专用分支。
- 控制台一次性登录链接与同源会话 Cookie；本机 Tauri v2 Phase 1 桌面壳已提供 Linux AppImage 构建路径。
- 双层 Skill 包可按宿主挂载，按需读取文件；知识库文档与跨宿主记忆可用，但搜索目前为词法检索，不是向量语义检索。

控制台仍含隔离的演示/夹具数据与沙箱；真实链路状态以“当前实现”文档为准。关闭演示数据后再用于日常工作。

## 5 分钟快速上手

需要 Node.js 22.12+ 或 24 LTS、Bun。克隆仓库后，在根目录安装并启动：

```sh
bun install --frozen-lockfile
bun run dev
```

另开终端运行 `bun run cli -- console --open`，使用一次性登录链接进入控制台。随后可将网关安装到任一宿主：

```sh
bun run cli -- install --host antigravity
bun run cli -- install --host claude
bun run cli -- install --host codex
bun run cli -- install --host opencode
```

卸载时将 `install` 换为 `uninstall` 并保留 `--host`。一般 stdio 客户端可运行 `bun src/cli/serve-stdio.ts`，也支持 `agent-toolbox serve --stdio`。跨平台安装和 HTTP 配置见[快速上手与日常实践](./docs/guides/getting-started.md)及[stdio 入口说明](./docs/guides/stdio-mcp-entry.md)。

## 路线图

- **近期缺口**：远程 MCP OAuth 授权与刷新（[#6](https://github.com/lwpk110/Agent-Toolbox/issues/6)、[#74](https://github.com/lwpk110/Agent-Toolbox/issues/74)）；项目 Profiles（[#9](https://github.com/lwpk110/Agent-Toolbox/issues/9)）；调用频率、并发和返回大小限制，以及按 annotations 策略、自定义拦截器、审计导出（[#32](https://github.com/lwpk110/Agent-Toolbox/issues/32)、[#46](https://github.com/lwpk110/Agent-Toolbox/issues/46)、[#30](https://github.com/lwpk110/Agent-Toolbox/issues/30)、[#14](https://github.com/lwpk110/Agent-Toolbox/issues/14)）；Claude Desktop、Cursor、Windsurf 等宿主一键接入（[#13](https://github.com/lwpk110/Agent-Toolbox/issues/13)）。
- **中期演进**：Elicitation（[#20](https://github.com/lwpk110/Agent-Toolbox/issues/20)、[#75](https://github.com/lwpk110/Agent-Toolbox/issues/75)）、Sampling（[#21](https://github.com/lwpk110/Agent-Toolbox/issues/21)）、Tasks（[#24](https://github.com/lwpk110/Agent-Toolbox/issues/24)）、Roots / Logging / Subscription 转发（[#67](https://github.com/lwpk110/Agent-Toolbox/issues/67)、[#68](https://github.com/lwpk110/Agent-Toolbox/issues/68)、[#70](https://github.com/lwpk110/Agent-Toolbox/issues/70)）、`outputSchema` 校验（[#55](https://github.com/lwpk110/Agent-Toolbox/issues/55)）、JSON Schema 2020-12（[#52](https://github.com/lwpk110/Agent-Toolbox/issues/52)）、官方 Skills / Apps / Events / Server Cards 扩展（[#42](https://github.com/lwpk110/Agent-Toolbox/issues/42)、[#44](https://github.com/lwpk110/Agent-Toolbox/issues/44)、[#63](https://github.com/lwpk110/Agent-Toolbox/issues/63)、[#51](https://github.com/lwpk110/Agent-Toolbox/issues/51)、[#37](https://github.com/lwpk110/Agent-Toolbox/issues/37)）、下游容器隔离（[#10](https://github.com/lwpk110/Agent-Toolbox/issues/10)）。本地向量引擎与 Rust/Tauri 多端桌面按 [ADR-009](./docs/adr/009-lexical-search-first.md) 和 [ADR-013](./docs/adr/013-multi-platform-desktop-tauri.md) 分阶段推进。
- **个人云端自托管**：以 VPS、Cloudflare、GitHub、GCP 等为潜在部署组件，路线和边界见 [个人云端 ADR](./docs/adr/017-personal-cloud-deployment.md) 与[产品路线图](./docs/product/roadmap.md)。

## 构建、检查与桌面

```sh
bun run lint
bun run build
bun test
bun run start
```

Linux x86_64 Phase 1 使用 Tauri v2 和 AppImage：需 Rust 1.92+、Bun、Tauri CLI、WebKitGTK/AppIndicator 等系统依赖，运行 `bun run desktop:build:linux`。Windows/macOS 有对应构建说明，但发布、签名和公证尚不属于 Phase 1。详见下方桌面章节及[实施计划](./docs/product/implementation_plan.md)。

## 文档导航

- [快速上手与日常实践](./docs/guides/getting-started.md) · [当前实现](./docs/guides/current-implementation.md) · [stdio MCP 入口](./docs/guides/stdio-mcp-entry.md)
- [产品路线图](./docs/product/roadmap.md) · [工程文档索引](./docs/README.md) · [ADR 决策索引](./docs/adr/README.md)
- [系统架构](./docs/architecture/architecture.md) · [领域模型](./docs/architecture/domain-model.md) · [产品需求](./docs/product/prd.md)

## 桌面端（Phase 1）

桌面端以 Tauri v2 承载现有网关生产 Sidecar，共用 HTTP 网关和数据目录。Linux x86_64 Phase 1 需要 Rust 1.92+、Bun、Tauri CLI、WebKitGTK/AppIndicator 等依赖；Debian/Ubuntu 可安装 `build-essential curl wget file libssl-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libfuse2t64`（或 `libfuse2`），然后运行：

```sh
cargo install tauri-cli --version '^2'
bun install --frozen-lockfile
bun run desktop:build:linux
```

构建目标为 `src-tauri/target/release/bundle/appimage/Agent-Toolbox_0.1.0_amd64.AppImage`。Windows 需 Windows 10/11、Rust MSVC、Visual Studio C++ Build Tools（含 Windows SDK）、WebView2 Runtime、Bun 和 Tauri CLI；准备 `src-tauri/binaries/agent-toolbox-gateway-x86_64-pc-windows-msvc.exe` 后运行 `bun run build` 与 `cargo tauri build --bundles msi`。macOS 需 Xcode Command Line Tools、Rust、Bun 和 Tauri CLI；准备目标架构 Sidecar 后运行 `bun run build` 与 `cargo tauri build --bundles dmg`。签名与公证不属于 Phase 1。
