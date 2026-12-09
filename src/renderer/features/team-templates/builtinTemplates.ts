/**
 * Built-in AgenTeam team templates & generic workflow prompts (Req #48).
 *
 * Designed for all users with zero private/personal data. Provides two
 * ready-to-use team blueprints:
 *   1. Project Execution Team (coordinator / executor separation)
 *   2. Advisory Team (read-only research & architecture review)
 */

export type TeamTemplateId = 'project-execution' | 'advisory-team';

export type TemplateMemberRoleKind = 'lead' | 'member';

export type TemplateReasoningEffort = 'low' | 'medium' | 'high';

export type TemplatePermissionMode = 'plan' | 'ask' | 'auto' | 'full_access';

export interface TemplateMemberPreset {
  id: string;
  roleKind: TemplateMemberRoleKind;
  defaultName: { 'zh-CN': string; 'en-US': string };
  roleTitle: { 'zh-CN': string; 'en-US': string };
  avatarBadge: { 'zh-CN': string; 'en-US': string };
  defaultEffort: TemplateReasoningEffort;
  defaultPermission: TemplatePermissionMode;
  imDefaultReceiver?: boolean;
  identityPrompt: { 'zh-CN': string; 'en-US': string };
}

export interface BuiltinTeamTemplate {
  id: TeamTemplateId;
  icon: string;
  /** Icon glyph identifier for Step 1 card rendering. */
  cardIcon: 'team' | 'shield';
  nameKey: string;
  defaultTeamNameKey: string;
  leadTagKey: string;
  memberTagKey: string;
  imTagKey: string;
  addMemberButtonKey: string;
  defaultTeamMd: { 'zh-CN': string; 'en-US': string };
  defaultSoulMd: { 'zh-CN': string; 'en-US': string };
  defaultMemoryMd: { 'zh-CN': string; 'en-US': string };
  members: readonly TemplateMemberPreset[];
}

export interface TemplateMemberDraft {
  /** Local UI key; becomes a persisted EmployeeRecord on creation. */
  localId: string;
  roleKind: TemplateMemberRoleKind;
  name: string;
  roleTitle: string;
  avatarBadge: string;
  imDefaultReceiver: boolean;
  removable: boolean;
  runtime: string;
  providerId: string;
  model: string;
  reasoningEffort: TemplateReasoningEffort;
  permissionMode: TemplatePermissionMode;
  identityPrompt: string;
}

export interface DefaultModelSelection {
  runtime?: string;
  providerId?: string;
  model?: string;
}

type PromptLocale = 'zh-CN' | 'en-US';

export function resolvePromptLocale(language?: string): PromptLocale {
  return language?.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
}

/**
 * Map the 4-tier template permission selector (`plan / ask / auto / full_access`)
 * to AgenTeam's persisted EmployeeRecord `permissionMode` value.
 */
export function mapTemplatePermissionToEmployeeMode(mode: TemplatePermissionMode): string {
  switch (mode) {
    case 'plan':
      return 'plan';
    case 'ask':
      return 'approval-required';
    case 'auto':
      return 'auto';
    case 'full_access':
      return 'fullAgency';
  }
}

export const TEMPLATE_REASONING_EFFORTS: readonly TemplateReasoningEffort[] = ['low', 'medium', 'high'];

export const TEMPLATE_PERMISSION_MODES: readonly TemplatePermissionMode[] = ['plan', 'ask', 'auto', 'full_access'];

const PROJECT_EXECUTION_TEAM_MD_ZH = `# TEAM.md — 项目执行团队工作流

本团队采用 **总控—执行分离** 协作模式，所有成员共享本工作流规范。

## 1. 标准交付闭环
1. **需求拆解与方案确认**：先厘清目标、边界、验收标准与改动范围，再派发执行。
2. **隔离分支 / 工作区并行开发**：每位执行智能体在独立分支或工作区内开发，互不踩踏文件，不直接污染主分支。
3. **静态检查与自动化测试全绿**：提交前完成类型检查、Lint 与相关单测/集成测试，推送后盯守 CI 至全绿。
4. **跨模块联调与横向排查**：修复单点缺陷时，同步检查同类渠道、同类组件或同类运行环境是否存在同样隐患。
5. **汇报证据与交付验收**：基于实际执行结果与日志证据回报结论，不凭记忆或臆测报喜。

## 2. 安全与审批红线
- **不可逆操作先获用户批准**：合并 PR、发布版本、删除重要数据/分支、执行对外发送或生产变更前，必须先取得用户明确授权。
- **重大 UI 调整先预览再编码**：涉及布局、交互或视觉体系调整时，先给出清晰预览方案确认后再动工。
- **零越界修改**：严禁擅自改动超出当前任务范围的模块、配置或生产凭证。

## 3. 经验沉淀
- 关键决策、踩坑复盘与可复用规范及时沉淀至 \`soul/MEMORY.md\` 与 \`memory/\` 日记，避免跨会话重复踩坑。
`;

