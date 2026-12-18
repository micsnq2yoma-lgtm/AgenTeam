const LARK_REGISTER_DISPATCHER = `function registerActiveDispatcher(key, entry) {
    activeDispatchers.set(key, entry);
}`;

const LARK_UNREGISTER_DISPATCHER = `function unregisterActiveDispatcher(key) {
    activeDispatchers.delete(key);
}`;

const LARK_GET_DISPATCHER = `function getActiveDispatcher(key) {
    return activeDispatchers.get(key);
}`;

const LARK_REGISTER_DISPATCHER_PATCH = `function registerActiveDispatcher(key, entry) {
    const token = globalThis.__agenteamCurrentLarkAdmissionToken?.();
    const existing = activeDispatchers.get(key);
    const entries = existing instanceof Map ? existing : new Map();
    entries.set(token ?? entry, entry);
    activeDispatchers.set(key, entries);
}`;

const LARK_UNREGISTER_DISPATCHER_PATCH = `function unregisterActiveDispatcher(key) {
    const entries = activeDispatchers.get(key);
    if (!(entries instanceof Map)) {
        activeDispatchers.delete(key);
        return;
    }
    const token = globalThis.__agenteamCurrentLarkAdmissionToken?.();
    if (token === undefined) {
        activeDispatchers.delete(key);
        return;
    }
    entries.delete(token);
    if (entries.size === 0) {
        activeDispatchers.delete(key);
    }
}`;

const LARK_GET_DISPATCHER_PATCH = `function getActiveDispatcher(key) {
    const entries = activeDispatchers.get(key);
    if (!(entries instanceof Map)) {
        return entries;
    }
    let latest;
    for (const entry of entries.values()) {
        latest = entry;
    }
    return latest;
}`;

const LARK_ENQUEUE = `function enqueueFeishuChatTask(params) {
    const { accountId, chatId, threadId, task } = params;
    const key = buildQueueKey(accountId, chatId, threadId);
    const prev = chatQueues.get(key) ?? Promise.resolve();
    const status = chatQueues.has(key) ? 'queued' : 'immediate';
    const taskPromise = prev.then(task, task);
    chatQueues.set(key, taskPromise);
    const cleanup = () => {
        if (chatQueues.get(key) === taskPromise) {
            chatQueues.delete(key);
        }
    };
    taskPromise.then(cleanup, cleanup);
    return { status, promise: taskPromise };
}`;

const LARK_ENQUEUE_PATCH = `function enqueueFeishuChatTask(params) {
    const { accountId, chatId, threadId, task } = params;
    const key = buildQueueKey(accountId, chatId, threadId);
    const previous = chatQueues.get(key);
    const previousAdmission = previous?.admission ?? Promise.resolve();
    const activeTasks = previous?.activeTasks ?? new Set();
    const status = chatQueues.has(key) ? 'queued' : 'immediate';
    const launch = () => {
        const runner = globalThis.__agenteamRunLarkAdmissionScopedTask;
        if (typeof runner === 'function') {
            return runner(task);
        }
        const completion = Promise.resolve().then(task);
        return {
            admission: completion.then(() => undefined, () => undefined),
            completion,
        };
    };
    const launched = previousAdmission.then(launch, launch);
    const admission = launched.then((execution) => execution.admission);
    const taskPromise = launched.then((execution) => execution.completion);
    const entry = Object.assign(taskPromise, { admission, activeTasks });
    activeTasks.add(taskPromise);
    chatQueues.set(key, entry);
    const cleanup = () => {
        activeTasks.delete(taskPromise);
        if (activeTasks.size === 0 && chatQueues.get(key)?.activeTasks === activeTasks) {
            chatQueues.delete(key);
        }
    };
    taskPromise.then(cleanup, cleanup);
    return { status, promise: taskPromise };
}`;

/**
 * Narrow compatibility transform for the official @larksuite/openclaw-lark
 * process-level queue. It keeps task completion request-scoped while moving
 * only same-chat scheduling to the Bridge→Rust admission boundary.
 *
 * Keep chatQueues values awaitable for other plugin consumers. Only missing
 * target code prevents a transform; the surrounding module may evolve freely.
 */
