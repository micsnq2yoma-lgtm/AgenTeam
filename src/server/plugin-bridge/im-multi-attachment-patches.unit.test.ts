import { describe, expect, it } from 'vitest';
import {
  patchLarkEnrichSubstitutionSource,
  patchLarkMediaResolverSource,
  patchLarkMergeForwardSource,
  patchLarkPostSource,
  patchWecomMediaTypesSource,
  patchWeixinMultiMediaSource,
} from './plugin-compat-patches';

const LARK_POST_FIXTURE = `
function unwrapLocale(parsed) {
    if ('title' in parsed || 'content' in parsed || 'content_v2' in parsed) return parsed;
    return parsed.zh_cn || parsed.en_us;
}
function convertPost(raw, ctx) {
    const rawParsed = JSON.parse(raw);
    if (rawParsed == null || typeof rawParsed !== 'object') {
        return { content: '[rich text message]', resources: [] };
    }
    const parsed = unwrapLocale(rawParsed);
    if (!parsed) {
        return { content: '[rich text message]', resources: [] };
    }
    const resources = [];
    const lines = [];
    const seenFileKeys = new Set();
    if (parsed.title) {
        lines.push('**' + parsed.title + '**', '');
    }
    const v2 = parsed.content_v2;
    const usedV2 = Array.isArray(v2) && v2.length > 0;
    const contentBlocks = usedV2 ? v2 : (parsed.content ?? []);
    for (const paragraph of contentBlocks) {
        if (!Array.isArray(paragraph))
            continue;
        let line = '';
        for (const el of paragraph) {
            line += renderElement(el, ctx, resources, seenFileKeys);
        }
        lines.push(line);
    }
    let content = lines.join('\\n').trim() || '[rich text message]';
    return { content, resources };
}
function renderElement(el, ctx, resources, seenFileKeys) {
    switch (el.tag) {
        case 'text': {
            let text = el.text ?? '';
            return text;
        }
        case 'img': {
            if (el.image_key) {
                resources.push({ type: 'image', fileKey: el.image_key });
                return '![image](' + el.image_key + ')';
            }
            return '';
        }
        case 'media': {
            if (el.file_key) {
                resources.push({ type: 'file', fileKey: el.file_key });
                return \`<file key="\${el.file_key}"/>\`;
            }
            return '';
        }
        case 'md': {
            return el.text ?? '';
        }
        default:
            return el.text ?? '';
    }
}
`;

const LARK_MERGE_FORWARD_FIXTURE = `
const log = { warn() {}, debug() {}, error() {} };
const content_converter_helpers_1 = {
    buildConvertContextFromItem(item, parentId, accountId) {
        return { messageId: item.message_id ?? parentId, accountId };
    },
};
const convertMergeForward = async (_raw, ctx) => {
    const { accountId, messageId, resolveUserName, batchResolveNames, fetchSubMessages, convertMessageContent } = ctx;
    if (!fetchSubMessages) {
        return { content: '<forwarded_messages/>', resources: [] };
    }
    const content = await expand(accountId, messageId, resolveUserName, batchResolveNames, fetchSubMessages, convertMessageContent);
    return { content, resources: [] };
};
async function expand(accountId, messageId, resolveUserName, batchResolveNames, fetchSubMessages, convertContent) {
    let items;
    try {
        items = await fetchSubMessages(messageId);
    }
    catch (error) {
        log.error('fetch sub-messages failed', { messageId });
        return '<forwarded_messages/>';
    }
    if (items.length === 0) {
        return '<forwarded_messages/>';
    }
    const childrenMap = buildChildrenMap(items, messageId);
    return formatSubTree(messageId, childrenMap, accountId, resolveUserName, convertContent);
}
function buildChildrenMap(items, rootMessageId) {
    const map = new Map();
    for (const item of items) {
        if (item.message_id === rootMessageId && !item.upper_message_id) continue;
        const parentId = item.upper_message_id ?? rootMessageId;
        let children = map.get(parentId);
        if (!children) {
            children = [];
            map.set(parentId, children);
        }
        children.push(item);
    }
    for (const children of map.values()) {
        children.sort((a, b) => parseInt(String(a.create_time ?? '0'), 10) - parseInt(String(b.create_time ?? '0'), 10));
    }
    return map;
}
async function formatSubTree(parentId, childrenMap, accountId, resolveUserName, convertContent) {
    const children = childrenMap.get(parentId);
    if (!children || children.length === 0) {
        return '<forwarded_messages/>';
    }
    const parts = [];
    for (const item of children) {
        try {
            const msgType = item.msg_type ?? 'text';
            const senderId = item.sender?.id ?? 'unknown';
            const createTime = item.create_time ? parseInt(String(item.create_time), 10) : undefined;
            const timestamp = createTime ? formatTimestamp(createTime) : 'unknown';
            const rawContent = item.body?.content ?? '{}';
            let content;
            if (msgType === 'merge_forward') {
                const nestedId = item.message_id;
                if (nestedId) {
                    content = await formatSubTree(nestedId, childrenMap, accountId, resolveUserName, convertContent);
                }
                else {
                    content = '<forwarded_messages/>';
                }
            }
            else {
                const subCtx = {
                    ...(0, content_converter_helpers_1.buildConvertContextFromItem)(item, parentId, accountId),
                    accountId,
                    resolveUserName,
                    convertMessageContent: convertContent,
                };
                if (!convertContent) {
                    content = rawContent;
                }
                else {
                    content = (await convertContent(rawContent, msgType, subCtx)).content;
                }
            }
            const displayName = resolveUserName?.(senderId) ?? senderId;
            const indented = indentLines(content, '    ');
            parts.push('[' + timestamp + '] ' + displayName + ':\\n' + indented);
        }
        catch (err) {
            log.warn('failed to convert sub-message', {
                messageId: item.message_id,
                msgType: item.msg_type ?? 'unknown',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    if (parts.length === 0) {
        return '<forwarded_messages/>';
    }
    return '<forwarded_messages>\\n' + parts.join('\\n') + '\\n</forwarded_messages>';
}
function formatTimestamp() { return '2026-12-18T00:00:00+08:00'; }
function indentLines(text, indent) { return text.split('\\n').map((line) => indent + line).join('\\n'); }
`;

