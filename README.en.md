<div align="center">

<img src="src/renderer/assets/brand/agenteam-mark.svg" width="72" alt="AgenTeam">

# AgenTeam

**Focus Your Attention on Valuable Things.**

Every folder is a team. You set the direction and make the calls; the team's Agents get the work done in your local workspace.

[中文](README.md) · **English**

[Quick start](#quick-start) · [How it works](#how-it-works) · [Features](#features) · [What's new](#whats-new-in-v080) · [Memory](#memory-how-a-team-remembers-you) · [Development guide](DEVELOPMENT.md)

[![stars](https://img.shields.io/github/stars/micsnq2yoma-lgtm/AgenTeam?style=flat&logo=github)](https://github.com/micsnq2yoma-lgtm/AgenTeam/stargazers) [![Tests](https://img.shields.io/github/actions/workflow/status/micsnq2yoma-lgtm/AgenTeam/test.yml?branch=main&label=tests)](https://github.com/micsnq2yoma-lgtm/AgenTeam/actions/workflows/test.yml) [![license](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE) ![platform](https://img.shields.io/badge/platform-Windows%2010%2B%20%7C%20macOS%2013%2B-informational) ![node](https://img.shields.io/badge/node-%E2%89%A524.14-339933) ![built on](https://img.shields.io/badge/built%20on-MyAgents-orange)

<img src="specs/assets/readme/agenteam-team-skins.png" width="860" alt="AgenTeam Agent Overview in the Modern office, Imperial court and Starship skins">

</div>

## How it works

| ① New team | ② Set up its Agents | ③ Agents do the work | ④ You decide |
| --- | --- | --- | --- |
| Pick a folder and start from a blank team or a built-in template (Project Execution Team, Advisory Team) | Team Soul sets a shared identity and memory; in the Agent roster each Agent can have its own role, Runtime and model | Claude Agent SDK, Codex, Claude Code or the Antigravity CLI read and write files and run commands on your machine | Steer at any time; hand recurring work to automations |

The sidebar lists **teams → Agents**. In the **Agent Overview**, each team hangs its department sign and every Agent acts out what it is really doing (working, on schedule, on chat duty, standing by, resting), with the team's memory on the blackboard.

> The structure is **team → Team Soul → Agents**. An Agent is a conversation that carries the team's context; you can reset its current turn and start over at any time.

## Who it is for

- ✅ You want to organise many Agents by team instead of scrolling one long thread
- ✅ You already have Claude / Codex subscriptions or model APIs and want them working on your own computer
- ✅ You want daily checks, tidying and reports to run on a schedule and only wake you when needed
- ❌ Not a multi-user SaaS: one install per computer, with workspaces and sessions stored locally

## Features

| | |
| --- | --- |
| 🗂️ **Teams** A team is a folder with a Team Soul, an Agent roster and its own avatar (6 styles × 12 characters); 2 built-in team templates | 👥 **Agent Overview** A pixel office showing every team's Agents, with Modern office / Imperial court / Starship skins |
| 🤖 **Runtimes** Built-in Claude Agent SDK and managed Codex, or the Claude Code / Codex / Antigravity CLI on your system; four permission modes (Plan, Ask, Auto, Full Auto) behave the same across Runtimes | 🔑 **Subscriptions and APIs** Sign in with a subscription or use any model API, chosen per Agent; model lists show official vendor icons, and remaining Claude / Codex subscription quota shows beside the composer |
| ⏰ **Automations** One-off, interval and Cron schedules; run a script first and wake the Agent only when a condition is met | 🧰 **Skills and tools** Skills capture your methods; MCP connects tools and data; the Plugins hub, split into Team Plugins and Org Plugins, connects Slack, Google and more with one-click OAuth |
| 💬 **Chat bots** Built-in Feishu, DingTalk and Telegram, plus WeChat, WeCom and QQ via plugins; messages get delivery receipts and safe retries, and session tags show the platform logo | 🛰️ **Multi-device network** Self-hosted AgentNet hands work across devices, end-to-end encrypted |
| 🧠 **Team memory** Workspace files as memory: a user profile, long-lived sessions that notice updates, sharing across teams, optional proactive reminders | 📚 **Knowledge bases** Local conversion and full-text indexing with `kb://` citations, maintainable by a curator Agent |
| 📮 **Mail** An official plugin: Agents can only search, read, save attachments and save reply drafts; they cannot send or delete, and credentials stay in the system keychain | 🎙️ **Recording and transcription** Desktop recordings are archived locally; sign in to an AgenTeam account and consent to upload for cloud transcription |
| 🔍 **Full-text search** Sidebar search finds any session; @ another conversation in chat to pick up where it left off | 🧑‍💻 **CLI** Agents use the `agenteam` CLI to create tasks, manage teams and Agents, and call other Agents; authorised external Agents can too |
| 👤 **AgenTeam account** Sign in to subscribe to team skills with automatic updates, and to use cloud transcription | 🌐 **Resume after network loss** Turns interrupted by a network error or a restricted-mode restart continue once you are back |

## What's new in v0.8.0

**Added**

- Teams and Agents: the sidebar is now "team → Agent"; a new team gets a Team Soul and an Agent roster, and each Agent can pick its own Runtime and model; two built-in templates, Project Execution Team and Advisory Team, with chat bots bound to the lead by default.
- Plugins hub: split into Team Plugins and Org Plugins (unlocked with an organisation code); chat bots now live here too; built-in OAuth connectors (Slack, Google and more); destructive calls need confirmation and tool changes are quarantined for review.
- Mail is now an official plugin: Gmail (OAuth) and IMAP mailboxes are configured in the plugin; Agents get exactly four abilities: search, read, save attachments and save reply drafts.
- AgenTeam account: sign in with an SMS or email code, subscribe to team skills that update automatically; recordings now use cloud transcription.
- The Antigravity CLI Runtime, and Claude / Codex subscription quota beside the composer.
- @ another conversation or task output and continue it in a new conversation.
- Team avatars: each team picks its own style and character, defaulting to the pixel-style Lead; session tags are now connector-style logo tiles.
- Switch models across Runtimes: `/model` on the desktop and in IM moves the conversation to another engine in place.
- Capability catalog: recommends and installs optional external tools on demand (`agenteam capability`).

**Removed**

- The DeepSeek Harness Runtime: retired; earlier sessions can still be opened read-only.
- Local speech recognition models: replaced by cloud transcription; document OCR stays.
- The TokenDance, OpenCode Go and Antigravity subscription model providers: keys and selections for the first two are purged on startup, and Agents that used them need a new model.
- The legacy Team AI: replaced by Team Soul and the Agent roster.
- The old project icon library: existing teams show the default avatar, and config files are not rewritten.

**Renamed**

- The remaining internal MyAgents identifiers (environment variables, protocols, storage keys and more) are now AgenTeam, and old values are still read; `myagents_files` in your workspaces is renamed to `agenteam_files` automatically.

**Merged into main, not yet released**

- Four permission modes (Plan, Ask, Auto, Full Auto) unified across Runtimes.
- Chat bot delivery receipts and safe retries; incoming messages get received, typing and reaction feedback.
- Agent Overview rework: department signs and a memory blackboard; finished automations no longer take up desks.
- Interface wording unified to Agent; model vendor icons use the official @lobehub icons; background sessions show a progress ring and a done check.

The full record is in the [CHANGELOG](CHANGELOG.md).

## Memory: how a team remembers you

With Team Soul on, the team's memory is a few Markdown files in the workspace: no hidden database. You can read and edit them, and they survive a change of Runtime.

```text
Chat / IM / scheduled tasks
   │  Daily learning: 30 minutes after a session goes idle, a background memory-update
   │  appends what it learned to "Recent observations"
   ▼
.claude/rules/            ← loaded into every session
  01-IDENTITY  02-SOUL    identity and character
  03-USER                 who you are: eight fixed chapters (Basics / Background /
                          Communication / Working style / Preferences / Writing style /
                          Recent observations / Sources)
  04-MEMORY               long-term lessons and rules
memory/topics/ · logs     ← read on demand, not in every turn
   ▲
   │  Gardener (about every 3 days): merges "Recent observations", trims what is
   │  auto-loaded, demotes rather than deletes
   │  Molt (about every 2 weeks): reflects on and revises judgements and principles
```

| Capability | What it does |
| --- | --- |
| **Profile from your materials** | Give the team a résumé, a personal site or a few documents; a background task reads them and writes `03-USER`, keeping understanding rather than source text |
| **Chapter ownership + checked writes** | Each chapter can be written only by designated flows, and only through `section_edit.py`: it changes just the named chapters, refuses if the file changed since it was read, limits chapters and size, and writes atomically |
| **Long-lived sessions notice updates** | After memory changes, Desktop / IM / Inbox sessions get one tiny hidden reminder on the next turn (which files and chapters changed, never the content) and re-read if needed |
| **Profile shared across teams** | The earliest-created team leads; its background, communication, working style, preferences and writing style sync one way to the other teams (their own basics and recent observations stay; a backup is kept before each change; `shareUserProfile` in `config.json` turns it off) |
| **Proactive reminders (off by default)** | Set `enabled: true` in `memory/PROACTIVE_RULES.md`, or tell an Agent to turn it on. On each heartbeat it decides: tell now / prepare first / follow up later / stay silent. Quiet hours, the daily cap and judging each item once a day are enforced by a script; email and calendar are read only through MCP tools or local CLIs you configure, and AgenTeam stores no credentials |

Principles: workspace files are the only authority for memory; background upkeep reuses the task system; hidden context reuses `system-reminder`. See [Profile and memory](specs/tech_docs/assistant_profile.md).

## Knowledge bases

Turn documents, PDFs and images into a searchable library: sources are converted to normalised Markdown on your machine, indexed for full-text search and cited precisely as `kb://library/source#chunk`. Bind a library to a team and it searches with `agenteam kb` and answers with citations; each library can name a curator Agent that fills in metadata, maintains wiki pages and proposes categories on a schedule, while physical reorganisation needs your approval. See the [knowledge base contract](specs/tech_docs/knowledge_base.md).

## Quick start

You need Node.js 24.14+ and npm 11.15+ (see [package.json](package.json)). Native builds also need the Visual Studio C++ desktop workload with the Windows SDK, Rustup and CMake; see the [Windows build guide](specs/guides/windows_build_guide.md).

```powershell
git clone https://github.com/micsnq2yoma-lgtm/AgenTeam.git
cd AgenTeam
.\setup_windows.ps1     # prepare Node, dependencies and build resources (slow the first time, cached afterwards)
npm run tauri:dev       # start the desktop dev build
```

| Goal | Command |
| --- | --- |
| Tweak the UI only | `preview_windows.cmd`: browser preview with hot reload; desktop features such as search and files are unavailable |
| Debug desktop features | `.\setup_windows.ps1`, then `npm run tauri:dev` |
| Build an installer | `.\build_windows.ps1 -Candidate -SkipPortable`; output in `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/` |

On macOS run `./setup.sh` then `./start_dev.sh`; on Ubuntu 24.04 run `./setup.sh` and `./build_dev_linux.sh`. See the [development guide](DEVELOPMENT.md) for details.

Once it is running:

1. **Connect a model**: Settings → Model settings, sign in to a subscription or enter an API, then pick the Runtime and model. See the [models and Runtime guide](bundled-skills/agenteam-docs/references/models-providers-runtimes.md).
2. **Create a team**: click **New team** in the sidebar, pick a blank team or a template and a folder location, then set up the Team Soul and Agents.
3. **Hand it to an Agent**: create an Agent in the team, share the material and the goal; for ongoing work, ask the Agent to set up an automation.

App data lives in `~/.agenteam`.

## Where to change things

- **Settings → Model settings**: subscription sign-in, API keys, Runtime and default model.
- **Settings → External calls**: authorise other Agents to use AgenTeam through the CLI; see the [external Agent guide](bundled-guides/external-agenteam-cli/SKILL.md). Settings also has General, Usage, Proxy, Multi-device network and Shortcuts.
- **Team settings**: overview and working directories, Team Soul, Agent roster, Team Plugins; click the avatar left of the name to pick a style and character.
- **Plugins hub**: Team Plugins and Org Plugins; chat bots (Feishu / DingTalk / Telegram and plugin platforms), mail (Gmail or IMAP, credentials in the system keychain) and OAuth connectors are all configured here.
- **Agent Overview**: switch skins at the top right.
- **Account at the bottom of the sidebar**: sign in to an AgenTeam account to manage your profile, organisation, team skills and cloud transcription.
- **Team memory**: edit `.claude/rules/03-USER.md` any time to correct the profile; turn off cross-team sharing with `shareUserProfile: false` in `config.json`; toggle proactive reminders in `memory/PROACTIVE_RULES.md`.

## Architecture

| Path | Contents |
| --- | --- |
| `src/renderer/` | React 19 + Vite desktop UI; `features/team-office/` holds the Agent Overview and its skins |
| `src/server/` | Node.js Sidecar: SessionEngine and Runtime adapters, one process per session |
| `src-tauri/` | Tauri v2 Rust shell: processes, persistence, HTTP/SSE proxy, automation store |
| `src/cli/` | The `agenteam` CLI |
| `src/shared/` | Types and pure logic shared by the UI and the Sidecar |
| `src-tauri/src/profile_sync.rs` `memory_*.rs` | Profile sync, and scheduling of memory update and Gardener / Molt |
| `src-tauri/src/mail_service/` `hub_account/` `recording/` | The four mail abilities, AgenTeam account, recording and cloud transcription |
| `bundled-workspaces/` `bundled-skills/` | Built-in team templates and system skills (memory, profile, knowledge, proactive and more) |
| `specs/` | Architecture, design system, module tech docs and build guides |

## Documentation

- [Development guide](DEVELOPMENT.md): environment, builds, checks and tests
- [Architecture](specs/ARCHITECTURE.md) · [Design system](specs/DESIGN.md)
- [Profile and memory](specs/tech_docs/assistant_profile.md) · [Knowledge bases](specs/tech_docs/knowledge_base.md) · [system-reminder protocol](specs/tech_docs/system_reminder_protocol.md)
- [Mail connector](specs/tech_docs/mail_connector.md) · [AgenTeam account](specs/tech_docs/hub_account.md) · [Recording and cloud transcription](specs/tech_docs/recording_and_speech_recognition.md) · [Subscription quota](specs/tech_docs/subscription_quota.md) · [Capability catalog](specs/tech_docs/capability_catalog.md)
- [Tasks and automation](bundled-skills/agenteam-docs/references/automation.md) · [Skills, tools and plugins](bundled-skills/agenteam-docs/references/tools-skills-plugins.md) · [Agents and chat bots](bundled-skills/agenteam-docs/references/agents-channels.md) · [Multi-device network](bundled-skills/agenteam-docs/references/agent-network.md)
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=micsnq2yoma-lgtm/AgenTeam&type=Date)](https://star-history.com/#micsnq2yoma-lgtm/AgenTeam&Date)

## Acknowledgements

AgenTeam stands on the shoulders of these projects; full third-party licences are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

- [MyAgents](https://github.com/hAcKlyc/MyAgents) (AGPL-3.0-only): upstream of the desktop app, Runtimes and task system
- [AgenTeam pixel-office](https://github.com/micsnq2yoma-lgtm/Agent) (MIT): pixel employees and office
- [claude-code-pixel-pet](https://github.com/zhizunbao-studio/claude-code-pixel-pet): the DeepSeek whale silhouette
- Cormorant Garamond (SIL OFL 1.1): wordmark font

## License

This repository keeps the upstream [GNU AGPL v3.0](LICENSE) (`AGPL-3.0-only`). If you distribute a modified version or offer one to users over a network, you must provide the corresponding source under the AGPL. See [LICENSING.md](LICENSING.md) and [COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md) for details, and the [acknowledgements](#acknowledgements) above for third-party components.
