---
name: agenteam-speech-recognition
description: >-
  当用户要把当前 AgenTeam Workspace 内的单个音频附件转成带时间戳的文字稿，或要查询、等待、取消、列出自己当前 Session 发起的语音识别任务时使用。通过内置 `agenteam speech` CLI 调用 App 持有的云转写异步任务；不用于录制会议、读取 Record、批量目录、URL、说话人区分或 AI 纪要。
metadata:
  author: AgenTeam
---

# agenteam-speech-recognition — 本地附件转写

用户须先在桌面端登录 AgenTeam 账号并确认上传音频。App 将原文件交给 AgenTeam Hub，由 Hub 调用云服务转写，完成后删除服务端音频。任务由 Desktop App 持有，并自动绑定发起调用的真实 Session 与 authoritative Workspace；不要传、猜测或请求用户提供 Session ID / Workspace 参数。

## 使用顺序

1. 先运行 `agenteam speech --help` 选择命令。
2. 调用前读取 exact leaf help，例如 `agenteam speech transcribe --help`；参数、格式与错误恢复以当前安装版本为准。
3. 需要机器读取结果时加 `--json`。这个命令组不支持 `--dry-run`。

## 核心命令

```bash
agenteam speech transcribe --file <input> [--output <directory>] [--wait] [--json]
agenteam speech status <job-id> [--json]
agenteam speech wait <job-id> [--json]
agenteam speech cancel <job-id> [--json]
agenteam speech list [--limit <1..100>] [--json]
```

`transcribe` 每次必须且只能接收一个当前 Workspace 内的本地普通文件。`--output` 是 Workspace 内的输出根目录；省略时使用 `agenteam_files/speech-transcriptions/`。命令不创建 Record、不运行说话人区分，也不生成纪要或待办。

任务默认提交后立即返回 job ID。只有当前工作必须拿到文字稿时才用 `--wait` 或独立 `wait`。Ctrl-C 只停止等待，不取消 App 持有的 job；需要停止任务时显式调用 `cancel`。

成功后只发布：

```text
<output-root>/<job-id>/transcript.md
<output-root>/<job-id>/transcript.json
```

使用响应中的实际 artifact 路径，不猜目录。`list/status/wait/cancel` 只能看到当前 Session 自己发起的任务；其它 Session 的精确 job ID 也会表现为不存在。

## 输入与安全边界

- 支持 Ogg Opus、MP3、纯音频 M4A/MP4、WAV、纯音频 WebM 和 FLAC。App 读取文件头判断容器，Hub 校验音轨。
- 只传一个本地普通文件；不传 URL、目录、stdin、glob、特殊设备或 Workspace 外路径。
- 单个音频文件最多 200 MiB，Hub 同时限制解码后的时长。
- 不从 RecordStore 猜文件、不把 `recordId` 当输入，也不为用户附件自动创建 Record。
- 失败时保留 structured `code` 和 `suggestion`，按 leaf help 恢复；partial 目录不是成功产物。

常用流程：

```bash
agenteam speech transcribe --file ./meeting.m4a --json
agenteam speech status <job-id> --json
agenteam speech list --limit 20 --json
```

任何不确定项都回到 exact help：`agenteam speech <command> --help`。