const LARK_MEDIA_RESOLVER_FIXTURE = `
const lark_client_1 = {
    LarkClient: {
        runtime: {
            media: { detectMime: async () => 'image/png' },
            channel: {
                media: {
                    saveMediaBuffer: async (...args) => {
                        __testState.savedCalls.push(args);
                        return { path: '/tmp/saved-' + __testState.savedCalls.length, contentType: args[1] };
                    },
                },
            },
        },
    },
};
const media_1 = {
    downloadMessageResourceFeishu: async (params) => {
        __testState.downloadCalls.push(params);
        return __testState.downloadResult(params);
    },
};
async function downloadResources(params) {
    const { cfg, messageId, resources, maxBytes, log, accountId } = params;
    if (resources.length === 0)
        return [];
    const out = [];
    const core = lark_client_1.LarkClient.runtime;
    for (const res of resources) {
        try {
            const resourceType = res.type === 'image' ? 'image' : 'file';
            const result = await (0, media_1.downloadMessageResourceFeishu)({
                cfg,
                messageId,
                fileKey: res.fileKey,
                type: resourceType,
                accountId,
            });
            let contentType = result.contentType;
            if (!contentType) {
                contentType = await core.media.detectMime({ buffer: result.buffer });
            }
            const fileName = result.fileName || res.fileName;
            const saved = await core.channel.media.saveMediaBuffer(result.buffer, contentType, 'inbound', maxBytes, fileName);
            const placeholder = inferPlaceholderFromType(res.type);
            out.push({
                path: saved.path,
                contentType: saved.contentType,
                placeholder,
                fileKey: res.fileKey,
                resourceType: res.type,
            });
            log?.('feishu: downloaded');
        }
        catch (err) {
            log?.('feishu: failed');
        }
    }
    return out;
}
function inferPlaceholderFromType(type) {
    return '<media:' + type + '>';
}
`;

const LARK_ENRICH_FIXTURE = `
function substituteMediaPaths(content, mediaList) {
    let result = content;
    for (const media of mediaList) {
        const { fileKey, path, resourceType } = media;
        if (resourceType === 'file') {
            result = result.replace(new RegExp('<file key="' + escapeRegExp(fileKey) + '"[^/]*/>'), '[File: ' + path + ']');
        }
    }
    return result;
}
function escapeRegExp(s) {
    return s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');
}
`;