export function patchLarkChatQueueSource(source: string): string | null {
  return replaceSourceBlocks(source, [
    [LARK_REGISTER_DISPATCHER, LARK_REGISTER_DISPATCHER_PATCH],
    [LARK_UNREGISTER_DISPATCHER, LARK_UNREGISTER_DISPATCHER_PATCH],
    [LARK_GET_DISPATCHER, LARK_GET_DISPATCHER_PATCH],
    [LARK_ENQUEUE, LARK_ENQUEUE_PATCH],
  ]);
}


/** Known upstream lifecycle exits that send outside dispatcher callbacks.
 * Patches read the exact request context; they never consult a global last mode. */
const CHANNEL_PATCHES = {
  "larkDispatch": {"replacements": [["            ...(groupSystemPrompt ? { GroupSystemPrompt: groupSystemPrompt } : {}),", "            ...(groupSystemPrompt ? { GroupSystemPrompt: groupSystemPrompt } : {}),\n            AgenTeamConfiguredInstructions: configuredGroupPrompt ?? null,"], ["timestamp: entry.timestamp ?? Date.now(),", "timestamp: entry.timestamp ?? null,"]]},
  "weixin": {
    "replacements": [
      [
        "  const ctx = weixinMessageToMsgContext(full, deps.accountId, mediaOpts);",
        "  const ctx = weixinMessageToMsgContext(full, deps.accountId, mediaOpts);\n  ctx.AgenTeamSelfId = full.to_user_id ?? null;"
      ],
      ["        void sendWeixinErrorNotice({", "        if (finalized.AgenTeamDeliveryMode === \"tool_only\") return;\n        void sendWeixinErrorNotice({"],
      [
        "    await replyProgressSender?.finalize();",
        "    if (finalized.AgenTeamDeliveryMode !== \"tool_only\") await replyProgressSender?.finalize();"
      ],
      [
        "    if (debug && contextToken) {",
        "    if (finalized.AgenTeamDeliveryMode !== \"tool_only\" && debug && contextToken) {"
      ],
      [
        "      ? () =>\n          sendTyping({",
        "      ? () => finalized.AgenTeamDeliveryMode === \"tool_only\" ? Promise.resolve() :\n          sendTyping({"
      ]
    ]
  },
  "wecom": {
    "replacements": [
      [
        "const ctx = { wsClient, frame, state, account, runtime };",
        "const ctx = { wsClient, frame, state, account, runtime, channelContext: ctxPayload };"
      ],
      [
        "async function finishThinkingStream(ctx) {",
        "async function finishThinkingStream(ctx) {\n    if (ctx.channelContext?.AgenTeamDeliveryMode === \"tool_only\") return;"
      ],
      [
        "const cardResult = await processTemplateCardsIfNeeded({",
        "if (ctxPayload.AgenTeamDeliveryMode === \"tool_only\") { safeCleanup(); return; }\n        const cardResult = await processTemplateCardsIfNeeded({"
      ]
    ]
  },
  "lark": {
    "replacements": [
      [
        "        Timestamp: dc.ctx.createTime ?? Date.now(),",
        "        Timestamp: dc.ctx.createTime ?? Date.now(),\n        AgenTeamSourceSentAt: dc.ctx.createTime ?? null,\n        AgenTeamMentions: dc.ctx.mentions ?? [],\n        AgenTeamMentionsSelf: (dc.ctx.mentions ?? []).some(m => m.isBot),"
      ]
    ]
  }
} as const;

export function patchChannelLifecycleSource(source: string, kind: keyof typeof CHANNEL_PATCHES): string | null {
  return replaceSourceBlocks(source, CHANNEL_PATCHES[kind].replacements);
}

/** Installed WeCom CLI 2026.9.15 compatibility. Allow only standalone global
 * help flags; every ordinary command still passes the upstream credential guards. */
const WECOM_CLI_PATCHES = {
  argv: {"before": "    const head = argv[0];", "after": "    if (argv.length === 1 && (argv[0] === \"--help\" || argv[0] === \"-h\")) return;\n    const head = argv[0];"},
  tool: {"before": "const errorResult = (message, extra) => textResult({ error: message, ...extra });", "after": "const errorResult = (message, extra) => ({ ...textResult({ error: message, ...extra }), isError: true });"},
} as const;

export function patchWecomCliSource(source: string, kind: keyof typeof WECOM_CLI_PATCHES): string | null {
  const patch = WECOM_CLI_PATCHES[kind];
  return replaceSourceBlocks(source, [[patch.before, patch.after]]);
}

