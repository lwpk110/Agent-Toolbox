# ADR-013：多端桌面客户端与 Web 共享架构（Rust / Tauri v2）

- **状态**：`Accepted`
- **日期**：2026-12-01
- **关联**：[ADR-001](./001-single-daemon.md)（单一守护进程）、[ADR-006](./006-gitops-and-vault.md)（Local Vault）、[ADR-007](./007-cross-agent-gateway.md)（跨 Agent 本地工具网关）

## 背景与问题

当前 Agent-Toolbox 以 Node/TS 服务端 + React 19 Web 控制台运行。为支持 Windows / macOS / Linux 多端桌面客户端（系统托盘常驻、开机自启、单实例锁、原生钥匙串保护），同时必须保留以下能力：

1. **Web 页面继续可用**：浏览器访问与桌面客户端共享同一个本地或局域网网关。
2. **用户态环境变量继承**：下游 `stdio` MCP（`npx` / `uvx` / `python`）依赖用户态 `PATH` 与工具链环境，不宜强绑定提权 OS 系统服务。
3. **跨平台无头部署兼容**：无桌面环境的 Linux 服务器或 CLI 场景仍需独立运行网关守护进程。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :--- |
| **方案 A**：纯 Go 路线（Go Daemon + Wails 桌面壳） | Go 写网关代理与交叉编译快 | Wails 在系统托盘、自动更新与 OS 集成上较弱，未来扩展移动端受限 | 否决 |
| **方案 B**：Go 网关 + Tauri 壳混合 | 各自发挥网络与桌面优势 | 需长期维护 Go + Rust 两套原生工具链，构建与调试链路复杂 | 否决 |
| **方案 C（采用）**：Rust 全栈原生路线（Tauri v2 桌面壳 + Axum/`rmcp` 网关，渐进迁移） | Tauri v2 桌面生态成熟、包体小；初期可用 TS Sidecar 快速交付桌面版，再按模块下沉到 Rust | 全量重写 TS 核心周期较长，需分阶段推进 | **采纳** |

## 决策与工程后果

### 1. 桌面壳与 Web 页面共用 HTTP/MCP 网关接口
- 前端 React + Vite UI 继续通过 HTTP REST / SSE / `/mcp` 与网关通信，**禁止**将核心业务逻辑锁死在 Tauri `invoke` IPC 中。
- 桌面增强能力（托盘状态、打开本地目录、系统通知）抽离为可选的 `DesktopBridge` 适配层，在浏览器环境下自动降级。

### 2. Tauri 托管网关 + 托盘常驻 + 独立无头 Daemon
- 桌面端由 Tauri 主进程在用户态启动并托管本地网关端口，点击关闭窗口默认最小化到系统托盘（保留网关与 `stdio` 连接池运行，显式退出时清理全部子进程树）。
- 网关核心抽离为独立 Rust crate（`gateway-core`），同时编译产出无 GUI 依赖的 `agent-toolbox-daemon` 二进制，供纯 CLI / 服务器环境使用。

### 3. Vault 混合密钥存储
- **Master Key**：桌面端通过 OS 原生钥匙串（`keyring` crate：Windows Credential Manager / macOS Keychain / Linux Secret Service）托管主解密密钥；无头模式回退到环境变量或受权限保护的密钥文件。
- **Vault 密文库**：继续以加密文件形式保存在平台标准应用数据目录中，确保 `vault://` 引用模型与 GitHub 同步能力在各端一致。

### 4. 分阶段演进节奏
- **Phase 1（桌面化先行）**：引入 Tauri v2 壳（托盘/自启/单实例锁），将现有 TS 网关打包为 Sidecar；前端 `api.ts` 适配桌面端口与鉴权注入，补齐退出时的下游子进程树销毁逻辑。
- **Phase 2（存储与密钥原生化）**：接入 OS 钥匙串 Master Key，统一平台标准数据目录与无头回退机制。
- **Phase 3（内核 Rust 化）**：按「`OutboundUrlGuard` / `StdioCommandPolicy` / 进程树隔离 → `downstreamPool` + Axum/`rmcp` 网关 → `GatewayStore` 状态机」顺序下沉至 Rust，最终移除 TS Sidecar。
