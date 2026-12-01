# Agent-Toolbox

Agent-Toolbox 是面向 Antigravity、Claude Code、Codex CLI 和 OpenCode 的 MCP 网关控制台。当前仓库提供可在本地运行的 Web 控制台和内存网关，可体验服务与工具管理、Skill 目录包、知识检索、Vault、同步演示和 JSON-RPC 沙箱。

## 本地启动

在仓库根目录运行，使用 Node.js 22.12+（或 24 LTS）和 Bun。Bun 根据仓库中的 `bun.lock` 安装依赖。

```sh
bun install --frozen-lockfile
bun run dev
```

| 入口 | 地址 |
| --- | --- |
| Web 控制台 | 运行 `agent-toolbox console` 获取一次性登录链接（`--open` 自动打开浏览器）；同源会话自动鉴权 |
| 交互原型 | [http://localhost:3000/prototype/](http://localhost:3000/prototype/) |
| 健康检查 | [http://localhost:3000/health](http://localhost:3000/health) |

依赖已安装时，也可用 `npm run dev` 启动。默认启动无需 API 密钥。可用进程环境变量 `PORT` 更改端口，Vault 的可选变量见 [.env.example](./.env.example)。

## 项目结构

| 路径 | 内容 |
| --- | --- |
| [server.ts](./server.ts) | Express 入口，提供控制台 API、SSE、MCP 演示端点、文档和原型预览。开发时挂载 Vite 中间件。 |
| [src/main.tsx](./src/main.tsx)、[src/App.tsx](./src/App.tsx) | React 入口、全局导航、状态加载与事件订阅。 |
| [src/components/](./src/components/) | 六个控制台页面、共享组件、Markdown 和 Mermaid 渲染。 |
| [src/lib/api.ts](./src/lib/api.ts)、[src/types/](./src/types/) | 前端 API 客户端和前后端共用的 TypeScript 类型。 |
| [src/server/gatewayStore.ts](./src/server/gatewayStore.ts) | 网关内存状态、演示数据和业务逻辑。 |
| [docs/](./docs/) | 当前实现、产品需求、架构、协议、安全设计和实施计划。 |
| [prototype/](./prototype/) | 静态交互原型、线框、主题预览和设计交接。原预览地址 `/protype/` 仍可访问。 |
| [skills/](./skills/) | 可从工作区导入的 Skill 目录包，每个包以 `SKILL.md` 为入口。 |

## 构建与检查

```sh
bun run lint
bun run build
bun run start
```

`lint` 运行 TypeScript 类型检查，`build` 构建 `dist/` 并再次检查类型。停止开发服务后，可通过 `start` 在同一端口验证 Express 提供的生产构建。这些脚本也支持 `npm run`。运行目录需要保留 `docs/`、`skills/` 和 `prototype/`，分别供文档浏览、Skill 导入和原型预览使用。

## 桌面（Phase 1）

桌面版使用 Tauri v2 托管现有 TS 网关生产 Sidecar。它与浏览器共享同一 HTTP 网关和数据目录；浏览器控制台仍可通过 `agent-toolbox console` 获取登录链接。关窗会隐藏到系统托盘，托盘菜单可重新显示窗口或显式退出并停止本壳启动的网关。若已有同一 `TOOLBOX_HOME` 的健康网关，桌面壳会连接该网关，退出桌面壳不会停止它。开机自启在 Phase 1 默认关闭。

Linux x86_64 需要 rustc 1.92 或更高版本、Bun、Tauri CLI，以及 WebKitGTK/AppIndicator 构建依赖。Debian 自带的 rustc 1.85 不够，请用 rustup 安装更新的工具链。Debian/Ubuntu 可安装 `build-essential curl wget file libssl-dev libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libfuse2t64`（或 `libfuse2`）。安装 Tauri CLI 后从仓库根目录运行：

```sh
cargo install tauri-cli --version '^2'
bun install --frozen-lockfile
bun run desktop:build:linux
```

命令构建生产 `dist/`、编译随包提供的 Bun 网关运行时，再生成可直接启动的 `src-tauri/target/release/bundle/appimage/Agent-Toolbox_0.1.0_amd64.AppImage`。若默认的 linuxdeploy/patchelf 无法处理该 Sidecar，脚本会改为先部署 GTK 依赖、再把原始 Sidecar 打进 AppImage。运行该文件即可打开桌面壳；关闭窗口会留在托盘，选择“退出并停止网关”会执行显式退出。端口默认为 3000，可用 `PORT` 配置，桌面启动遇到非 Agent-Toolbox 占用时会改用空闲回环端口。`TOOLBOX_BIND_ADDRESS`、`TOOLBOX_HOME`、`TOOLBOX_DATA_FILE` 等变量继续使用网关现有语义。

首个 GitHub dev pre-release 建议使用标签 `v0.1.0-dev.1`，并设置 `prerelease=true`；资产至少包含 `Agent-Toolbox_0.1.0_amd64.AppImage`。本工作项只构建和验证 Linux 产物，不执行发布。

Windows 构建需 Windows 10/11、Rust MSVC 工具链、Visual Studio C++ Build Tools（含 Windows SDK）、WebView2 Runtime、Bun 与 Tauri CLI。在 Windows 本机准备 `src-tauri/binaries/agent-toolbox-gateway-x86_64-pc-windows-msvc.exe` 后运行 `bun run build` 和 `cargo tauri build --bundles msi`，预期得到 `src-tauri/target/release/bundle/msi/Agent-Toolbox_0.1.0_x64_en-US.msi`（或 `bundle/nsis/*.exe`）。

macOS 构建需 Xcode Command Line Tools、Rust、Bun 與 Tauri CLI；按目标架构准备 `src-tauri/binaries/agent-toolbox-gateway-aarch64-apple-darwin`（Apple Silicon）或 `agent-toolbox-gateway-x86_64-apple-darwin`（Intel），然后运行 `bun run build` 和 `cargo tauri build --bundles dmg`。预期得到 `src-tauri/target/release/bundle/dmg/Agent-Toolbox_0.1.0_aarch64.dmg` 或 `Agent-Toolbox_0.1.0_x64.dmg`，并包含对应 `.app`。签名与公证不属于 Phase 1。

## 文档

- 查看六个模块的实现范围、API 入口和运行数据生命周期。[当前实现](./docs/guides/current-implementation.md)
- 查阅模块职责、领域对象和业务规则。[功能模块与领域模型](./docs/architecture/domain-model.md) · [领域术语表](./GLOSSARY.md)
- 按需求、架构、协议和实施计划查阅工程文档。[工程文档中心](./docs/README.md)
- 查看交互原型、线框与样式交接材料。[原型目录](./prototype/README.md)