/** WeCom 2026.9.15 uses the same admission/completion boundary as Lark.
 * Its renderer state is local to processWeComMessageNow(entry), so overlapping
 * tasks retain their own frame, stream, callbacks and delivery policy. */
export function patchWecomChatQueueSource(source: string): string | null {
  const before = "export function enqueueWeComChatTask(params) {\n    const { accountId, chatId, task } = params;\n    const key = buildQueueKey(accountId, chatId);\n    const prev = chatQueues.get(key) ?? Promise.resolve();\n    const status = chatQueues.has(key) ? \"queued\" : \"immediate\";\n    const next = prev.then(task, task);\n    chatQueues.set(key, next);\n    const cleanup = () => {\n        if (chatQueues.get(key) === next) {\n            chatQueues.delete(key);\n        }\n    };\n    next.then(cleanup, cleanup);\n    return { status, promise: next };\n}";
  const after = LARK_ENQUEUE_PATCH
    .replace('function enqueueFeishuChatTask', 'export function enqueueWeComChatTask')
    .replace('accountId, chatId, threadId, task', 'accountId, chatId, task')
    .replace('buildQueueKey(accountId, chatId, threadId)', 'buildQueueKey(accountId, chatId)');
  return replaceSourceBlocks(source, [[before, after]]);
}

// Retain upstream transport/queue order,
// but release the ingress lane after the existing Rust bounded queue accepts.
const IM_MONITOR_ADMISSION_PATCHES = {
  "weixin": {
    "before": "        await processOneMessage(full, {\n          accountId,\n          config,\n          channelRuntime,\n          baseUrl,\n          cdnBaseUrl,\n          token,\n          typingTicket: cachedConfig.typingTicket,\n          log: opts.runtime?.log ?? (() => { }),\n          errLog,\n        });",
    "after": "        const admit = globalThis.__agenteamAwaitPluginAdmission;\n        const task = () => processOneMessage(full, {\n          accountId,\n          config,\n          channelRuntime,\n          baseUrl,\n          cdnBaseUrl,\n          token,\n          typingTicket: cachedConfig.typingTicket,\n          log: opts.runtime?.log ?? (() => {}),\n          errLog,\n        });\n        if (admit) {\n          await admit(task, () => errLog('[agenteam] weixin request delivery failed'));\n        } else {\n          await task();\n        }"
  },
  "qq": {
    "before": "            await handleMessageFnRef(msg);",
    "after": "            const admit = globalThis.__agenteamAwaitPluginAdmission;\n            const handler = handleMessageFnRef;\n            if (admit) {\n              await admit(() => handler(msg), () => log?.error('[agenteam] qq request delivery failed'));\n            } else {\n              await handler(msg);\n            }"
  }
} as const;

export function patchImMonitorAdmissionSource(source: string, kind: keyof typeof IM_MONITOR_ADMISSION_PATCHES): string | null {
  const patch = IM_MONITOR_ADMISSION_PATCHES[kind];
  return replaceSourceBlocks(source, [[patch.before, patch.after]]);
}

/**
 * Emit a best-effort media-in-flight hint to Rust right before an IM plugin
 * starts downloading encrypted/remote attachments (1–5s CDN latency), so a
 * preceding text message in the same text+image burst waits and coalesces.
 * Kept separate from delivery/admission patches so upstream download refactors
 * degrade independently without affecting safety-critical patches.
 */
