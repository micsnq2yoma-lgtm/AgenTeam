# Integrated DSH 下线记录

> **已下线（2026-12-01，用户决定）。** DSH 的接入代码、生成契约、构建准备与资源已从仓库删除。本文只记录下线后仍然存在的“识别与回落”逻辑，供修改 Runtime identity、迁移或会话列表时查阅；不要据此恢复 DSH。

## 1. 产品行为

- 发行版策略 `src/shared/integrated-runtimes/distribution-policy.json` 只允许 `claude-agent-sdk`。TS `parseAgentRuntimeDistributionPolicy` 与 Rust `RuntimeDistributionPolicy` 都把 `dsh` 视为未知 Integrated Runtime，任何仍列出它的策略都失败关闭。
- 构建脚本、`tauri.conf.json`、CI 与 `build_dev*` 不再接受 DSH 来源参数，也不再准备或签名 DSH 资产。
- 运行时探测不再输出 `dsh` 行；Renderer 的 Runtime 选择器与图标中没有 DSH。

## 2. 期望状态（desired state）回落

期望配置里残留的 DSH 只表示“用户曾经想用 DSH”，新会话一律回落到内置 SDK：

| 位置 | 处理 |
|---|---|
| 启动迁移 `src/server/migrations/retire-dsh-runtime.ts` | 把全局默认、Agent 与 IM 渠道覆盖改写为内置 SDK |
| TS `parseAgentRuntimePreference` / `preferenceFromLegacyAgentFacts` / `normalizeRuntime` | 迁移前残留的 `integrated/dsh` 或 legacy `runtime: "dsh"` 解析为 `claude-agent-sdk` |
| Rust `runtime_identity_from_preference` / `runtime_identity_from_legacy_agent`、IM `runtime_from_preference` | 与 TS 同一张决策表，回落到 `builtin` |
| Rust TaskStore `retire_dsh_runtime_override` | 载入时清除 Task 的 DSH 覆盖；`validate_task_execution_routing` 拒绝新的 `runtime: "dsh"` |

## 3. 冻结的 Session 身份

Session 的 `runtimeBinding` 与 legacy `runtime` 投影是执行事实，**永不改写**：

- TS `resolvePersistedRuntimeBinding` 对 `integrated/dsh` 绑定或 legacy `runtime: "dsh"` 返回 `incompatible`，兼容码 `retired-runtime`；`normalizeSessionRuntimeIdentity` 保留原始绑定并附带兼容状态。
- Rust `runtime_identity` 对同样的输入返回带下线说明的 incompatible identity，SidecarManager 以 `RUNTIME_BINDING_INCOMPATIBLE` 拒绝启动；历史记录保留可读。
- `agenteam session list` 把旧 DSH 会话报告为 `runtime: "dsh"`、`runtimeSource: "integrated"`，不冒充 CLI 或内置 SDK 会话。
- 删除旧 DSH 会话只删除产品记录（`session-engine/session-delete.ts`）；DSH 原生存储留在磁盘，由用户自行清理。

打开这类会话时，Rust ensure 返回 `RUNTIME_BINDING_INCOMPATIBLE`，Chat Tab 模块据此改为渲染 `features/chat/ReadOnlySessionHistory`：不挂载 TabProvider、不请求 Session Sidecar，经 Global Sidecar 的 `GET /sessions/:id`（与 Markdown 导出相同的只读路径）展示正文，并提供“新建对话”和“导出为 Markdown”。该视图适用于任何冻结 Runtime 无法执行的会话，不只 DSH。
