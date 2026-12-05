# ADR-015：下游健康检查、指数退避自动重启与熔断

- **状态**：`Accepted`
- **日期**：2026-12-05
- **关联**：[ADR-001](./001-single-daemon.md)（单一守护进程）、[ADR-007](./007-cross-agent-gateway.md)（跨 Agent 本地工具网关）、[ADR-008](./008-real-path-acceptance.md)（真实路径验收）、[#12](https://github.com/lwpk110/Agent-Toolbox/issues/12)、[PR #81](https://github.com/lwpk110/Agent-Toolbox/pull/81)

## 背景与问题

下游 stdio 进程崩溃、挂起或握手失败，以及远程 HTTP/SSE 传输失败时，过去会留下损坏会话，宿主调用持续得到 `-32006`，直到整网关重启。这把单个下游故障放大成入口不可用，也没有自动恢复与熔断，容易在故障下游上重试风暴。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :--- |
| A：保持现状，损坏会话等到整网关重启 | 无改动 | 单一下游故障会卡住该工具，直到人工重启 | 否决 |
| B：每次失败立即重启，不做熔断 | 恢复快 | 持续故障会反复拉起子进程，形成重启风暴 | 否决 |
| **C（采用）**：会话失败后拆除进程树，按指数退避重启；连续失败达到阈值则熔断，冷却后定时做一次半开探测 | 可自动恢复，失败时快速失败并带上下一次重试时间 | 多几个可配置窗口，需把健康快照与审计事件约定清楚 | **采纳** |

## 决策与工程后果

- 触发拆除并计入失败的情况：子进程退出、拉起失败、握手失败、请求超时、周期性健康探测失败。拆除时先清进程树；Windows 使用 `taskkill /PID <pid> /T /F`，且不得对已经退出的 PID 再下手；POSIX 杀进程行为保持原样。
- 重启延迟为 `base * 2^(n-1)` 毫秒，有上限；抖动只增加延迟、不减少。默认：`TOOLBOX_DOWNSTREAM_BACKOFF_BASE_MS=1000`，`TOOLBOX_DOWNSTREAM_BACKOFF_MAX_MS=30000`，`TOOLBOX_DOWNSTREAM_BACKOFF_JITTER=0.2`。只有 `initialize` 与 MCP `ping` 都成功，才算恢复。
- 等待重启期间，对该下游的调用快速失败，返回 `-32006`（含「restarting … next retry at …」），不得挂起。
- 连续失败达到 `TOOLBOX_DOWNSTREAM_CIRCUIT_THRESHOLD`（默认 5）后熔断打开。`tools/call` 与发现快速失败，错误码 `-32006`，`error.data` 包含 `serverId`、`circuit`、`consecutiveFailures`、`retryAt`、`lastError`。冷却 `TOOLBOX_DOWNSTREAM_CIRCUIT_COOLDOWN_MS`（默认 30000）之后，由定时器发起恰好一次半开探测（拉起、initialize、ping），不依赖下一次宿主流量。
- 存活的 stdio 会话按 `TOOLBOX_DOWNSTREAM_HEALTH_INTERVAL_MS`（默认 30000，`0` 关闭）做有超时的 MCP `ping`（`TOOLBOX_DOWNSTREAM_HEALTH_TIMEOUT_MS`，默认 5000）。调用前做廉价存活检查；`GatewayStore.checkDownstreamHealth(id)` 提供按需检查。
- HTTP 下游使用同一套熔断器。传输失败计入失败；下游返回的 JSON-RPC 业务错误与宿主取消不计入。传输失败后丢弃 MCP 会话，下次尝试重新 initialize。
- 审计事件以 `downstream/<event>` 写出，宿主记为 `gateway`，事件为 `failure`、`restart_attempt`、`recovered`、`circuit_open`、`circuit_half_open`、`circuit_closed`。快照上的 `server.health` 只存在于运行时，不得写入持久化状态。
- 熔断打开或正在重启的下游只返回 JSON-RPC 错误，不得回落到演示数据（ADR-008）。验收使用真实子进程或真实 HTTP 夹具，`TOOLBOX_DEMO_DATA=off`。

本项不改会话签发（见 [ADR-014](./014-mcp-session-lifecycle.md)），也不改指纹锁或密钥拦截。
