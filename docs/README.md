# Agent-Toolbox 工程文档中心

本索引为新用户、评估者和贡献者提供分层阅读入口；文档说明设计与实现状态，实际能力以当前代码和[当前实现](./guides/current-implementation.md)为准。

## 按阅读目标开始

- **新用户**：先读[快速上手与日常实践](./guides/getting-started.md)，再看 [stdio MCP 入口与真实下游联调](./guides/stdio-mcp-entry.md)。
- **评估者**：查看[系统架构](./architecture/architecture.md)、[当前实现](./guides/current-implementation.md)和[产品路线图](./product/roadmap.md)。
- **贡献者**：从[产品需求](./product/prd.md)、[实施计划](./product/implementation_plan.md)、[功能模块与领域模型](./architecture/domain-model.md)及协议安全参考开始。
- **设计决策**：通过 [ADR 决策索引](./adr/README.md)查阅已接受的架构决策。

## 文档索引

| 目录 | 内容 | 入口 |
| --- | --- | --- |
| `guides/` | 使用、联调与实现状态 | [快速上手](./guides/getting-started.md)、[stdio 入口](./guides/stdio-mcp-entry.md)、[当前实现](./guides/current-implementation.md) |
| `product/` | 需求、可行性、路线图与实施计划 | [产品路线图](./product/roadmap.md)、[产品需求](./product/prd.md)、[实施计划](./product/implementation_plan.md) |
| `architecture/` | 系统架构和模块领域模型 | [系统架构](./architecture/architecture.md)、[领域模型](./architecture/domain-model.md) |
| `adr/` | 架构决策背景、选择及后果 | [ADR 索引](./adr/README.md) |
| `reference/` | MCP/API 契约、安全与 GitOps 设计 | [API 与 MCP 协议](./reference/api-mcp-spec.md)、[安全与 GitOps](./reference/security-gitops.md) |

## 文档约定

每篇 Markdown 以一个一级标题开始，标题后第一段提供简短概览。控制台会自动发现 `docs/` 下的 Markdown 文档；本索引维护主要人工阅读入口。知识库可递归导入工作区 Markdown 并保留相对路径。

## 术语

| 术语 | 含义 |
| --- | --- |
| MCP 统一入口 | 由本机网关集中承载宿主会话、工具发现和下游调用。 |
| Pinned / Lazy | Pinned 工具常驻出现在工具列表；Lazy 工具通过元工具按需发现和调用。 |
| Quarantine | 工具 Schema 指纹变化后隔离调用，等待审查处理。 |
| HITL | Human-in-the-Loop；高风险操作执行前等待人工批准。 |
| 双层 Skill | 由 `SKILL.md` 指令与关联工具组成的目录包，可按需读取资源文件。 |
| Local Vault | 使用 `vault://KEY_NAME` 引用，并在本地加密保存凭证。 |