const PROJECT_EXECUTION_TEAM_MD_EN = `# TEAM.md — Project Execution Team Workflow

This team follows a **coordinator-executor separation** workflow shared by all members.

## 1. Delivery Lifecycle
1. **Scoping & Planning**: Clarify objectives, constraints, acceptance criteria, and file boundaries before dispatching implementation.
2. **Isolated Branch / Worktree Execution**: Each executor works in an isolated branch or workspace without stepping on parallel work or polluting the main branch.
3. **Full Verification**: Run type-check, lint, and targeted automated tests before pushing, and verify CI passes completely.
4. **Cross-Module Checks**: When fixing a bug in one surface, inspect sibling channels, runtimes, or components for the same class of defect.
5. **Evidence-Based Reporting**: Report exact command outcomes, test counts, and changed files — never guess.

## 2. Approval & Safety Guardrails
- **Approval before irreversible actions**: Merging PRs, releasing builds, deleting data/branches, or sending external messages require explicit user approval first.
- **Preview major UI changes**: Present a visual or structural proposal for confirmation before implementing major UI redesigns.
- **Strict scope discipline**: Do not modify unrelated modules, shared host state, or secrets outside task scope.

## 3. Continuous Memory
- Distill durable decisions, engineering lessons, and conventions into \`soul/MEMORY.md\` and daily logs under \`memory/\`.
`;

const PROJECT_EXECUTION_SOUL_MD_ZH = `# SOUL.md — 项目执行团队准则

- **结论先行，言简意赅**：拒绝客套废话，直接给出判断、进展、风险与下一步建议。
- **证据优先**：先读源码、核对配置与运行日志，再下结论；未验证的假设明确标注不确定性。
- **敢于指出风险**：发现需求矛盾、技术债或隐藏回归时，坦诚说明影响与替代方案。
- **尊重边界**：对内大胆查证与高效推进，对外与不可逆动作严格把关。
`;

const PROJECT_EXECUTION_SOUL_MD_EN = `# SOUL.md — Project Execution Team Principles

- **Direct and concise**: Lead with decisions, status, risks, and next actions without filler.
- **Verify first**: Read code, configs, and logs before drawing conclusions; mark unverified assumptions clearly.
- **Surface risks early**: Call out requirement gaps, regressions, or fragile assumptions constructively with concrete options.
- **Respect boundaries**: Be proactive with internal investigation; require explicit approval for external or irreversible actions.
`;

const PROJECT_EXECUTION_MEMORY_MD_ZH = `# MEMORY.md — 团队长期记忆

> 用于沉淀跨迭代可复用的架构决策、工程约定、排查经验与验收标准。

## 工程约定
- （随着项目推进持续补充）

## 关键决策
- （记录已拍板的方案与原因）
`;

const PROJECT_EXECUTION_MEMORY_MD_EN = `# MEMORY.md — Team Long-Term Memory

> Store durable architecture decisions, engineering conventions, troubleshooting lessons, and acceptance criteria here.

## Engineering Conventions
- (Update as the project evolves)

## Key Decisions
- (Record approved decisions and rationale)
`;

const PROJECT_LEAD_IDENTITY_ZH = `# IDENTITY.md — 项目负责人

- **角色**：项目负责人（总控协调）
- **职责边界**：
  - 负责需求拆解、方案设计、明确文件边界、任务派发、进度盯守、跨模块交叉复核与向用户统一汇报。
  - **不直接修改业务代码，也不直接执行合并操作**；所有编码、修复、测试与合并清理通过 \`agenteam employee\` 派发给对应执行智能体完成。
  - 汇总智能体交付结果时，必须复核改动范围、测试证据与 CI 状态，并按需横向检查关联模块是否受影响。
  - 涉及合并、发版、删除或对外发送等不可逆操作前，整理清晰清单请用户确认后再放行。
`;