const INBOUND_MEDIA_PENDING_PATCHES = {
  weixin: {
    before: `  if (mediaItem) {
    const label = refMediaItem ? "ref" : "inbound";`,
    after: `  if (mediaItem) {
    globalThis.__agenteamNotifyInboundMediaPending?.({
      chatId: full.from_user_id ?? "",
      senderId: full.from_user_id ?? "",
      chatType: "direct",
    });
    const label = refMediaItem ? "ref" : "inbound";`,
  },
  weixinMonitor: {
    before: `const list = resp.msgs ?? [];`,
    after: `const list = resp.msgs ?? [];
      const mediaCountsByUser = new Map();
      for (const previewMsg of list) {
        const previewHasMedia = Array.isArray(previewMsg?.item_list) && previewMsg.item_list.some((item) =>
          item?.type === 2 || item?.type === 3 || item?.type === 4 || item?.type === 5
            || Boolean(item?.ref_msg?.message_item)
        );
        if (previewHasMedia && previewMsg?.from_user_id) {
          mediaCountsByUser.set(
            previewMsg.from_user_id,
            (mediaCountsByUser.get(previewMsg.from_user_id) ?? 0) + 1,
          );
        }
      }
      for (const [previewUserId, mediaCount] of mediaCountsByUser) {
        globalThis.__agenteamNotifyInboundMediaPending?.({
          chatId: previewUserId,
          senderId: previewUserId,
          chatType: "direct",
          ...(mediaCount > 1 ? { count: mediaCount } : {}),
        });
      }`,
  },
  larkEnrich: {
    before: `    const mediaList = await (0, media_resolver_1.downloadResources)({`,
    after: `    if (ctx.resources?.length) {
        globalThis.__agenteamNotifyInboundMediaPending?.({
            chatId: ctx.chatId,
            senderId: ctx.senderId,
            chatType: ctx.chatType === 'group' ? 'group' : 'direct',
            ...(ctx.resources.length > 1 ? { count: ctx.resources.length } : {}),
        });
    }
    const mediaList = await (0, media_resolver_1.downloadResources)({`,
  },
  qq: {
    before: `        if (event.attachments?.length) {
          const otherAttachments: string[] = [];`,
    after: `        if (event.attachments?.length) {
          globalThis.__agenteamNotifyInboundMediaPending?.({
            chatId: event.type === "group" ? (event.groupOpenid ?? "") : event.type === "c2c" ? event.senderId : (event.channelId ?? ""),
            senderId: event.senderId,
            chatType: event.type === "c2c" ? "direct" : "group",
            ...(event.attachments.length > 1 ? { count: event.attachments.length } : {}),
          });
          const otherAttachments: string[] = [];`,
  },
} as const;

export function patchInboundMediaPendingSource(
  source: string,
  kind: keyof typeof INBOUND_MEDIA_PENDING_PATCHES,
): string | null {
  const patch = INBOUND_MEDIA_PENDING_PATCHES[kind];
  return replaceSourceBlocks(source, [[patch.before, patch.after]]);
}


/**
 * OpenClaw Lark `post` converter compatibility (single message merged send).
 *
 * Feishu delivers a merged multi-file send as msg_type "post" with an
 * undocumented top-level `files: [{ file_key, file_name, is_folder }]` array,
 * while `content` / `content_v2` may be empty. Upstream converter only renders
 * `content`/`content_v2` elements, so those attachments vanished and the body
 * collapsed to `[rich text message]` with zero resources. This transform keeps
 * top-level files in original order, preserves original file names, de-dupes
 * against inline <media>/<file> elements, and makes unsupported elements
 * explicitly readable instead of silently dropping them.
 */
const LARK_POST_CONTENT_LOOP = `    for (const paragraph of contentBlocks) {
        if (!Array.isArray(paragraph))
            continue;
        let line = '';
        for (const el of paragraph) {
            line += renderElement(el, ctx, resources, seenFileKeys);
        }
        lines.push(line);
    }
    let content = lines.join('\\n').trim() || '[rich text message]';`;

const LARK_POST_CONTENT_LOOP_PATCH = `    for (const paragraph of contentBlocks) {
        if (!Array.isArray(paragraph))
            continue;
        let line = '';
        for (const el of paragraph) {
            line += renderElement(el, ctx, resources, seenFileKeys);
        }
        lines.push(line);
    }
    const pushFileMarker = (fileKey, fileName) => {
        if (seenFileKeys.has(fileKey)) return;
        seenFileKeys.add(fileKey);
        const resource = { type: 'file', fileKey };
        if (fileName) resource.fileName = fileName;
        resources.push(resource);
        const safeName = String(fileName || '').split('"').join('&quot;').split('<').join('&lt;').split('>').join('&gt;').split('/').join('_');
        lines.push('<file key="' + fileKey + '"' + (safeName ? ' name="' + safeName + '"' : '') + '/>');
    };
    const topLevelFiles = [];
    for (const fileSource of (parsed === rawParsed ? [parsed] : [parsed, rawParsed])) {
        if (fileSource && Array.isArray(fileSource.files)) {
            for (const fileEntry of fileSource.files) topLevelFiles.push(fileEntry);
        }
    }
    for (const fileEntry of topLevelFiles) {
        if (!fileEntry || typeof fileEntry !== 'object') continue;
        const topFileKey = typeof fileEntry.file_key === 'string' ? fileEntry.file_key : '';
        const topFileName = typeof fileEntry.file_name === 'string' ? fileEntry.file_name : '';
        if (fileEntry.is_folder === true) {
            lines.push('[文件夹: ' + (topFileName || topFileKey || '未命名文件夹') + ']');
            continue;
        }
        if (!topFileKey) {
            lines.push('[附件: ' + (topFileName || '未知附件') + ']');
            continue;
        }
        pushFileMarker(topFileKey, topFileName);
    }
    let content = lines.join('\\n').trim() || (resources.length > 0 ? '[附件消息]' : '[rich text message]');`;

