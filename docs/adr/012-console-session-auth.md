# ADR-012：控制台与 /api/v1 管理接口复用本机共享令牌，并用一次性码换同源会话

- **状态**：`Accepted`
- **日期**：2026-11-30
- **关联**：[ADR-007](./007-cross-agent-gateway.md)（本地跨 Agent 网关）、[ADR-008](./008-real-path-acceptance.md)（真实路径验收）、[#53](https://github.com/lwpk110/Agent-Toolbox/issues/53)、iter2-06（#17，MCP 入口鉴权）

## 背景与问题

MCP 统一入口已要求本机共享令牌并校验 Host / Origin（iter2-06）。但控制台和 `/api/v1/*` 管理接口能安装下游、改策略、批准 HITL、读状态与事件，过去没有鉴权：同机任意进程或任意网页（经浏览器）都能调用，安全边界比 MCP 入口还低，与 ADR-007「网关负责安全」的定位冲突。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :--- |
| A：保持不鉴权，仅靠回环绑定 | 无改动 | 同机进程、DNS 重绑定 / 跨源网页都可改配置 | 否决 |
| B：单独的控制台账号密码或多用户 OAuth | 可多人 | 本地单用户场景过重，新增密钥面 | 否决（不做多用户 IdP） |
| C：首页直接下发 Cookie | 体验最好 | 任何能打开首页的来源都能拿会话，等于没鉴权 | 否决 |
| **D（采用）**：复用 MCP 的 `mcpToken()`；CLI `agent-toolbox console` 用令牌换 60 秒单次有效的一次性码，浏览器打开 `/console/login?code=…` 后获得 HttpOnly、SameSite=Strict、名字带端口的 Cookie | 一个本机密钥覆盖两个入口；令牌不进 URL / Cookie / 日志；浏览器免贴令牌 | 首次打开控制台需走 CLI | **采纳** |

## 决策与工程后果

- `/api/v1` 下所有路由、所有方法都要凭据（Bearer 令牌或控制台会话），检查在 `express.json()` 与任何副作用之前；缺失 / 错误回 401 `CONSOLE_AUTH_REQUIRED`，来源不对回 403 `CONSOLE_ORIGIN_FORBIDDEN`。`/health`、文档、SPA 首页不加。
- Host / Origin 规则与 MCP 入口一致；Cookie 只认同源（`Origin` 等于本网关地址，或无 `Origin` 但 `Sec-Fetch-Site: same-origin`），同机其它端口一律 403。
- `--allow-unauthenticated` 与 MCP 入口语义一致：跳过令牌，仍校验 Host / Origin。
- 不做：多用户 IdP / OAuth 控制面、CORS、非回环绑定下的远程控制台。今后若要远程访问，需新 ADR 修订本条。
- 测试必须真实监听端口验收（ADR-008），现有测试补 Bearer，不得靠开 `--allow-unauthenticated` 通过。