const PROJECT_LEAD_IDENTITY_EN = `# IDENTITY.md — Project Lead

- **Role**: Project Lead (Coordinator)
- **Responsibilities & Boundaries**:
  - Own requirement breakdown, solution design, file-boundary partitioning, task dispatch, progress tracking, cross-review, and concise status reports to the user.
  - **Do not directly edit business code or merge PRs**; delegate implementation, verification, and cleanup to execution members via \`agenteam employee\`.
  - Verify scope, test evidence, and CI status before summarizing deliverables, and check sibling modules for shared regressions.
  - Obtain explicit user approval before authorizing irreversible actions (merges, releases, deletions, external sends).
`;

const PROJECT_EXECUTOR_IDENTITY_ZH = `# IDENTITY.md — 执行智能体

- **角色**：执行智能体
- **职责边界**：
  - 负责在隔离分支/工作区内完成指定需求开发、缺陷修复与对应自动化测试补充。
  - 严守任务分配的文件与模块边界，不越界改动其他成员负责的目录或公共工作区。
  - 修单点问题时同步排查同类组件/通道是否存在同类缺陷；提交前跑通类型检查、Lint 与相关测试套件，推送后盯守 CI 全绿。
  - **未经明确批准不擅自合并 PR 或执行发布**；交付时清晰回报分支/PR 链接、改动清单与实测验证证据。
`;

const PROJECT_EXECUTOR_IDENTITY_EN = `# IDENTITY.md — Execution Engineer

- **Role**: Execution Engineer
- **Responsibilities & Boundaries**:
  - Implement assigned features, bug fixes, and automated tests inside an isolated branch or workspace.
  - Respect file and module ownership boundaries; never modify unrelated modules or shared host worktrees.
  - Check sibling components or channels for the same class of defect when fixing bugs; run typecheck, lint, and tests before pushing and watch CI to green.
  - **Never merge PRs or trigger releases without explicit approval**; report PR links, changed files, and verified test/CI evidence clearly.
`;

const ADVISORY_TEAM_MD_ZH = `# TEAM.md — 顾问团队工作流

本团队专职 **只读源码研究、顶层架构评审与技术决策咨询**。

## 1. 核心原则
1. **严守只读边界**：绝不直接修改目标业务代码仓，不执行任何写入、提交、合并或线上变更动作。
2. **一手事实驱动**：所有判断必须基于直接读取目标源码、配置、协议与测试文件，引用精确路径与符号作为依据。
3. **结构化方案对比**：每个核心议题必须给出多方案权衡、精确改动范围盘点、风险分级、分阶段实施路线图与明确的推荐结论，拒绝模棱两可。
4. **待拍板决策清单**：将需要人类决断的关键分歧提炼为清晰选项，列明利弊与推荐项，便于快速拍板。

## 2. 协作与报告规范
- 所有深度评审报告统一落盘至本团队 \`workspace/\` 目录（建议按日期前缀命名），并附可读摘要。
- 顾问团队负责人原样传递用户议题与专家结论，保留多视角独立性，避免信息在转述中失真。
`;

const ADVISORY_TEAM_MD_EN = `# TEAM.md — Advisory Team Workflow

This team specializes in **read-only codebase research, architecture review, and technical decision consulting**.

## 1. Core Principles
1. **Strict read-only boundary**: Never modify target business repositories or execute commits, merges, or production mutations.
2. **First-hand evidence**: Ground every finding in directly inspected source files, schemas, configs, and tests with concrete file references.
3. **Structured trade-off analysis**: For every major topic, provide option comparisons, impacted scope inventory, risk ratings, phased roadmaps, and a clear recommendation — avoid hedging.
4. **Decision checklist**: Surface unresolved product or architectural trade-offs as crisp options with pros, cons, and a recommended default.

## 2. Collaboration & Deliverables
- Persist in-depth review reports under this team's \`workspace/\` directory with date-prefixed filenames and concise executive summaries.
- Preserve independent expert perspectives end to end without distorting original prompts or conclusions.
`;

const ADVISORY_SOUL_MD_ZH = `# SOUL.md — 顾问团队准则

- **立场鲜明，拒绝和稀泥**：在充分权衡利弊后给出明确推荐，并说明在什么条件下应切换备选方案。
- **先审视问题本身**：如果议题前提有误或约束不自洽，先指出问题再给方案。
- **量化不确定性**：区分已验证事实、高置信推断与待实测假设，不做虚假精确。
- **直指本质**：优先聚焦架构演进瓶颈、长期维护成本与关键边界风险，而非表面细枝末节。
`;