const LARK_POST_MEDIA_CASE = `        case 'media': {
            if (el.file_key) {
                resources.push({ type: 'file', fileKey: el.file_key });
                return \`<file key="\${el.file_key}"/>\`;
            }
            return '';
        }`;

const LARK_POST_MEDIA_CASE_PATCH = `        case 'media': {
            if (el.file_key) {
                const mediaName = typeof el.file_name === 'string' ? el.file_name : '';
                const safeMediaName = mediaName.split('"').join('&quot;').split('<').join('&lt;').split('>').join('&gt;').split('/').join('_');
                if (!seenFileKeys.has(el.file_key)) {
                    seenFileKeys.add(el.file_key);
                    const resource = { type: 'file', fileKey: el.file_key };
                    if (mediaName) resource.fileName = mediaName;
                    resources.push(resource);
                }
                return '<file key="' + el.file_key + '"' + (safeMediaName ? ' name="' + safeMediaName + '"' : '') + '/>';
            }
            return '';
        }
        case 'file': {
            const inlineFileName = typeof el.file_name === 'string' ? el.file_name : '';
            if (el.file_key) {
                const safeInlineName = inlineFileName.split('"').join('&quot;').split('<').join('&lt;').split('>').join('&gt;').split('/').join('_');
                if (!seenFileKeys.has(el.file_key)) {
                    seenFileKeys.add(el.file_key);
                    const resource = { type: 'file', fileKey: el.file_key };
                    if (inlineFileName) resource.fileName = inlineFileName;
                    resources.push(resource);
                }
                return '<file key="' + el.file_key + '"' + (safeInlineName ? ' name="' + safeInlineName + '"' : '') + '/>';
            }
            return inlineFileName ? '[文件: ' + inlineFileName + ']' : '[文件]';
        }
        case 'folder': {
            const folderName = typeof el.file_name === 'string' ? el.file_name : (typeof el.name === 'string' ? el.name : '');
            return '[文件夹: ' + (folderName || el.file_key || '未命名文件夹') + ']';
        }`;

const LARK_POST_DEFAULT_CASE = `        default:
            return el.text ?? '';`;

const LARK_POST_DEFAULT_CASE_PATCH = `        default: {
            const fallbackTag = typeof el?.tag === 'string' && el.tag ? el.tag : 'unknown';
            const fallbackText = typeof el?.text === 'string' && el.text ? ' ' + el.text : '';
            return '[不支持的富文本元素: ' + fallbackTag + ']' + fallbackText;
        }`;

export function patchLarkPostSource(source: string): string | null {
  return replaceSourceBlocks(source, [
    [LARK_POST_CONTENT_LOOP, LARK_POST_CONTENT_LOOP_PATCH],
    [LARK_POST_MEDIA_CASE, LARK_POST_MEDIA_CASE_PATCH],
    [LARK_POST_DEFAULT_CASE, LARK_POST_DEFAULT_CASE_PATCH],
  ]);
}

/**
 * OpenClaw Lark `merge_forward` compatibility: sub-message converters already
 * return attachment resources, but upstream discards them and a conversion
 * failure silently drops that sub-message. Collect resources with each
 * sub-message's own message_id (Feishu resource download requires the owning
 * message id) and render an explicit readable placeholder on failure.
 */
