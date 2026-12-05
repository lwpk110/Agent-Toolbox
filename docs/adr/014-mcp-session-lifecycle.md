# ADR-014：统一 MCP 入口由服务端签发会话，并执行容量上限与空闲过期

- **状态**：`Accepted`
- **日期**：2026-12-05
- **关联**：[ADR-007](./007-cross-agent-gateway.md)（跨 Agent 本地工具网关）、[ADR-008](./008-real-path-acceptance.md)（真实路径验收）、[ADR-012](./012-console-session-auth.md)（控制台会话鉴权）、[#11](https://github.com/lwpk110/Agent-Toolbox/issues/11)、[#76](https://github.com/lwpk110/Agent-Toolbox/issues/76)、[#77](https://github.com/lwpk110/Agent-Toolbox/issues/77)、[#78](https://github.com/lwpk110/Agent-Toolbox/issues/78)、[#79](https://github.com/lwpk110/Agent-Toolbox/issues/79)、[PR #80](https://github.com/lwpk110/Agent-Toolbox/pull/80)

## 背景与问题

统一 MCP 入口（Streamable HTTP `/api/mcp`、遗留 SSE `/api/mcp/sse` 与 `/api/mcp/messages`、以及三条 stdio 入口）需要可追踪的会话，才能在工具清单变化时把 `notifications/tools/list_changed` 推到已连接宿主，并在会话结束时关掉通知流。此前会话标识、容量与清理分散：客户端可自带标识、接近容量时静默驱逐最旧会话却不一定关掉对应 GET 流、缺少可配置的空闲过期。浏览器宿主还需要在三条 MCP 路由上按既有回环 Origin 允许名单做 CORS，并在鉴权之前回答预检。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :--- |
| A：保留客户端自报会话 ID，容量满时驱逐最旧会话 | 改动小 | 宿主可伪造会话；驱逐路径不关通知流，会留下悬挂 GET | 否决 |
| B：只做服务端签发，不做容量上限与空闲过期 | 实现简单 | 无法约束并发会话与闲置占用，#79 的验收缺口仍在 | 否决 |
| **C（采用）**：仅成功的 `initialize` 由服务端签发会话；容量满时拒绝新握手（503）；可配置空闲过期；DELETE 或过期时关闭通知流 | 生命周期单一；流与进行中调用参与保活；与 #77/#78 同一套清理 | 需为遗留 SSE 保留「先开流、后 initialize」的握手窗口 | **采纳** |

## 决策与工程后果

- 只有成功的 `initialize` 会创建会话。服务端用 UUID 签发 `Mcp-Session-Id`，不接受客户端自报的新 ID。未带有效会话 ID 的非 initialize 请求失败（缺 ID 为 400，未知、过期或权属不匹配为 404 `Session not found`），且不得因此新建会话或回写新 ID。
- 容量由 `TOOLBOX_MAX_MCP_SESSIONS` 配置，默认 256，最小 1。达到上限时拒绝新的 initialize（HTTP 503，`MCP session capacity reached`），不静默驱逐仍在连接的会话。正在握手的 initialize 与已签发会话一起计入容量。
- 空闲过期由 `TOOLBOX_MCP_SESSION_IDLE_MS` 配置，默认 300000（5 分钟）。设为 `0` 可关闭过期。打开的 GET 通知/进度流、保活 ping，以及进行中的请求（含 HITL 等待）都不算空闲；流关闭或请求结束后再按最近活动时间计算。过期或 `DELETE /api/mcp` 时从会话表移除该会话，中止 `lifetime`，并结束全部绑定的 GET 流。
- Streamable HTTP 与遗留 SSE 共用同一套会话校验。遗留 SSE 允许在 initialize 之前先打开 GET 并下发 `endpoint` 事件，该握手流同样计入容量，超时或断开时清理。三条 stdio 入口在 initialize 完成前打开该会话的 SSE 流。
- 工具清单相关的网关事件（Skill 挂载/卸载/更新、工具更新、宿主作用域变化、下游增删改或断连、隔离发现/解除、设置变更）向仍存活会话广播 `notifications/tools/list_changed`。
- `/api/mcp`、`/api/mcp/messages`、`/api/mcp/sse` 在 Bearer 鉴权之前按既有回环 Host/Origin 允许名单提供 CORS，并回答符合条件的 OPTIONS 预检。非这三条路由不加这套 CORS。
- 验收必须真实监听端口、`TOOLBOX_DEMO_DATA=off`，不得用内存假会话或默认演示数据顶替（ADR-008）。

本项不改变控制台 `/api/v1` 会话（ADR-012），也不引入远程非回环 MCP 访问。