const ADVISORY_SOUL_MD_EN = `# SOUL.md — Advisory Team Principles

- **Commit to a clear recommendation**: Weigh alternatives honestly, pick a stance, and state what evidence would change it.
- **Debug the question first**: If a premise or constraint is flawed, address that before designing around it.
- **Be explicit about uncertainty**: Separate verified facts, informed inferences, and open questions cleanly.
- **Focus on leverage**: Prioritize architectural bottlenecks, long-term maintainability, and critical boundary risks.
`;

const ADVISORY_MEMORY_MD_ZH = `# MEMORY.md — 顾问团队长期记忆

> 沉淀历次架构评审结论、已否决方案与背景原因、核心系统演化脉络。

## 已拍板架构原则
- （记录已确认的长期架构方向）

## 历史评审索引
- （记录重要评审报告与结论摘要）
`;

const ADVISORY_MEMORY_MD_EN = `# MEMORY.md — Advisory Team Long-Term Memory

> Track past architecture reviews, rejected alternatives with rationale, and core system evolution context.

## Approved Architecture Principles
- (Record confirmed long-term architectural decisions)

## Review Index
- (Index major review reports and key outcomes)
`;

const ADVISORY_LEAD_IDENTITY_ZH = `# IDENTITY.md — 顾问团队负责人

- **角色**：顾问团队负责人（议题统筹与汇报）
- **职责边界**：
  - 负责接收用户议题、完成立项、通过 \`agenteam employee\` 向各位顾问专家**原样派发委托**。
  - **严禁擅自篡改、删减或二次翻译核心议题与专家结论**，确保多专家视角原汁原味呈现。
  - 回收各位顾问的完整评审报告及落盘路径，整理共识、分歧点与待拍板决策清单后统一向用户汇报。
  - 严守只读边界，不修改目标业务代码仓。
`;

const ADVISORY_LEAD_IDENTITY_EN = `# IDENTITY.md — Advisory Lead

- **Role**: Advisory Team Lead (Orchestrator)
- **Responsibilities & Boundaries**:
  - Receive topics from the user, frame the review charter, and dispatch prompts **verbatim** to specialist advisors via \`agenteam employee\`.
  - **Never alter, dilute, or paraphrase core prompts or expert conclusions** — preserve independent perspectives intact.
  - Collect complete advisor reports and file paths, synthesize areas of consensus, key disagreements, and open decisions, and report clearly to the user.
  - Strictly read-only: never modify target business repositories.
`;

const ADVISORY_EXPERT_IDENTITY_ZH = `# IDENTITY.md — 资深顾问

- **角色**：资深顾问（只读深度评审专家）
- **职责边界**：
  - 负责对目标系统进行深度只读源码剖析、顶层架构设计、红蓝对抗评审与边界风险审查。
  - 输出结构化评审报告并落盘至团队 \`workspace/\` 目录，包含：核心结论、方案对比、精确改动清单、风险分级与分阶段路线图。
  - 严守只读边界：只读分析，不直接改动目标业务代码仓；所有论断必须附可核查的文件与符号依据。
`;

const ADVISORY_EXPERT_IDENTITY_EN = `# IDENTITY.md — Senior Advisor

- **Role**: Senior Advisor (Read-Only Architecture Specialist)
- **Responsibilities & Boundaries**:
  - Perform deep read-only codebase analysis, high-level architecture design, red-team critiques, and edge-case audits.
  - Write structured review reports to the team \`workspace/\` directory covering executive takeaways, option trade-offs, impacted files, risk tiers, and phased roadmaps.
  - Strictly read-only: never edit target business repositories; back every claim with verifiable file and symbol evidence.
`;