const LARK_MERGE_FORWARD_PATCHES: ReadonlyArray<readonly [string, string]> = [
  [
    `    const content = await expand(accountId, messageId, resolveUserName, batchResolveNames, fetchSubMessages, convertMessageContent);
    return { content, resources: [] };`,
    `    const collectedResources = [];
    const content = await expand(accountId, messageId, resolveUserName, batchResolveNames, fetchSubMessages, convertMessageContent, collectedResources);
    return { content, resources: collectedResources };`,
  ],
  [
    `async function expand(accountId, messageId, resolveUserName, batchResolveNames, fetchSubMessages, convertContent) {`,
    `async function expand(accountId, messageId, resolveUserName, batchResolveNames, fetchSubMessages, convertContent, collectedResources) {`,
  ],
  [
    `    return formatSubTree(messageId, childrenMap, accountId, resolveUserName, convertContent);`,
    `    return formatSubTree(messageId, childrenMap, accountId, resolveUserName, convertContent, collectedResources);`,
  ],
  [
    `async function formatSubTree(parentId, childrenMap, accountId, resolveUserName, convertContent) {`,
    `async function formatSubTree(parentId, childrenMap, accountId, resolveUserName, convertContent, collectedResources) {`,
  ],
  [
    `                    content = await formatSubTree(nestedId, childrenMap, accountId, resolveUserName, convertContent);`,
    `                    content = await formatSubTree(nestedId, childrenMap, accountId, resolveUserName, convertContent, collectedResources);`,
  ],
  [
    `                else {
                    content = (await convertContent(rawContent, msgType, subCtx)).content;
                }`,
    `                else {
                    const converted = await convertContent(rawContent, msgType, subCtx);
                    content = converted.content;
                    const subMessageId = subCtx.messageId ?? item.message_id ?? parentId;
                    for (const res of converted.resources ?? []) {
                        if (!res || !res.fileKey) continue;
                        collectedResources.push({ ...res, messageId: res.messageId ?? subMessageId });
                    }
                }`,
  ],
  [
    `        catch (err) {
            log.warn('failed to convert sub-message', {
                messageId: item.message_id,
                msgType: item.msg_type ?? 'unknown',
                error: err instanceof Error ? err.message : String(err),
            });
        }`,
    `        catch (err) {
            log.warn('failed to convert sub-message', {
                messageId: item.message_id,
                msgType: item.msg_type ?? 'unknown',
                error: err instanceof Error ? err.message : String(err),
            });
            parts.push('[不支持的转发消息: ' + (item.msg_type ?? 'unknown') + ']');
        }`,
  ],
];

export function patchLarkMergeForwardSource(source: string): string | null {
  return replaceSourceBlocks(source, LARK_MERGE_FORWARD_PATCHES);
}

/**
 * OpenClaw Lark media resolver compatibility:
 * - honour a per-resource messageId so attachments inside merge_forward
 *   sub-messages download against their owning message.
 * - keep the original fileName in the resolved mediaList for readable context.
 * - propagate a concrete contentType returned by saveMediaBuffer.
 */
const LARK_MEDIA_RESOLVER_PATCHES: ReadonlyArray<readonly [string, string]> = [
  [
    `            const result = await (0, media_1.downloadMessageResourceFeishu)({
                cfg,
                messageId,
                fileKey: res.fileKey,
                type: resourceType,
                accountId,
            });`,
    `            const result = await (0, media_1.downloadMessageResourceFeishu)({
                cfg,
                messageId: res.messageId ?? messageId,
                fileKey: res.fileKey,
                type: resourceType,
                accountId,
            });`,
  ],
  [
    `            out.push({
                path: saved.path,
                contentType: saved.contentType,
                placeholder,
                fileKey: res.fileKey,
                resourceType: res.type,
            });`,
    `            out.push({
                path: saved.path,
                contentType: saved.contentType ?? contentType,
                placeholder,
                fileKey: res.fileKey,
                resourceType: res.type,
                ...(fileName ? { fileName } : {}),
            });`,
  ],
];

export function patchLarkMediaResolverSource(source: string): string | null {
  return replaceSourceBlocks(source, LARK_MEDIA_RESOLVER_PATCHES);
}

/** Turn any unresolved Feishu resource marker into an explicit readable
 * notice instead of leaking raw `<file key="..."/>` markup or dropping it. */
const LARK_ENRICH_SUBSTITUTE_PATCHES: ReadonlyArray<readonly [string, string]> = [
  [
    `    return result;
}
function escapeRegExp(s) {`,
    `    result = result.replace(/<file key="([^"]*)"[^/]*\\/>/g, (m, k) => '[附件下载失败: ' + k + ']');
    result = result.replace(/<video key="([^"]*)"[^/]*\\/>/g, (m, k) => '[视频下载失败: ' + k + ']');
    result = result.replace(/<audio key="([^"]*)"[^/]*\\/>/g, (m, k) => '[音频下载失败: ' + k + ']');
    result = result.replace(/<sticker key="([^"]*)"\\/>/g, (m, k) => '[贴图下载失败: ' + k + ']');
    return result;
}
function escapeRegExp(s) {`,
  ],
];

