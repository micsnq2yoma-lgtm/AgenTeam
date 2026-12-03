# 能力目录（可选外部工具）

> 设计与分期见 [`specs/handoff/capability_catalog/PROPOSAL.md`](../handoff/capability_catalog/PROPOSAL.md)。本文记录第一期实现的当前事实与不变量；格式细节以 `src/shared/capability-catalog.ts` 的校验器和测试为准。

## 组成

| 部分 | 位置 | 职责 |
|---|---|---|
| 目录数据 | `bundled-skills/agenteam-capability-finder/catalog/catalog.json` | 只读；每条描述一个外部工具 |
| 第三方技能文件 | `catalog/payloads/<name>/` | 原样打包的固定版本，保留 LICENSE 与 `SOURCE.md`；技能入口文件名为 `SKILL.vendored.md` |
| 校验与选择策略 | `src/shared/capability-catalog.ts` | 纯函数：严格校验（fail closed）、是否已安装、哪些条目可推荐、渲染提示词段落 |
| 服务端读取 | `src/server/capabilities/catalog-service.ts` | 读目录、读已安装状态、读写拒绝记录、PATH 检查、生成提示词段落 |
| CLI / Admin API | `agenteam capability list/show/check/install/dismiss/undismiss`，处理函数在 `src/server/admin-api.ts` | 安装经现有 `handleSkillAdd` / `handleMcpAdd` / `handleMcpEnable` |
| 路由技能 | `bundled-skills/agenteam-capability-finder/SKILL.md` | 先问 → 查环境 → 安装 → 交接 → 记住拒绝 |

## 状态 owner（不新增）

- **已安装**：用户技能目录 `~/.agenteam/skills/<name>/SKILL.md` 与 `config.json` 的 `mcpServers` id；所有安装步骤都存在才算已安装。
- **拒绝记录**：`~/.agenteam/skill-data/agenteam-capability-finder/dismissed.json`（`{version:1, dismissed:[...]}`），经 `withFileLock` 串行写、临时文件 + rename。
- **目录**：服务端读 App 资源中的打包目录（`resolveBundledSkillsDir()`），不读用户目录里的系统技能副本。

## 不变量

1. **打包的第三方技能不能被发现为技能**：payload 中只能有 `SKILL.vendored.md`，不能有 `SKILL.md`（测试守护）。系统技能同步会把整个目录复制到用户技能目录，若存在 `SKILL.md` 会被 Runtime 当作嵌套技能扫描。安装时复制到临时目录并改名后再交给技能安装器。
2. **只装目录记录的固定版本**：MCP 参数固定精确版本（例如 `autoclip-mcp==1.6.7`，测试守护与 `source.version` 一致）；命令只能是裸可执行名；payload 路径不能越出目录。
3. **环境检查只查 PATH**，不执行任何第三方程序；缺依赖时 `install` 不做任何修改直接失败。
4. **提示词注入**：段落 `<agenteam-capability-catalog>` 由 `system-prompt-cli-tools.ts` 追加，只在桌面与私聊场景、只列未安装 / 未拒绝 / `risk: normal` 的条目，上限 `CAPABILITY_PROMPT_MAX_ENTRIES`；目录损坏时段落为空，不影响会话启动。段落在会话启动时固化，安装或拒绝在新会话生效。
5. **sensitive 条目**永不注入，`list` 默认不列（`--all` 才列）。
6. **新装的技能 / MCP 不在当前轮可用**，从下一条消息起生效（技能快照与 MCP 变更在空闲边界换代）；路由技能必须这样告知用户。

## 新增条目

1. 在 `catalog.json` 加一条，`source.commit` 写完整 SHA。
2. 有技能文件时放入 `payloads/<name>/`，入口改名为 `SKILL.vendored.md`，附 LICENSE 与 `SOURCE.md`，不修改原内容。
3. 目录与 payload 随系统技能分发，必须同时提升 `SYSTEM_SKILLS_VERSION`（Rust `commands.rs` 与 `src/shared/systemSkills.ts`）。
4. 运行 `src/shared/capability-catalog.test.ts` 与 `src/server/capabilities/catalog-service.unit.test.ts`。