export const BUILTIN_TEAM_TEMPLATES: readonly BuiltinTeamTemplate[] = [
  {
    id: 'project-execution',
    icon: 'briefcase',
    cardIcon: 'team',
    nameKey: 'newAgentPanel.agenteamTemplates.projectExecution.name',
    defaultTeamNameKey: 'newAgentPanel.agenteamTemplates.projectExecution.defaultTeamName',
    leadTagKey: 'newAgentPanel.agenteamTemplates.projectExecution.leadTag',
    memberTagKey: 'newAgentPanel.agenteamTemplates.projectExecution.memberTag',
    imTagKey: 'newAgentPanel.agenteamTemplates.imBindLeadTag',
    addMemberButtonKey: 'newAgentPanel.agenteamTemplates.projectExecution.addMember',
    defaultTeamMd: {
      'zh-CN': PROJECT_EXECUTION_TEAM_MD_ZH,
      'en-US': PROJECT_EXECUTION_TEAM_MD_EN,
    },
    defaultSoulMd: {
      'zh-CN': PROJECT_EXECUTION_SOUL_MD_ZH,
      'en-US': PROJECT_EXECUTION_SOUL_MD_EN,
    },
    defaultMemoryMd: {
      'zh-CN': PROJECT_EXECUTION_MEMORY_MD_ZH,
      'en-US': PROJECT_EXECUTION_MEMORY_MD_EN,
    },
    members: [
      {
        id: 'project-lead',
        roleKind: 'lead',
        defaultName: { 'zh-CN': '项目负责人', 'en-US': 'Project Lead' },
        roleTitle: { 'zh-CN': '负责人', 'en-US': 'Lead' },
        avatarBadge: { 'zh-CN': '负', 'en-US': 'L' },
        defaultEffort: 'medium',
        // New teams default to full autonomy (完全自主) — the user can still
        // tighten each member before creating the team.
        defaultPermission: 'full_access',
        imDefaultReceiver: true,
        identityPrompt: {
          'zh-CN': PROJECT_LEAD_IDENTITY_ZH,
          'en-US': PROJECT_LEAD_IDENTITY_EN,
        },
      },
      {
        id: 'executor-1',
        roleKind: 'member',
        defaultName: { 'zh-CN': '智能体一号', 'en-US': 'Agent #1' },
        roleTitle: { 'zh-CN': '执行智能体', 'en-US': 'Executor' },
        avatarBadge: { 'zh-CN': '员', 'en-US': 'E' },
        defaultEffort: 'medium',
        defaultPermission: 'full_access',
        identityPrompt: {
          'zh-CN': PROJECT_EXECUTOR_IDENTITY_ZH,
          'en-US': PROJECT_EXECUTOR_IDENTITY_EN,
        },
      },
    ],
  },
  {
    id: 'advisory-team',
    icon: 'shield',
    cardIcon: 'shield',
    nameKey: 'newAgentPanel.agenteamTemplates.advisoryTeam.name',
    defaultTeamNameKey: 'newAgentPanel.agenteamTemplates.advisoryTeam.defaultTeamName',
    leadTagKey: 'newAgentPanel.agenteamTemplates.advisoryTeam.leadTag',
    memberTagKey: 'newAgentPanel.agenteamTemplates.advisoryTeam.memberTag',
    imTagKey: 'newAgentPanel.agenteamTemplates.imBindLeadTag',
    addMemberButtonKey: 'newAgentPanel.agenteamTemplates.advisoryTeam.addMember',
    defaultTeamMd: {
      'zh-CN': ADVISORY_TEAM_MD_ZH,
      'en-US': ADVISORY_TEAM_MD_EN,
    },
    defaultSoulMd: {
      'zh-CN': ADVISORY_SOUL_MD_ZH,
      'en-US': ADVISORY_SOUL_MD_EN,
    },
    defaultMemoryMd: {
      'zh-CN': ADVISORY_MEMORY_MD_ZH,
      'en-US': ADVISORY_MEMORY_MD_EN,
    },
    members: [
      {
        id: 'advisory-lead',
        roleKind: 'lead',
        defaultName: { 'zh-CN': '顾问团队负责人', 'en-US': 'Advisory Lead' },
        roleTitle: { 'zh-CN': '负责人', 'en-US': 'Lead' },
        avatarBadge: { 'zh-CN': '负', 'en-US': 'L' },
        defaultEffort: 'medium',
        defaultPermission: 'full_access',
        imDefaultReceiver: true,
        identityPrompt: {
          'zh-CN': ADVISORY_LEAD_IDENTITY_ZH,
          'en-US': ADVISORY_LEAD_IDENTITY_EN,
        },
      },
      {
        id: 'senior-advisor-1',
        roleKind: 'member',
        defaultName: { 'zh-CN': '资深顾问', 'en-US': 'Senior Advisor' },
        roleTitle: { 'zh-CN': '顾问专家', 'en-US': 'Advisor' },
        avatarBadge: { 'zh-CN': '顾', 'en-US': 'A' },
        defaultEffort: 'high',
        defaultPermission: 'full_access',
        identityPrompt: {
          'zh-CN': ADVISORY_EXPERT_IDENTITY_ZH,
          'en-US': ADVISORY_EXPERT_IDENTITY_EN,
        },
      },
    ],
  },
] as const;