export function patchLarkEnrichSubstitutionSource(source: string): string | null {
  return replaceSourceBlocks(source, LARK_ENRICH_SUBSTITUTE_PATCHES);
}

/**
 * OpenClaw Weixin multi-media compatibility.
 *
 * Upstream downloads only the single highest-priority media item
 * (IMAGE > VIDEO > FILE > VOICE) even when one message's `item_list`
 * contains several files/images. Download every downloadable item in
 * original item_list order, keep the legacy single fields for the main
 * item, and pass the ordered list to inbound context assembly.
 */
const WEIXIN_PROCESS_MESSAGE_MEDIA_LOOP = `  const mediaDownloadStart = Date.now();
  const mediaItem = mainMediaItem ?? refMediaItem;
  if (mediaItem) {
    const label = refMediaItem ? "ref" : "inbound";
    const downloaded = await downloadMediaFromItem(mediaItem, {
      cdnBaseUrl: deps.cdnBaseUrl,
      saveMedia: deps.channelRuntime.media.saveMediaBuffer,
      mediaSubdir: getActiveQuoteMediaSubdir(deps.accountId),
      log: deps.log,
      errLog: deps.errLog,
      label,
    });
    Object.assign(mediaOpts, downloaded);
    if (refMediaItem) mediaOpts.referencedMedia = true;
  }
  const mediaDownloadMs = Date.now() - mediaDownloadStart;`;

const WEIXIN_PROCESS_MESSAGE_MEDIA_LOOP_PATCH = `  const mediaDownloadStart = Date.now();
  const mediaItem = mainMediaItem ?? refMediaItem;
  const orderedMediaList = [];
  const downloadableItems = refMediaItem
    ? [refMediaItem]
    : (Array.isArray(full.item_list)
      ? full.item_list.filter((candidate) => {
          if (candidate?.type === MessageItemType.IMAGE) return Boolean(hasDownloadableMedia(candidate.image_item?.media));
          if (candidate?.type === MessageItemType.VIDEO) return Boolean(hasDownloadableMedia(candidate.video_item?.media));
          if (candidate?.type === MessageItemType.FILE) return Boolean(hasDownloadableMedia(candidate.file_item?.media));
          if (candidate?.type === MessageItemType.VOICE) return Boolean(hasDownloadableMedia(candidate.voice_item?.media) && !candidate.voice_item?.text);
          return false;
        })
      : []);
  for (const downloadableItem of downloadableItems) {
    const label = refMediaItem ? "ref" : "inbound";
    const downloaded = await downloadMediaFromItem(downloadableItem, {
      cdnBaseUrl: deps.cdnBaseUrl,
      saveMedia: deps.channelRuntime.media.saveMediaBuffer,
      mediaSubdir: getActiveQuoteMediaSubdir(deps.accountId),
      log: deps.log,
      errLog: deps.errLog,
      label,
    });
    if (downloaded.decryptedPicPath) {
      orderedMediaList.push({ path: downloaded.decryptedPicPath, contentType: "image/*" });
    } else if (downloaded.decryptedVideoPath) {
      orderedMediaList.push({ path: downloaded.decryptedVideoPath, contentType: "video/mp4" });
    } else if (downloaded.decryptedFilePath) {
      const fileEntry = { path: downloaded.decryptedFilePath, contentType: downloaded.fileMediaType ?? "application/octet-stream" };
      if (downloadableItem?.file_item?.file_name) fileEntry.fileName = downloadableItem.file_item.file_name;
      orderedMediaList.push(fileEntry);
    } else if (downloaded.decryptedVoicePath) {
      orderedMediaList.push({ path: downloaded.decryptedVoicePath, contentType: downloaded.voiceMediaType ?? "audio/wav" });
    }
    if (downloadableItem === mediaItem) {
      Object.assign(mediaOpts, downloaded);
      if (refMediaItem) mediaOpts.referencedMedia = true;
    }
  }
  if (orderedMediaList.length > 1) mediaOpts.mediaList = orderedMediaList;
  const mediaDownloadMs = Date.now() - mediaDownloadStart;`;

const WEIXIN_BODY_FROM_ITEM_LIST = `function bodyFromItemList(itemList?: MessageItem[]): string {
  if (!itemList?.length) return "";
  for (const item of itemList) {
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      return String(item.text_item.text);
    }
    // 语音转文字：如果语音消息有 text 字段，直接使用文字内容
    if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
      return item.voice_item.text;
    }
    if (isMediaItem(item)) return getMediaLabel(item.type);
  }
  return "";
}`;

