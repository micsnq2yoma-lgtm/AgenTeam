# SES-5 验收

两端逐字段比对 src/shared/fixtures/wake-policy-parity.json 中的 59 组预期，另验四类优先级。覆盖忙闲、窗口上限与余量、满批和直通保序、等待归零、到期和反向区间、容量淘汰、隔离键、事件重放与巡检折叠。

- 首轮直通占位实现使 Vitest 38/57 失败，Rust 在 blocked continue 失败。补测 passive 携带 inboxMeta 时两端均先失败。
- 最终 Vitest 60/60，Rust 2/2。Windows 本地使用临时 Cargo 清单直接引用交付的 wake_policy.rs，依赖 serde 和 serde_json，Clippy 使用项目配置并拒绝警告。完整宿主编译由 CI 验证。

仓库复验命令

```sh
npx vitest run src/shared/wakePolicy.test.ts
cargo test --manifest-path src-tauri/Cargo.toml --lib wake_policy::tests
npm run typecheck
npx eslint --max-warnings=0 src/shared/wakePolicy.ts src/shared/wakePolicy.test.ts
npm run lint:deps
git diff --check
```
