export const KNOWLEDGE_COMMAND_FLAGS = {
  'memory/search': ['limit', 'cursor'],
  'memory/timeline': ['limit', 'cursor'],
  'memory/read': ['limit', 'cursor'],
  'memory/note': [],
  'memory/remember': [],
  'memory/forget': [],
  'memory/inbox': ['limit', 'cursor'],
  'memory/approve': [],
  'memory/dismiss': [],
  'memory/access': [],
  'memory/propose': [],
  'kb/list': [],
  'kb/search': ['query', 'kb', 'tag', 'category', 'type', 'limit'],
  'kb/get': ['context'],
  'kb/read': ['page', 'heading', 'cursor'],
  'kb/add': ['file', 'fileValueMissing', 'kb'],
  'kb/meta/set': ['summaryFile', 'tags', 'category', 'type', 'date', 'entitiesFile', 'duplicateOf'],
  'kb/status': [],
  'kb/curation/context': ['kb'],
  'kb/wiki/write': ['kb', 'path', 'file', 'fileValueMissing'],
  'kb/wiki/log': ['kb', 'message'],
  'kb/wiki/lint-report': ['kb', 'file', 'fileValueMissing'],
  'kb/taxonomy/propose': ['kb', 'category', 'reason'],
  'kb/organize/propose': ['kb', 'planFile'],
  'kb/organize/show': [],
  'kb/organize/list': ['kb'],
  'kb/organize/feedback': ['kb', 'limit'],
} as const;

export type KnowledgeCommand = keyof typeof KNOWLEDGE_COMMAND_FLAGS;

export function isKnowledgeCommand(route: string): route is KnowledgeCommand {
  return Object.hasOwn(KNOWLEDGE_COMMAND_FLAGS, route);
}

export const KNOWLEDGE_CLI_HELP: Record<
  KnowledgeCommand | 'memory' | 'kb' | 'kb/meta' | 'kb/curation' | 'kb/wiki' | 'kb/taxonomy' | 'kb/organize',
  string
