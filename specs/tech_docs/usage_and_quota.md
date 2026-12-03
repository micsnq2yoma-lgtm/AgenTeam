# 用量账本

> 订阅额度（Claude / Codex 窗口读数、额度条、提醒）见 [subscription_quota.md](./subscription_quota.md)，本文不重复。

## Owner 与数据流

Rust `src-tauri/src/usage_ledger.rs` 是每回合 token 用量的唯一持久化 owner。Sidecar / Runtime 适配层在**真实成功终态**上报，Rust 追加一行并发出 `usage:ledger-changed`；Renderer 只读。

```text
builtin turn-lifecycle / external-session 成功终态
  → usage-reporter（fire-and-forget，不在请求路径上）
  → POST /api/usage/turn（既有 Management API，Session activity credential 鉴权）
  → UsageLedger::record_turn → ~/.agenteam/usage/ledger-YYYY-MM.jsonl
  → Renderer：cmd_usage_ledger_rows(fromMs, toMs) + usage:ledger-changed
```

不新增通信模式：复用现有 Sidecar → Rust 管理接口和 Tauri 命令 / 事件。

## 不变量

- **只记成功回合**：成功与否以适配器的真实终态为准（builtin 看 SDK result 的 complete 且未 abort、无错误；external 看 turn terminal 成功且产品落盘成功）。`idle`、停止、报错、空结果都不产生行。
- **0 与缺失不混淆**：Runtime 明确上报的 0 存为 `0`；没上报的字段为空（`None`），绝不推断补 0。
- **身份不在载荷里**：Rust 用 Session activity credential 解析 Product Session，载荷不能指定 sessionId；载荷 `deny_unknown_fields`，只含 id 和数字，凭据无法夹带。
- **幂等**：每行键为 `(sessionId, turnId, model)`，重试不重复写；键在重启后从磁盘重建。
- **按 UTC 月分文件**，坏的尾行（崩溃中断）读取时跳过；单次查询最多 100,000 行。
- **价格不入账本**：成本在读取时用当前目录价格 / 用户价格推导，价格缺失时显示"无成本"而不是 $0。目录价格来自 models.dev（`lookupModelPricing`，见 [third_party_providers.md](./third_party_providers.md#模型目录models-dev--litellm)），跨供应商回落匹配不带价格。

## 现状与未做

已实现：账本写入、查询命令、变更事件、对应 Rust 与 Node 单元测试。

**未实现**（需后续阶段）：设置 → 用量页面（按天 / 模型 / Provider 汇总）、按价格计算成本与用户自定义价格、订阅类"按 API 价格折算"标注、从历史 transcript 回填。额度窗口与额度条不在本模块范围，见订阅额度文档。

## 测试

- Rust：`cargo test --lib usage_ledger`、`usage_`（载荷不可指定身份、无凭据请求被拒）。
- Node：`src/server/usage/usage-reporter.unit.test.ts`（只记成功、显式 0、逐模型拆分、载荷只含 id 与数字）。
