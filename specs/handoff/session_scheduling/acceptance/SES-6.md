# SES-6 验收

1. 修前 coalesce.unit.test.ts 34 项中 20 项失败。并发复现用未释放的 Promise 暂停旧批注入，确认待合批 Map 已空，再发送同目标直通与另一目标请求。修前同目标请求越过旧批，修后另一目标独立通过，同目标按 a、b、c 顺序注入。
2. 修后合批 35/35、drain-handler 14/14、共享策略 60/60。覆盖直通保护、跨目标及 matterReceipt 隔离、批次失败逐项返回、忙闲超大覆盖 14999/15000 ms 边界、预算不足不新开或延长、预留注入时间和第 20 条含本条冲刷。
3. Windows 本地 typecheck、改动文件 ESLint 零警告、git diff --check 通过。扩大检查中 reply-body 与 channel-handoff 各一例创建文件符号链接被 Windows 拒绝（EPERM），保留原测试交 Linux CI 验证。

复验命令

~~~sh
npm run typecheck
node node_modules/eslint/bin/eslint.js --max-warnings=0 src/server/inbox/coalesce.ts src/server/inbox/coalesce.unit.test.ts src/server/inbox/drain-handler.ts
node node_modules/vitest/vitest.mjs run --testTimeout 60000 --hookTimeout 120000 src/server/inbox/ src/shared/wakePolicy.test.ts src/server/session-engine/runtime-boundary.unit.test.ts src/test/session-runtime-boundary.unit.test.ts
git diff --check
~~~