> = {
  memory: 'agenteam memory search|timeline|read|note|remember|forget|inbox|approve|dismiss|access|propose [--json] (alias: kb memory)',
  'memory/search': 'agenteam memory search <query> [--limit 1..20] [--cursor <token>] [--json]',
  'memory/timeline': 'agenteam memory timeline  [--limit 1..20] [--cursor <token>] [--json]',
  'memory/read': 'agenteam memory read <id> [--limit 1..20] [--cursor <token>] [--json]',
  'memory/note': 'agenteam memory note <text> [--json]',
  'memory/remember': 'agenteam memory remember <text> [--json]',
  'memory/forget': 'agenteam memory forget <id> [--json]',
  'memory/inbox': 'agenteam memory inbox  [--limit 1..20] [--cursor <token>] [--json]',
  'memory/approve': 'agenteam memory approve <id> [--json]',
  'memory/dismiss': 'agenteam memory dismiss <id> [--json]',
  'memory/access': 'agenteam memory access <on|off> [--json]',
  'memory/propose': 'agenteam memory propose [<JSON>] [--json]',
  kb: `agenteam kb — Use knowledge libraries bound to this Session

  list                         Show accessible libraries and their source counts
  search <query>               Search accessible library content with BM25
  get <chunk-ref>              Read an exact chunk and optional neighbors
  read <source-ref>            Read source Markdown by page, heading, or cursor
  add --file <path>            Import one regular file from this Workspace
  meta set <source-ref>        Update source metadata when the library allows writing
  status <job-id>              Inspect an import in an accessible library
  curation context --kb <id>   Read library rules and the authorized curation batch
  wiki write|log|lint-report   Maintain the library's wiki
  taxonomy propose             Propose a category for user confirmation
  organize propose|show|list|feedback  Propose and inspect physical file organize plans (user review required in App)

Run agenteam kb <command> --help for the full syntax. Requires a live AgenTeam Session.`,
  'kb/list': `agenteam kb list [--json]

Lists accessible libraries, their purpose, retrieval mode, and source count.
Run from the Session whose libraries you want to access.`,
  'kb/search': `agenteam kb search "<query>" [--query "<additional query>"]... [--kb <id>]...
                   [--tag <tag>] [--category <path>] [--type <type>] [--limit <n>] [--json]

No --kb searches all libraries available to this Session. Tag, category and type filter exact values.
Supply at most 16 queries, each up to 4096 UTF-8 bytes. Limit is 1–20 (default 8).
Results contain a snippet and a kb:// reference.`,
  'kb/get': `agenteam kb get <chunk-ref> [--context <n>] [--json]

Pass a kb:// reference with a chunk ID. Context is 0–3 adjacent chunks on each side (default 0).
If the chunk was edited, the response identifies the source and reports that the fragment is unavailable.`,
  'kb/read': `agenteam kb read <source-ref> [--page <n> | --heading "<title>"] [--cursor <cursor>] [--json]

Pass a kb:// source reference. Page is a positive number and heading is an exact title.
Returns up to 64 KiB of Markdown. Repeat the request with the same source and selector,
plus the supplied nextCursor, to read the following slice.`,
  'kb/add': `agenteam kb add --file <path> [--kb <id>] [--json]

Imports one regular file from the Session's Workspace. Links and paths outside the Workspace are rejected.
Choose --kb if the Session has more than one accessible library. Writing requires library permission.
The receipt includes an import job ID for agenteam kb status.`,
  'kb/meta': `agenteam kb meta set <source-ref> [options]

Run agenteam kb meta set --help for the available fields and file limits.`,
  'kb/meta/set': `agenteam kb meta set <source-ref> [--summary-file <path>] [--tags <a,b>]
                     [--category <path>] [--type <type>] [--date <YYYY-MM-DD>]
                     [--entities-file <path>] [--duplicate-of <source-ref>] [--json]

Specify at least one field. Summary is UTF-8 text and entities are a JSON array of strings.
Each file must be a regular file within the Session's Workspace and at most 64 KiB.
User-edited fields retain their value. Results identify updated and rejected fields individually.
For KB_CATEGORY_NOT_ALLOWED, use agenteam kb taxonomy propose.`,
  'kb/status': `agenteam kb status <job-id> [--json]

Pass a job ID from agenteam kb add. Returns the import and retrieval state for an accessible library.`,
  'kb/curation': `agenteam kb curation context --kb <id> [--json]`,
  'kb/curation/context': `agenteam kb curation context --kb <id> [--json]

Reads rules, the wiki schema and index, and approved and pending categories. Missing files are null.
Only the library's active curation Session receives the batch of at most 50 pending sources.`,
  'kb/wiki': `agenteam kb wiki write|log|lint-report --help`,
  'kb/wiki/write': `agenteam kb wiki write --kb <id> --path <relative.md> --file <local.md> [--json]

Publish one wiki page from a regular Markdown file in this Session's Workspace.
Limit: 1 MiB per page and 2,000 pages per library.`,
  'kb/wiki/log': `agenteam kb wiki log --kb <id> --message "<change summary>" [--json]

Append a dated curation entry to wiki/log.md.`,
  'kb/wiki/lint-report': `agenteam kb wiki lint-report --kb <id> --file <report.json> [--json]

Submit a version 1 wiki lint report from a regular JSON file in this Session's Workspace.`,
  'kb/taxonomy': `agenteam kb taxonomy propose --help`,
  'kb/taxonomy/propose': `agenteam kb taxonomy propose --kb <id> --category <path> --reason "<reason>" [--json]

Propose a category for the active curation Task's library. Only a user can approve it.`,
  'kb/organize': `agenteam kb organize propose|show|list|feedback --help

Physical file organization is proposal-only from the CLI.
Only the user in the desktop App can review and run a plan.`,
  'kb/organize/propose': `agenteam kb organize propose --kb <id> --plan-file <plan.json> [--json]

Submit a physical file organization proposal from a regular JSON file in this Session's Workspace (max 1 MiB, up to 500 items).
Allowed operations are mkdir, move, and rename within linked folders that have organizeAllowed enabled.
Each item must include a non-empty reason. Disallowed in IM group chat sessions.
This command never modifies user files; the user must review it in the App.`,
  'kb/organize/show': `agenteam kb organize show <plan-id> [--json]

Inspect a physical file organization plan in an accessible library.`,
  'kb/organize/list': `agenteam kb organize list [--kb <id>] [--json]

List physical file organization plans across accessible libraries (or one library with --kb).`,
  'kb/organize/feedback': `agenteam kb organize feedback --kb <id> [--limit <n>] [--json]

Read recent user review feedback (rejected or renamed items) for a library so curator avoids repeating rejected proposals.
Limit is 1–500 (default 100).`,
};
