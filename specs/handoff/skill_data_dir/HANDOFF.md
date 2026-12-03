# 交接：Skill 个人数据目录（2026-12-01）

> 依据：用户决定（`docs/agenteam-platform` 的 `specs/handoff/agenteam_platform/VISION.md` §2.2，提交 `89a36ad`）。基线：AgenTeam main `91e366c`。
> 协作方式：协作者开发，Claude 审查验收。合并到 `main` 须用户明确授权。

## 1. 问题

Skill 安装在 `~/.agenteam/skills/<name>/`（项目范围在 `<工作区>/.claude/skills/<name>/`）。有的 Skill 会把用户自己的数据写进 Skill 目录，例如发票报销 Skill（`micsnq2yoma-lgtm/AgenTeam-Skills` 的 `skills/invoice-reimbursement/`）把报销用途库写在 Skill 目录下的 `purposes.json`。用 `agenteam skill add ... --force` 更新或重装时，整个目录被替换，用户登记的数据就丢了。

## 2. 目标

给每个 Skill 一个**与 Skill 本体分离、更新不受影响**的个人数据目录，并让 Skill 脚本不用猜路径就能找到它。

- 用户范围：`~/.agenteam/skill-data/<skill-name>/`
- 项目范围：先只做用户范围；项目范围 Skill 也使用用户范围的数据目录（以 Skill 名称区分）。如认为项目范围需要单独目录，先和 Claude 讨论。
- 这个目录以后会作为账号同步的一个类别（"Skill 个人数据"），所以只放用户数据，不放缓存或大文件；缓存另放 `~/.agenteam/skill-cache/<skill-name>/`（可选，本任务可不实现）。

## 3. 设计要求

1. **路径由产品提供，不让 Skill 自己拼。** 在所有会执行 Skill 脚本的环境里注入环境变量 `AGENTEAM_SKILL_DATA_ROOT`（值为 `~/.agenteam/skill-data` 的绝对路径）。Skill 用 `$AGENTEAM_SKILL_DATA_ROOT/<自己的名称>/` 读写。
   - 需要覆盖的环境：内置 SDK 的会话环境（`src/server/agent-session.ts` 的 `buildClaudeSessionEnv`）、外部 Runtime（Claude Code / Codex，见 `src/server/runtimes/`）、集成终端（`src-tauri/src/terminal.rs`）。**先找出这些地方是否已有共享的环境构建入口**（例如 `AGENTEAM_PORT` 的注入点），在同一个 owner 里加，不要每处各写一份；若没有共享入口，按 `pit_of_success.md` 的跨语言约定用一份权威常量 + parity 测试。
   - 系统提示词或 `agenteam-cli` 系统技能里补一句：Skill 的个人数据写到 `$AGENTEAM_SKILL_DATA_ROOT/<skill>/`，不要写进 Skill 目录。
2. **目录生命周期：**
   - 安装 Skill 时不创建数据目录（由 Skill 首次写入时创建）。
   - `--force` 更新、`skill remove` **都不删除**数据目录；`skill remove` 的输出提示数据目录位置，增加显式选项 `--purge-data` 才删除。
   - 路径安全：Skill 名称经现有名称校验后再拼路径，拒绝 `..`、分隔符和链接逃逸（复用 `pit_of_success.md` 中的路径安全 helper）。
3. **CLI：** `agenteam skill info <name>` 显示数据目录路径和是否存在；`agenteam skill remove <name> --purge-data` 同时删除数据（需 `--dry-run` 支持）。
4. **文档：** `specs/tech_docs/cli_architecture.md`（或 Skill 相关规范）新增"Skill 个人数据"一节；`AgenTeam-Skills` 仓库 README 的"添加新 Skill"规范里补一条（这一步由 Claude 在 Skills 仓库完成，协作者在交付报告里提醒即可）。

## 4. 发票报销 Skill 的配套修改（在 AgenTeam-Skills 仓库）

由 Claude 在本任务合并后完成，协作者无需修改该仓库，但交付报告中请给出建议的读写逻辑：
- 读：优先 `$AGENTEAM_SKILL_DATA_ROOT/invoice-reimbursement/purposes.json`；不存在时读 Skill 目录内的示例 `purposes.json`。
- 写（`--add-purpose`）：总是写到数据目录；首次写入时以示例内容为初始值。
- 兼容旧版：数据目录不存在而 Skill 目录内的 `purposes.json` 与示例不同（用户改过）时，首次运行把它复制到数据目录。
- 未设置环境变量（旧版 App）时回退到 `~/.agenteam/skill-data/`。

## 5. 验收标准

1. 内置 SDK、Claude Code、Codex 会话和集成终端中都能读到 `AGENTEAM_SKILL_DATA_ROOT`，值一致；有测试覆盖每个注入点（或共享入口 + parity 测试）。
2. 回环测试：安装 Skill → 写入数据目录 → `skill add --force` 重装 → 数据仍在；`skill remove` 后数据仍在且输出提示路径；`skill remove --purge-data` 后数据被删除；`--dry-run` 不改动任何文件。
3. 路径安全测试：非法 Skill 名称、链接逃逸被拒绝。
4. `agenteam skill info` 显示数据目录；帮助文本更新。
5. 改动了系统技能文本时，按惯例升级系统技能版本号（`src/shared/systemSkills.ts`、`src-tauri/src/commands.rs` 常量与断言）并更新相关哈希。
6. `npm run typecheck`、`npm run lint`、`npm run test:unit`、相关 Rust 测试通过；Windows CI 全绿。

## 6. 交付

- 分支：`dev/skill-data-dir`（基于最新 `main`）。
- 交付报告写到 `specs/handoff/skill_data_dir/delivery.md`：注入点清单、生命周期规则、测试结果与 CI 链接、第 4 节的建议读写逻辑。
- 与 DSH 下线任务（`dev/dsh-retirement`）可以并行；若两边都改了会话环境构建代码，后合并的一方负责解决冲突。