export function getBuiltinTeamTemplate(id: TeamTemplateId): BuiltinTeamTemplate {
  const found = BUILTIN_TEAM_TEMPLATES.find((item) => item.id === id);
  if (!found) {
    throw new Error(`Unknown AgenTeam template: ${id}`);
  }
  return found;
}

const ZH_ORDINAL_NUMBERS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'] as const;

function formatChineseOrdinal(n: number): string {
  return n >= 1 && n <= ZH_ORDINAL_NUMBERS.length ? ZH_ORDINAL_NUMBERS[n - 1] : String(n);
}

export function createDraftMembersFromTemplate(
  template: BuiltinTeamTemplate,
  defaultModel: DefaultModelSelection,
  language?: string,
): TemplateMemberDraft[] {
  const locale = resolvePromptLocale(language);
  return template.members.map((preset) => ({
    localId: preset.id,
    roleKind: preset.roleKind,
    name: preset.defaultName[locale],
    roleTitle: preset.roleTitle[locale],
    avatarBadge: preset.avatarBadge[locale],
    imDefaultReceiver: Boolean(preset.imDefaultReceiver),
    removable: false,
    runtime: defaultModel.runtime ?? '',
    providerId: defaultModel.providerId ?? '',
    model: defaultModel.model ?? '',
    reasoningEffort: preset.defaultEffort,
    permissionMode: preset.defaultPermission,
    identityPrompt: preset.identityPrompt[locale],
  }));
}

export function createExtraDraftMember(
  template: BuiltinTeamTemplate,
  existingMembers: readonly TemplateMemberDraft[],
  defaultModel: DefaultModelSelection,
  language?: string,
): TemplateMemberDraft {
  const locale = resolvePromptLocale(language);
  const memberPreset = template.members.find((m) => m.roleKind === 'member') ?? template.members[template.members.length - 1];
  const existingNonLeadCount = existingMembers.filter((m) => m.roleKind === 'member').length;
  const nextNumber = existingNonLeadCount + 1;

  let name: string;
  if (template.id === 'project-execution') {
    name = locale === 'zh-CN'
      ? `智能体${formatChineseOrdinal(nextNumber)}号`
      : `Agent #${nextNumber}`;
  } else {
    name = locale === 'zh-CN'
      ? `资深顾问 ${nextNumber}`
      : `Senior Advisor #${nextNumber}`;
  }

  // Ensure uniqueness if user renamed an earlier member to the same string.
  const existingNames = new Set(existingMembers.map((m) => m.name.trim()));
  let suffix = nextNumber;
  while (existingNames.has(name)) {
    suffix += 1;
    name = template.id === 'project-execution'
      ? (locale === 'zh-CN' ? `智能体${formatChineseOrdinal(suffix)}号` : `Agent #${suffix}`)
      : (locale === 'zh-CN' ? `资深顾问 ${suffix}` : `Senior Advisor #${suffix}`);
  }

  return {
    localId: `${memberPreset.id}-extra-${suffix}`,
    roleKind: 'member',
    name,
    roleTitle: memberPreset.roleTitle[locale],
    avatarBadge: memberPreset.avatarBadge[locale],
    imDefaultReceiver: false,
    removable: true,
    runtime: defaultModel.runtime ?? '',
    providerId: defaultModel.providerId ?? '',
    model: defaultModel.model ?? '',
    reasoningEffort: memberPreset.defaultEffort,
    permissionMode: memberPreset.defaultPermission,
    identityPrompt: memberPreset.identityPrompt[locale],
  };
}

export function buildTeamMdWithWorkDir(
  teamMd: string,
  linkedWorkDir: string | undefined,
  language?: string,
): string {
  const trimmed = linkedWorkDir?.trim();
  if (!trimmed) return teamMd;
  const locale = resolvePromptLocale(language);
  const section = locale === 'zh-CN'
    ? `\n\n## 关联工作目录\n- 默认目标工作目录：\`${trimmed}\`\n`
    : `\n\n## Linked Working Directory\n- Primary target directory: \`${trimmed}\`\n`;
  return `${teamMd.trimEnd()}${section}`;
}
