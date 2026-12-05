# ADR-016：统一 MCP 入口在转发前拦截密钥参数，返回默认定打码并可配置为拒绝

- **状态**：`Accepted`
- **日期**：2026-12-05
- **关联**：[ADR-006](./006-gitops-and-vault.md)（Local Vault）、[ADR-007](./007-cross-agent-gateway.md)（跨 Agent 本地工具网关）、[ADR-008](./008-real-path-acceptance.md)（真实路径验收）、[ADR-004](./004-schema-integrity.md)（指纹锁，互补不替代）、[#33](https://github.com/lwpk110/Agent-Toolbox/issues/33)、[PR #82](https://github.com/lwpk110/Agent-Toolbox/pull/82)

## 背景与问题

统一 MCP 入口是多宿主共用的单一聚合点，并在此执行安全策略（ADR-007）。现有 `redact` 中间件会在结果交回宿主前，用正则和 Local Vault 明文匹配把密钥打码，审计预览也会脱敏。但这发生在下游 `tools/call` **已经执行之后**：宿主或模型若把 GitHub PAT、私钥、Vault 中已存明文当作参数传给不受信下游，这些明文仍会先送到下游进程，产生不可撤销的副作用。

只做输出打码不够。对本机网关更关键的是：密钥类参数在转发前就被拦住。这不是通用 PII 平台，也不替代 [#30](https://github.com/lwpk110/Agent-Toolbox/issues/30) 的用户可配置拦截器，或 [#14](https://github.com/lwpk110/Agent-Toolbox/issues/14) 的审计导出。

Docker MCP Gateway 默认 `--block-secrets`：执行前扫描参数、执行后扫描文本返回，命中则拒绝整次调用而不是只打码。IBM ContextForge 的 SecretsDetection 可配置 `redact` 或 `block_on_detection`。本项目保持 local-first、单守护进程（ADR-001），不引入云端 DLP 或企业策略引擎。

## 备选方案对比

| 方案 | 优点 | 缺点 | 结论 |
| :--- | :--- | :--- | :--- |
| A：保持现状，只在返回和审计上打码 | 无改动 | 密钥参数仍会到达下游并产生副作用 | 否决 |
| B：引入云端 DLP 或独立企业策略引擎 | 规则更全 | 偏离 local-first，密钥与策略离开本机，过重 | 否决 |
| **C（采用）**：在统一入口转发前扫描参数并拒绝；返回默认定打码，可配置为拒绝；关闭 `redact` 中间件时两项检查一起关闭 | 与现有打码规则和 Vault 明文对齐；无下游副作用；默认行为兼容 | 只覆盖已知形态与已存 Vault 明文，不宣称抓住编码或截断后的密钥 | **采纳** |

## 决策与工程后果

- 在统一 MCP 入口（HTTP/SSE 与 stdio 桥）的 `tools/call` 上，于转发下游 MCP 或启动 Skill 脚本之前扫描参数。扫描范围包括字符串、数组，以及对象的键与值（可嵌套），也覆盖经由元工具包装的调用。
- 命中规则与现有 `redact` 对齐：既有密钥形态正则，以及 Local Vault 中已存明文。命中时返回 JSON-RPC 错误 `-32007`（`Tool call blocked: arguments contain a secret`），不得调用下游，也不得启动 Skill 脚本。
- 对下游返回，默认仍打码（占位符 `[REDACTED_BY_TOOLBOX]`）。`redact` 中间件可把 `secretResponseMode` 设为 `reject`：命中时整次调用失败，错误为 `-32007`（`Tool result rejected: response contains a secret`），默认值 `redact` 保持与旧行为兼容。
- 关闭 `redact` 中间件时，参数拦截与返回打码/拒绝一并关闭。不要把完整密钥写进日志、测试输出或错误详情。
- 本项不是通用 PII 平台，也不实现 [#30](https://github.com/lwpk110/Agent-Toolbox/issues/30) 的任意调用前/后拦截器。指纹锁（ADR-004）继续负责工具定义投毒，不负责参数与返回中的密钥。
- 验收必须 `TOOLBOX_DEMO_DATA=off`，走真实下游夹具和真实 HTTP 或 stdio 客户端：参数中带密钥形态或 Vault 明文时下游收不到这次调用；返回中的密钥至少被打码，开启拒绝模式则整次调用失败且错误中不含明文。不得用内存假网关或演示数据顶替（ADR-008）。

本项记录已在 [PR #82](https://github.com/lwpk110/Agent-Toolbox/pull/82) 落地的决策，不引入新的产品范围。