const WEIXIN_PROCESS_FIXTURE = `
const MessageItemType = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
const getActiveQuoteMediaSubdir = () => 'quotes';
const downloadMediaFromItem = (item, opts) => __testState.download(item, opts);
async function runProcess(full, deps) {
  const mediaOpts = {};
  const hasDownloadableMedia = (m) => m?.encrypt_query_param || m?.full_url;
  const mainMediaItem =
    full.item_list?.find((i) => i.type === MessageItemType.IMAGE && hasDownloadableMedia(i.image_item?.media)) ??
    full.item_list?.find((i) => i.type === MessageItemType.VIDEO && hasDownloadableMedia(i.video_item?.media)) ??
    full.item_list?.find((i) => i.type === MessageItemType.FILE && hasDownloadableMedia(i.file_item?.media)) ??
    full.item_list?.find((i) => i.type === MessageItemType.VOICE && hasDownloadableMedia(i.voice_item?.media) && !i.voice_item?.text);
  const refMediaItem = !mainMediaItem
    ? full.item_list?.find((i) => i.type === MessageItemType.TEXT && i.ref_msg?.message_item && i.ref_msg.message_item)?.ref_msg?.message_item
    : undefined;
  const mediaDownloadStart = Date.now();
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
  const mediaDownloadMs = Date.now() - mediaDownloadStart;
  return { mediaOpts, mainMediaItem, refMediaItem, mediaDownloadMs };
}
`;

const WEIXIN_INBOUND_FIXTURE = `
const MessageItemType = { TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
const getMediaLabel = (type) => ({ 2: '[图片]', 3: '[语音]', 4: '[文件]', 5: '[视频]' }[type] || '[媒体]');
const isMediaItem = (item) => item.type >= 2 && item.type <= 5;
const applyInlineQuoteContext = () => {};
function bodyFromItemList(itemList?: MessageItem[]): string {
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
}
function weixinMessageToMsgContext(msg, accountId, opts) {
  const from_user_id = msg.from_user_id ?? "";
  const ctx = {
    Body: bodyFromItemList(msg.item_list),
    From: from_user_id,
    To: from_user_id,
    AccountId: accountId,
  };
  if (opts?.decryptedPicPath) {
    ctx.MediaPath = opts.decryptedPicPath;
    ctx.MediaType = "image/*";
  }
  if (opts?.decryptedFilePath) {
    ctx.MediaPath = opts.decryptedFilePath;
    ctx.MediaType = opts.fileMediaType;
  }
  if (opts?.referencedMedia && ctx.MediaPath) {
    ctx.MediaPaths = [ctx.MediaPath];
    ctx.MediaTypes = [ctx.MediaType ?? "application/octet-stream"];
    delete ctx.MediaPath;
    delete ctx.MediaType;
  }

  applyInlineQuoteContext(ctx, msg);
  return ctx;
}
`;

const WECOM_MEDIA_TYPES_FIXTURE = `
function buildMedia(mediaList) {
    const mediaPaths = mediaList.length > 0 ? mediaList.map((m) => m.path) : undefined;
    const mediaTypes = mediaList.length > 0
        ? mediaList.map((m) => m.contentType).filter(Boolean)
        : undefined;
    return { MediaPaths: mediaPaths, MediaTypes: mediaTypes };
}
`;

