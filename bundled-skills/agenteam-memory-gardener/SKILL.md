---
name: agenteam-memory-gardener
disable-model-invocation: true
description: >
  仅当系统或用户明确指定完整名称 `agenteam-memory-gardener` 时使用；
  不要根据任务语义或相似表述自行触发。
metadata:
  author: AgenTeam
---

仅用随包 Node.js 24 执行辅助脚本，<skill> 为当前技能目录，路径加引号。解释器不可用、状态无法核验或脚本异常时立即停止，不读取来源、不写回、不报告成功。

# AgenTeam Memory Gardener

本 skill 是长期记忆机制的第二层：它不捕获当天经历，而是把已经沉淀下来的
工作区已有的用户协作与长期记忆自动装载层修剪回可长期运行的状态。

核心判断：**遗忘是降级，不是删除。** 自动装载层只保留会影响每次会话行为的规则；
案例、项目细节、推导过程下放到 `memory/topics/`，并在自动装载层保留可召回指针。

## 工作区结构

先理解当前工作区内的记忆系统架构：读取工作区指令和已有记忆文件，确认各层职责、
实际路径及相互引用。沿用这套结构；缺少完成本次维护所必需的文件时，可以按现有
架构创建。文件编号、命名或分层不同，不表示需要补齐 AgenTeam 默认文件组。

下文的 SOUL / USER / MEMORY 表示职责，默认路径只是示例。脚本按文件名和默认
目录提供线索，不替代对工作区结构的理解；未识别到某层时，先判断该层是否适用。

## 边界

- `UPDATE_MEMORY.md`：24h 捕获层，只做 session 级增量沉淀。
- `agenteam-memory-gardener`：72h 整编层，只做删、下放、合并、体检。
- `agenteam-memory-molt`：14d 深反层，才允许改 SOUL / 底层信念。

## 工作流程

1. 确认当前目录是目标工作区；如需显式指定，脚本都支持 `--repo /path/to/workspace`。
2. 如果是 git 仓库，先记录工作树基线。已有的未提交改动不阻断记忆维护；保留并避开它们，只编辑本轮需要维护的记忆文件。
3. 运行 `node "<skill>/scripts/memory_lint.mjs" --repo "<workspace>"`，结合当前架构确认 RED 所指的实际问题后处理，WARN 酌情处理。
4. 读取上次园丁运行后的日志和 topic，把可长期复用的规则留下，把故事和证据下放。USER 文件使用固定章节时，同时按下文"USER 画像的整理"处理。
5. 对超预算自动装载层执行顺序：删过时项 -> 下放故事 -> 合并同根规则 -> 最后才新增。
6. 发现 SOUL / 底层信念问题时，只追加到 `memory/gardener/flags-for-molt.md`，不要直接改 SOUL。
7. 报告写入 `memory/gardener/YYYY-MM-DD.md`，再运行 `node "<skill>/scripts/memory_lint.mjs" --repo "<workspace>" --mark-run`。
8. 如果是 git 仓库，只暂存并提交本次记忆维护产生的改动；**不要 push**。不得暂存、覆盖或回滚基线中已有的其他改动。若同一个目标文件已有无法与本轮改动安全区分的未提交内容，保留该文件的全部改动、不把它纳入提交，并在报告中说明；继续处理和提交其他能够明确归属的文件。如果不是 git 仓库，跳过提交。

lint 全绿且没有新沉淀时，写一条空跑记录后结束。

## USER 画像的整理

USER 文件使用固定章节（含 `## 近期观察`，章节为：基本信息、背景、沟通风格、工作方式、偏好、写作风格、近期观察、来源概况）时，整理"近期观察"是你的职责，也是画像 Task（`agenteam-user-profile`）之外唯一整理主体章节的入口：

- 把"近期观察"里被明确表达、或跨情境反复出现且理由一致的条目，并入对应章节：背景、沟通风格、工作方式、偏好、写作风格。提议确认前保留该条，不在两处各留一份。
- 归属不明、证据不足或只出现过一次的条目，留在"近期观察"，不要为了清空而硬并。
- 用户更正过的内容优先：近期观察里的更正压过主体章节里与之矛盾的旧说法，并入时一并改掉旧说法。
- 只改你并入的那几处，其他章节逐字保留；章节标题和顺序不变；不改"来源概况"；"基本信息"只在条目是用户对名字、称呼、语言或时区的明确更正时才改。
- 不复制资料原文、联系方式或标识符进画像；不把推断写成用户画像。
- 并入后文件应净变小或持平，仍在预算内。

没有"近期观察"章节的旧式 USER 文件，保留原文，不为它新增章节。

**只提议，禁止直接写入或新建 USER 文件。** 允许章节：背景,沟通风格,工作方式,偏好,写作风格,近期观察

先运行 `agenteam memory propose --json` 读取 revisions。按章节提交 `agenteam memory propose <JSON> --json`。JSON 含 section、baseRev（对应章节当前版本）、sources（已获用户级授权的普通记忆 ID 数组）、operationId（每次新提议唯一，重试复用）和 text（无标题、无联系方式的摘要）。章节键为 basic 基本信息、background 背景、communication 沟通风格、working_style 工作方式、preferences 偏好、writing_style 写作风格、observations 近期观察、sources 来源概况。只提议本次获准章节；版本冲突先重读，无合法证据或权限则停止。提交只代表待确认，不宣称已修改画像。

## 报告格式

```markdown
## Gardener Run YYYY-MM-DD
- lint: N RED / N WARN -> 处理结果各一行
- budgets: MEMORY xx.xKB / budget, USER xx.xKB / budget
- observations: 近期观察 N -> M（无此章节写无）
- operations: delete N, demote N, merge N clusters, add N
- drill / flags-for-molt / deferred: <各一行；无则写无>
```

建议 commit message：

```text
memory: gardener YYYY-MM-DD
```

## 自检

- 超预算文件净变小了吗？
- 下放内容真的落进 topic，并且自动装载层指针有效吗？
- 没有直接改 SOUL 吗？
- USER 画像只提交有证据的提议且未直接写文件吗？
- `flags-for-molt.md` 只放信念级问题，不放日常整理事项吗？
- 如有 git 仓库，是否保留了工作树基线中的既有改动，且提交只包含能明确归属于本轮的记忆改动、没有 push？

具体整编手法见 [references/playbook.md](references/playbook.md)。
