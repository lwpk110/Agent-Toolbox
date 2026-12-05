# 产品理念与路线图

Agent-Toolbox 的核心是本地优先的跨 Agent MCP 网关：让多个 Agent 宿主复用统一入口、真实下游连接和安全策略，同时按需暴露工具以控制上下文。路线图会区分已经交付的真实能力和仍需建设的方向。

## 设计原则与边界

- **本机优先**：单守护进程承载多宿主连接和下游连接池，默认绑定回环地址。
- **减少上下文负担**：Pinned / Lazy 混合暴露，配合发现、检查、调用三段式工作流及双层 Skill 包。
- **安全置于统一入口**：Schema 指纹、Quarantine、HITL、Vault 引用、调用前密钥检查和返回净化由网关集中执行。
- **真实路径可验证**：真实下游、真实宿主会话与演示夹具分开标记，避免沙箱体验冒充生产执行。
- **渐进实现**：先交付可靠的本地词法检索和 Linux 桌面壳，再按协议与平台价值逐步扩展。

本地工具网关定位见 [ADR-007](../adr/007-cross-agent-gateway.md)，真实链路验收见 [ADR-008](../adr/008-real-path-acceptance.md)，知识检索先行方案见 [ADR-009](../adr/009-lexical-search-first.md)，GitOps 专用分支与控制台会话等决策见 [ADR 索引](../adr/README.md)。

## 已达成里程碑

1. **Iter1 控制台与领域原型**：建立 Web 控制台、领域状态、产品文档和演练界面，为后续真实接入提供操作面。
2. **真实网关底座与安全闭环**：落地 stdio / HTTP 下游连接、MCP 会话生命周期、工具变更通知、服务韧性、Schema 隔离、人工审批、Vault 与密钥拦截。
3. **核心冲刺第一批（PR #80–#85）**：持续加强真实下游与宿主验收、安全入口、会话鉴权和同步约束。当前能力清单见[当前实现](../guides/current-implementation.md)。

## 近期重点

- 远程 MCP OAuth 授权与令牌刷新（[#6](https://github.com/lwpk110/Agent-Toolbox/issues/6)、[#74](https://github.com/lwpk110/Agent-Toolbox/issues/74)）。
- 按项目 Profiles 控制各宿主可见工具（[#9](https://github.com/lwpk110/Agent-Toolbox/issues/9)）。
- 调用频率、并发和返回大小限制；按 annotations 配置策略、自定义拦截器与审计导出（[#32](https://github.com/lwpk110/Agent-Toolbox/issues/32)、[#46](https://github.com/lwpk110/Agent-Toolbox/issues/46)、[#30](https://github.com/lwpk110/Agent-Toolbox/issues/30)、[#14](https://github.com/lwpk110/Agent-Toolbox/issues/14)）。
- 增加 Claude Desktop、Cursor、Windsurf 等宿主的一键配置（[#13](https://github.com/lwpk110/Agent-Toolbox/issues/13)）。

以上为候选缺口与社区追踪事项，具体优先级和排期可能调整。

## 中期演进

- 扩展 MCP 协议：Elicitation（[#20](https://github.com/lwpk110/Agent-Toolbox/issues/20)、[#75](https://github.com/lwpk110/Agent-Toolbox/issues/75)）、Sampling（[#21](https://github.com/lwpk110/Agent-Toolbox/issues/21)）、Tasks（[#24](https://github.com/lwpk110/Agent-Toolbox/issues/24)）、Roots / Logging / Subscription（[#67](https://github.com/lwpk110/Agent-Toolbox/issues/67)、[#68](https://github.com/lwpk110/Agent-Toolbox/issues/68)、[#70](https://github.com/lwpk110/Agent-Toolbox/issues/70)）、`outputSchema` 校验（[#55](https://github.com/lwpk110/Agent-Toolbox/issues/55)）和 JSON Schema 2020-12（[#52](https://github.com/lwpk110/Agent-Toolbox/issues/52)）。
- 评估官方 Skills / Apps / Events / Server Cards 扩展（[#42](https://github.com/lwpk110/Agent-Toolbox/issues/42)、[#44](https://github.com/lwpk110/Agent-Toolbox/issues/44)、[#63](https://github.com/lwpk110/Agent-Toolbox/issues/63)、[#51](https://github.com/lwpk110/Agent-Toolbox/issues/51)、[#37](https://github.com/lwpk110/Agent-Toolbox/issues/37)）及下游容器隔离（[#10](https://github.com/lwpk110/Agent-Toolbox/issues/10)）。
- 在当前词法检索基础上演进本地向量引擎，遵循 [ADR-009](../adr/009-lexical-search-first.md) 的分阶段决策。
- 延展 Tauri v2 桌面平台，Linux AppImage 是 Phase 1；Windows/macOS 构建与发布按 [ADR-013](../adr/013-multi-platform-desktop-tauri.md) 分阶段处理。

## 个人云端自托管

个人云端网关是本地核心之外的可选演进方向，可评估 VPS、Cloudflare、GitHub、GCP 等组件，用于个人多设备访问、配置同步或远程接入。云端场景需要单独明确身份认证、网络暴露、密钥边界、部署维护和数据备份方案；不应把当前默认回环网关当作已具备公网服务能力。方向与约束见 [ADR-017：个人云端部署](../adr/017-personal-cloud-deployment.md)。

## 跟踪方式

路线图记录方向，不承诺版本日期。已交付行为以[当前实现](../guides/current-implementation.md)和可运行代码为准；Issue 反映开放事项，ADR 记录影响架构边界的决策。