describe('IM multi-attachment compatibility patches', () => {
  describe('Feishu post single-message merged multi-file', () => {
    function loadConvertPost() {
      const patched = patchLarkPostSource(LARK_POST_FIXTURE);
      expect(patched).not.toBeNull();
      return new Function(`${patched}; return convertPost;`)() as (
        raw: string,
        ctx: Record<string, unknown>,
      ) => { content: string; resources: Array<Record<string, string>> };
    }

    it('keeps all top-level merged files in order with original filenames and non-empty content', () => {
      const convertPost = loadConvertPost();
      const result = convertPost(
        JSON.stringify({
          content_v2: [],
          content: '',
          files: [
            { file_key: 'file_v3_pdf1', file_name: '项目报告一.pdf', is_folder: false },
            { file_key: 'file_v3_pdf2', file_name: '项目报告二.pdf', is_folder: false },
            { file_key: 'file_v3_pdf3', file_name: '项目报告三.pdf', is_folder: false },
          ],
        }),
        { messageId: 'om_merged' },
      );
      expect(result.resources).toEqual([
        { type: 'file', fileKey: 'file_v3_pdf1', fileName: '项目报告一.pdf' },
        { type: 'file', fileKey: 'file_v3_pdf2', fileName: '项目报告二.pdf' },
        { type: 'file', fileKey: 'file_v3_pdf3', fileName: '项目报告三.pdf' },
      ]);
      expect(result.content).not.toBe('[rich text message]');
      expect(result.content).toContain('<file key="file_v3_pdf1" name="项目报告一.pdf"/>');
      expect(result.content).toContain('<file key="file_v3_pdf2" name="项目报告二.pdf"/>');
      expect(result.content).toContain('<file key="file_v3_pdf3" name="项目报告三.pdf"/>');
      expect(result.content.indexOf('file_v3_pdf1')).toBeLessThan(result.content.indexOf('file_v3_pdf2'));
      expect(result.content.indexOf('file_v3_pdf2')).toBeLessThan(result.content.indexOf('file_v3_pdf3'));
      expect(result.content.split('<file key=').length - 1).toBe(3);
      for (const key of ['file_v3_pdf1', 'file_v3_pdf2', 'file_v3_pdf3']) {
        expect(result.content.split(`<file key="${key}"`).length - 1).toBe(1);
      }
    });

    it('keeps mixed text, image, inline files, folders and degrades unknown nested tags readably', () => {
      const convertPost = loadConvertPost();
      const result = convertPost(
        JSON.stringify({
          zh_cn: {
            title: '交付清单',
            content_v2: [[
              { tag: 'text', text: '请看附件' },
              { tag: 'img', image_key: 'img_v3_1' },
              { tag: 'file', file_key: 'file_v3_inline', file_name: '内联.pdf' },
              { tag: 'folder', file_key: 'folder_v3_1', file_name: '资料夹' },
              { tag: 'card', text: '嵌入卡片' },
            ]],
          },
          files: [
            { file_key: 'file_v3_file1', file_name: '文件一.pdf', is_folder: false },
            // Duplicate of inline file must not be enqueued twice.
            { file_key: 'file_v3_inline', file_name: '内联.pdf', is_folder: false },
            { file_key: 'file_v3_file2', file_name: '文件二.pdf', is_folder: false },
          ],
        }),
        { messageId: 'om_mixed' },
      );
      expect(result.resources).toEqual([
        { type: 'image', fileKey: 'img_v3_1' },
        { type: 'file', fileKey: 'file_v3_inline', fileName: '内联.pdf' },
        { type: 'file', fileKey: 'file_v3_file1', fileName: '文件一.pdf' },
        { type: 'file', fileKey: 'file_v3_file2', fileName: '文件二.pdf' },
      ]);
      expect(result.content).toContain('请看附件');
      expect(result.content).toContain('![image](img_v3_1)');
      expect(result.content).toContain('[文件夹: 资料夹]');
      expect(result.content).toContain('[不支持的富文本元素: card] 嵌入卡片');
      expect(result.content).not.toBe('[rich text message]');
      expect(result.content.split('<file key=').length - 1).toBe(3);
      expect(result.content.split('<file key="file_v3_inline"').length - 1).toBe(1);
      expect(result.content.split('[文件夹: 资料夹]').length - 1).toBe(1);
    });

    it('handles media tags with file names and readable folder/missing-key notices', () => {
      const convertPost = loadConvertPost();
      const result = convertPost(
        JSON.stringify({
          content: [[
            { tag: 'media', file_key: 'file_v3_media', file_name: '视频.mp4' },
            { tag: 'file', file_name: '无键文件.pdf' },
          ]],
          files: [
            { file_key: 'folder_v3_docs', file_name: '附件目录', is_folder: true },
            { file_name: '缺键附件.zip', is_folder: false },
          ],
        }),
        { messageId: 'om_media' },
      );
      expect(result.resources).toEqual([
        { type: 'file', fileKey: 'file_v3_media', fileName: '视频.mp4' },
      ]);
      expect(result.content).toContain('<file key="file_v3_media" name="视频.mp4"/>');
      expect(result.content).toContain('[文件: 无键文件.pdf]');
      expect(result.content).toContain('[文件夹: 附件目录]');
      expect(result.content).toContain('[附件: 缺键附件.zip]');
      expect(result.content.split('<file key="file_v3_media"').length - 1).toBe(1);
      expect(result.content.split('[文件夹: 附件目录]').length - 1).toBe(1);
      expect(result.content.split('[附件: 缺键附件.zip]').length - 1).toBe(1);
    });

    it('substitutes each merged-file marker exactly once without false failure notices', () => {
      const patchedPost = patchLarkPostSource(LARK_POST_FIXTURE);
      const patchedEnrich = patchLarkEnrichSubstitutionSource(LARK_ENRICH_FIXTURE);
      expect(patchedPost).not.toBeNull();
      expect(patchedEnrich).not.toBeNull();
      const { convertPost, substituteMediaPaths } = new Function(
        `${patchedPost}\n${patchedEnrich}\nreturn { convertPost, substituteMediaPaths };`,
      )() as {
        convertPost: (
          raw: string,
          ctx: Record<string, unknown>,
        ) => { content: string; resources: Array<Record<string, string>> };
        substituteMediaPaths: (
          content: string,
          mediaList: Array<Record<string, string>>,
        ) => string;
      };
      const converted = convertPost(
        JSON.stringify({
          content_v2: [],
          content: '',
          files: [
            { file_key: 'file_v3_pdf1', file_name: '项目报告一.pdf', is_folder: false },
            { file_key: 'file_v3_pdf2', file_name: '部门/项目报告二.pdf', is_folder: false },
            { file_key: 'file_v3_pdf3', file_name: '项目报告三.pdf', is_folder: false },
          ],
        }),
        { messageId: 'om_chain' },
      );
      expect(converted.content.split('<file key=').length - 1).toBe(3);
      expect(converted.content.match(/<file key="[^"]*"/g)?.length).toBe(3);
      const mediaList = converted.resources.map((resource, index) => ({
        fileKey: resource.fileKey,
        path: `/tmp/saved-${index + 1}`,
        resourceType: 'file',
      }));
      const rendered = substituteMediaPaths(converted.content, mediaList);
      expect(rendered).not.toContain('[附件下载失败:');
      expect(rendered).not.toContain('<file key=');
      expect(rendered.split('[File: /tmp/saved-').length - 1).toBe(3);
      expect(rendered).toContain('[File: /tmp/saved-1]');
      expect(rendered).toContain('[File: /tmp/saved-2]');
      expect(rendered).toContain('[File: /tmp/saved-3]');
    });
  });

  describe('Feishu merge_forward resources and failure degradation', () => {
    it('collects sub-message resources with each owning messageId and degrades conversion failures', async () => {
      const patched = patchLarkMergeForwardSource(LARK_MERGE_FORWARD_FIXTURE);
      expect(patched).not.toBeNull();
      const convertMergeForward = new Function(`${patched}; return convertMergeForward;`)() as (
        raw: string,
        ctx: Record<string, unknown>,
      ) => Promise<{ content: string; resources: Array<Record<string, string>> }>;
      const items = [
        {
          message_id: 'om_sub_1',
          upper_message_id: 'om_root',
          msg_type: 'file',
          create_time: '2',
          sender: { id: 'u1' },
          body: { content: '{}' },
        },
        {
          message_id: 'om_sub_2',
          upper_message_id: 'om_root',
          msg_type: 'post',
          create_time: '1',
          sender: { id: 'u2' },
          body: { content: '{}' },
        },
        {
          message_id: 'om_sub_3',
          upper_message_id: 'om_root',
          msg_type: 'image',
          create_time: '3',
          sender: { id: 'u3' },
          body: { content: '{}' },
        },
      ];
      const convertMessageContent = async (_raw: string, msgType: string) => {
        if (msgType === 'file') {
          return {
            content: '<file key="fk1"/>',
            resources: [{ type: 'file', fileKey: 'fk1', fileName: '报告一.pdf' }],
          };
        }
        if (msgType === 'post') {
          return {
            content: '转发图片 ![image](img1)',
            resources: [{ type: 'image', fileKey: 'img1' }],
          };
        }
        throw new Error('unsupported sub-message');
      };
      const result = await convertMergeForward('{}', {
        accountId: 'acc',
        messageId: 'om_root',
        resolveUserName: (id: string) => id,
        batchResolveNames: async () => {},
        fetchSubMessages: async () => items,
        convertMessageContent,
      });
      expect(result.resources).toEqual([
        { type: 'image', fileKey: 'img1', messageId: 'om_sub_2' },
        { type: 'file', fileKey: 'fk1', fileName: '报告一.pdf', messageId: 'om_sub_1' },
      ]);
      expect(result.content).toContain('[不支持的转发消息: image]');
    });
  });

  describe('Feishu media resolver and unresolved marker substitution', () => {
    it('downloads with per-resource messageId and preserves filename and concrete contentType', async () => {
      const patched = patchLarkMediaResolverSource(LARK_MEDIA_RESOLVER_FIXTURE);
      expect(patched).not.toBeNull();
      const state = {
        downloadCalls: [] as Array<Record<string, unknown>>,
        savedCalls: [] as unknown[][],
        downloadResult: (params: Record<string, string>) =>
          params.fileKey === 'fk_sub'
            ? { buffer: Buffer.from('b'), contentType: undefined, fileName: '' }
            : { buffer: Buffer.from('a'), contentType: 'application/pdf', fileName: '项目报告.pdf' },
      };
      const downloadResources = new Function(
        '__testState',
        `${patched}; return downloadResources;`,
      )(state) as (params: Record<string, unknown>) => Promise<Array<Record<string, string>>>;
      const out = await downloadResources({
        cfg: {},
        messageId: 'om_root',
        accountId: 'acc',
        resources: [
          { type: 'file', fileKey: 'fk_main' },
          { type: 'file', fileKey: 'fk_sub', messageId: 'om_sub', fileName: '转发.pdf' },
        ],
      });
      expect(state.downloadCalls.map((call) => [call.fileKey, call.messageId])).toEqual([
        ['fk_main', 'om_root'],
        ['fk_sub', 'om_sub'],
      ]);
      expect(state.savedCalls[0]?.[4]).toBe('项目报告.pdf');
      expect(state.savedCalls[1]?.[4]).toBe('转发.pdf');
      expect(out[0]).toMatchObject({ contentType: 'application/pdf', fileName: '项目报告.pdf' });
      expect(out[1]).toMatchObject({ contentType: 'image/png', fileName: '转发.pdf' });
    });

    it('replaces unresolved resource markers with readable failure notices', () => {
      const patched = patchLarkEnrichSubstitutionSource(LARK_ENRICH_FIXTURE);
      expect(patched).not.toBeNull();
      const substituteMediaPaths = new Function(`${patched}; return substituteMediaPaths;`)() as (
        content: string,
        mediaList: unknown[],
      ) => string;
      const result = substituteMediaPaths(
        '正文\n<file key="missing" name="丢失.pdf"/>\n<video key="v1"/>\n<audio key="a1"/>\n<sticker key="s1"/>',
        [],
      );
      expect(result).toContain('[附件下载失败: missing]');
      expect(result).toContain('[视频下载失败: v1]');
      expect(result).toContain('[音频下载失败: a1]');
      expect(result).toContain('[贴图下载失败: s1]');
      // Matched media still uses upstream substitution.
      expect(substituteMediaPaths('<file key="fk1"/>', [{ fileKey: 'fk1', path: '/tmp/a.pdf', resourceType: 'file' }])).toBe(
        '[File: /tmp/a.pdf]',
      );
    });
  });

  describe('Weixin multi-media item_list', () => {
    function loadRunProcess() {
      const patched = patchWeixinMultiMediaSource(WEIXIN_PROCESS_FIXTURE, 'processMessage');
      expect(patched).not.toBeNull();
      return (state: Record<string, unknown>, full: Record<string, unknown>, deps: Record<string, unknown>) =>
        new Function('__testState', `${patched}; return runProcess;`)(state)(full, deps) as {
          mediaOpts: Record<string, unknown>;
        };
    }

    it('downloads every downloadable item in original order and keeps all paths, types and filenames', async () => {
      const runProcess = loadRunProcess();
      const downloadedItems: string[] = [];
      const state = {
        download: async (item: { type: number; file_item?: { file_name?: string }; image_item?: { media?: unknown } }, _opts: { label: string; mediaSubdir: string }) => {
          if (item.type === 4) {
            downloadedItems.push(item.file_item?.file_name ?? '');
            return {
              decryptedFilePath: '/tmp/' + item.file_item?.file_name,
              fileMediaType: 'application/pdf',
            };
          }
          downloadedItems.push('image');
          return { decryptedPicPath: '/tmp/pic.png' };
        },
      };
      const full = {
        item_list: [
          { type: 1, text_item: { text: '请看' } },
          { type: 4, file_item: { file_name: '报告一.pdf', media: { encrypt_query_param: 'q1' } } },
          { type: 2, image_item: { media: { encrypt_query_param: 'q2' } } },
          { type: 4, file_item: { file_name: '报告二.pdf', media: { encrypt_query_param: 'q3' } } },
          { type: 4, file_item: { file_name: '报告三.pdf', media: { encrypt_query_param: 'q4' } } },
        ],
      };
      const deps = { cdnBaseUrl: 'https://cdn', accountId: 'acc', log: () => {}, errLog: () => {}, channelRuntime: { media: { saveMediaBuffer: async () => ({ path: '' }) } } };
      const { mediaOpts } = await runProcess(state, full, deps);
      expect(downloadedItems).toEqual(['报告一.pdf', 'image', '报告二.pdf', '报告三.pdf']);
      expect(mediaOpts.mediaList).toEqual([
        { path: '/tmp/报告一.pdf', contentType: 'application/pdf', fileName: '报告一.pdf' },
        { path: '/tmp/pic.png', contentType: 'image/*' },
        { path: '/tmp/报告二.pdf', contentType: 'application/pdf', fileName: '报告二.pdf' },
        { path: '/tmp/报告三.pdf', contentType: 'application/pdf', fileName: '报告三.pdf' },
      ]);
      // Legacy single-media fields still populated for the priority main item (image).
      expect(mediaOpts.decryptedPicPath).toBe('/tmp/pic.png');
    });

    it('assembles ordered MediaPaths/MediaTypes and keeps all media labels in Body', () => {
      const patched = patchWeixinMultiMediaSource(WEIXIN_INBOUND_FIXTURE, 'inbound');
      expect(patched).not.toBeNull();
      // The upstream file is TypeScript; production strips types in the load hook.
      const executable = String(patched)
        .replace(
          'function bodyFromItemList(itemList?: MessageItem[]): string',
          'function bodyFromItemList(itemList)',
        )
        .replace('const bodyParts: string[] = [];', 'const bodyParts = [];');
      const { bodyFromItemList, weixinMessageToMsgContext } = new Function(
        `${executable}; return { bodyFromItemList, weixinMessageToMsgContext };`,
      )() as {
        bodyFromItemList: (items: unknown[]) => string;
        weixinMessageToMsgContext: (
          msg: Record<string, unknown>,
          accountId: string,
          opts: Record<string, unknown>,
        ) => Record<string, unknown>;
      };
      const msg = {
        from_user_id: 'wx-user',
        item_list: [
          { type: 1, text_item: { text: '请看这几份' } },
          { type: 4, file_item: { file_name: '报告一.pdf' } },
          { type: 2, image_item: {} },
          { type: 4, file_item: { file_name: '报告二.pdf' } },
        ],
      };
      expect(bodyFromItemList(msg.item_list)).toBe('请看这几份\n[文件] 报告一.pdf\n[图片]\n[文件] 报告二.pdf');
      const ctx = weixinMessageToMsgContext(msg, 'acc', {
        decryptedFilePath: '/tmp/report-1.pdf',
        fileMediaType: 'application/pdf',
        mediaList: [
          { path: '/tmp/report-1.pdf', contentType: 'application/pdf', fileName: '报告一.pdf' },
          { path: '/tmp/pic.png', contentType: 'image/*' },
          { path: '/tmp/report-2.pdf', contentType: 'application/pdf', fileName: '报告二.pdf' },
        ],
      });
      expect(ctx.MediaPaths).toEqual(['/tmp/report-1.pdf', '/tmp/pic.png', '/tmp/report-2.pdf']);
      expect(ctx.MediaTypes).toEqual(['application/pdf', 'image/*', 'application/pdf']);
      expect(ctx.MediaPath).toBeUndefined();
      expect(ctx.MediaType).toBeUndefined();
      expect(String(ctx.Body)).toContain('报告二.pdf');
    });
  });

  describe('WeCom media type alignment', () => {
    it('keeps MediaTypes index-aligned with MediaPaths when a content type is missing', () => {
      const patched = patchWecomMediaTypesSource(WECOM_MEDIA_TYPES_FIXTURE);
      expect(patched).not.toBeNull();
      const buildMedia = new Function(`${patched}; return buildMedia;`)() as (
        mediaList: Array<{ path: string; contentType?: string }>,
      ) => { MediaPaths: string[]; MediaTypes: string[] };
      expect(
        buildMedia([
          { path: '/tmp/a', contentType: undefined },
          { path: '/tmp/b', contentType: 'image/png' },
        ]),
      ).toEqual({
        MediaPaths: ['/tmp/a', '/tmp/b'],
        MediaTypes: ['application/octet-stream', 'image/png'],
      });
    });
  });
});