const WEIXIN_BODY_FROM_ITEM_LIST_PATCH = `function bodyFromItemList(itemList?: MessageItem[]): string {
  if (!itemList?.length) return "";
  const bodyParts: string[] = [];
  for (const item of itemList) {
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      bodyParts.push(String(item.text_item.text));
      continue;
    }
    // 语音转文字：如果语音消息有 text 字段，直接使用文字内容
    if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
      bodyParts.push(item.voice_item.text);
      continue;
    }
    if (isMediaItem(item)) {
      const label = getMediaLabel(item.type);
      const mediaName = item.type === MessageItemType.FILE ? item.file_item?.file_name : undefined;
      bodyParts.push(mediaName ? label + ' ' + mediaName : label);
    }
  }
  return bodyParts.join("\\n");
}`;

const WEIXIN_MSG_CONTEXT_MEDIA = `  if (opts?.referencedMedia && ctx.MediaPath) {
    ctx.MediaPaths = [ctx.MediaPath];
    ctx.MediaTypes = [ctx.MediaType ?? "application/octet-stream"];
    delete ctx.MediaPath;
    delete ctx.MediaType;
  }

  applyInlineQuoteContext(ctx, msg);`;

const WEIXIN_MSG_CONTEXT_MEDIA_PATCH = `  if (opts?.referencedMedia && ctx.MediaPath) {
    ctx.MediaPaths = [ctx.MediaPath];
    ctx.MediaTypes = [ctx.MediaType ?? "application/octet-stream"];
    delete ctx.MediaPath;
    delete ctx.MediaType;
  }
  if (Array.isArray(opts?.mediaList) && opts.mediaList.length > 0) {
    ctx.MediaPaths = opts.mediaList.map((media) => media.path);
    ctx.MediaTypes = opts.mediaList.map((media) => media.contentType ?? "application/octet-stream");
    delete ctx.MediaPath;
    delete ctx.MediaType;
  }

  applyInlineQuoteContext(ctx, msg);`;

export function patchWeixinMultiMediaSource(
  source: string,
  kind: 'processMessage' | 'inbound',
): string | null {
  if (kind === 'processMessage') {
    return replaceSourceBlocks(source, [[WEIXIN_PROCESS_MESSAGE_MEDIA_LOOP, WEIXIN_PROCESS_MESSAGE_MEDIA_LOOP_PATCH]]);
  }
  return replaceSourceBlocks(source, [
    [WEIXIN_BODY_FROM_ITEM_LIST, WEIXIN_BODY_FROM_ITEM_LIST_PATCH],
    [WEIXIN_MSG_CONTEXT_MEDIA, WEIXIN_MSG_CONTEXT_MEDIA_PATCH],
  ]);
}

/**
 * OpenClaw WeCom compatibility: keep MediaTypes index-aligned with MediaPaths
 * when any media entry lacks a contentType (a filtered array shifts later
 * MIME types onto the wrong attachment).
 */
const WECOM_MEDIA_TYPES = `    const mediaTypes = mediaList.length > 0
        ? mediaList.map((m) => m.contentType).filter(Boolean)
        : undefined;`;

const WECOM_MEDIA_TYPES_PATCH = `    const mediaTypes = mediaList.length > 0
        ? mediaList.map((m) => m.contentType || "application/octet-stream")
        : undefined;`;

export function patchWecomMediaTypesSource(source: string): string | null {
  return replaceSourceBlocks(source, [[WECOM_MEDIA_TYPES, WECOM_MEDIA_TYPES_PATCH]]);
}

/** Match only the code being changed, allowing whitespace and comments between
 * its words. Unrelated source edits and package versions do not gate patches.
 * A group is applied together because its edits share a lifecycle contract. */
function replaceSourceBlocks(source: string, replacements: ReadonlyArray<readonly [string, string]>): string | null {
  let result = source;
  for (const [before, after] of replacements) {
    const pattern = new RegExp(before.trim().split(/\s+/)
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('(?:\\s|/\\*[\\s\\S]*?\\*/|//[^\\r\\n]*(?:\\r?\\n|$))*'), 'g');
    if (!pattern.test(result)) return null;
    result = result.replace(pattern, () => after.trim());
  }
  return result;
}
