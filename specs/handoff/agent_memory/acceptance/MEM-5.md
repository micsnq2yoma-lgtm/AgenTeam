# MEM-5 验收

基于 7ba018edc 的独立 Windows 工作树。测试使用临时目录、合成 Record 与 Plaud 映射、离线回调和本地索引。

## 红灯与回归

先提交到工作树的测试引用尚不存在的 Policy、Day、curate、edit_derived、undo_curator 和归档判断，cargo test 首次业务编译报 14 个错误。测试可执行后首次走普通 Record 审批返回 KbNotFound，因普通记录默认已准入，改为模拟确需审批的 Plaud 来源，保留权限门禁。

- local_round_undo_preserves_locked_and_forgotten 同轮覆盖可撤项、人工锁、失效多证和遗忘。重新打开存储后回执相同。
- simultaneous_budget_and_single_undo_are_durable 在模型在途期间另开存储复验日限，结算后释放差额，单条与整轮撤销均不回退账本。
- competing_stores_only_admit_one_unknown_request 让三个线程同时竞争同一天的额度，只有一路发送。reservation_settlement_and_unknown 校验结算与未知用量。
- revised_sources_invalidate_evidence_and_sensitive_never_leaves 在请求期间更新原件，拒绝过期结果且敏感文本不入请求。沿用 aliases_and_evidence_only_narrow_access 校验交集与取严。
- archive_requires_summary_and_grace 和 real_material_archive_restore_and_reclaim 验证无摘要顺延、归档恢复、明确保留、读租约、永久 Episode、七天边界及其后回收。
- undo_purges_published_vectors_across_reopen 将合成向量写入真实索引，撤销后重开验证条目数归零，全文投影不可再读。

## 复验

- 使用短 CARGO_TARGET_DIR，cargo test --manifest-path src-tauri/Cargo.toml --lib --locked --offline --no-run。Windows 依仓库 test.yml 以 mt.exe 嵌入 Tauri Common Controls v6 清单，运行 knowledge:: 和 management_api::knowledge::。原生 PDFium/OCR 资源验收保留原忽略标记。
- npm run typecheck、变更 TS 的 ESLint --max-warnings=0、Vitest 定向运行 src/shared/knowledge、src/renderer/features/knowledge 与 src/cli/memory.unit.test.ts。
- 未访问真实模型、用户记忆或 API Key。网络用量以合成响应验证，真实供应商计数与出口连通性不在离线验收范围。
