import { describe, expect, it } from 'vitest';
import {
  patchChannelLifecycleSource,
  patchImMonitorAdmissionSource,
  patchInboundMediaPendingSource,
  patchWecomCliSource,
} from './plugin-compat-patches';

describe('plugin compatibility without source fingerprints', () => {
  it('keeps Lark source metadata after unrelated edits and formatting changes', () => {
    const source = `// Updated upstream build
function context(dc) {
  return { Timestamp: dc.ctx.createTime ?? Date.now(), };
}
`.replaceAll(' ', '\t').replaceAll('\n', '\r\n');
    const patched = patchChannelLifecycleSource(source, 'lark');
    expect(patched).not.toBeNull();
    const context = new Function(`${patched}; return context;`)();
    expect(context({ ctx: { createTime: 42, mentions: [{ isBot: true }] } })).toMatchObject({
      Timestamp: 42, AgenTeamSourceSentAt: 42,
      AgenTeamMentions: [{ isBot: true }], AgenTeamMentionsSelf: true,
    });
    expect(context({ ctx: {} })).toMatchObject({
      AgenTeamSourceSentAt: null, AgenTeamMentions: [], AgenTeamMentionsSelf: false,
    });
  });

  it('preserves Lark configured instructions without inventing historical timestamps', () => {
    const source = `function context(groupSystemPrompt, configuredGroupPrompt, entry) {
      return {
        ...(groupSystemPrompt ? { GroupSystemPrompt: groupSystemPrompt } : {}),
        timestamp: entry.timestamp ?? Date.now(),
      };
    }
    // unrelated upstream addition
    const version = 'next';`;
    const patched = patchChannelLifecycleSource(source, 'larkDispatch');
    expect(patched).not.toBeNull();
    const context = new Function(`${patched}; return context;`)();
    expect(context('group', 'configured', {})).toEqual({
      GroupSystemPrompt: 'group', AgenTeamConfiguredInstructions: 'configured', timestamp: null,
    });
    // Related edits remain a single operation if a required target disappears.
    expect(patchChannelLifecycleSource(source.replace('entry.timestamp', 'entry.sentAt'), 'larkDispatch')).toBeNull();
  });

  it('keeps standalone WeCom help and tool error status across source changes', () => {
    const source = `// Changed plugin build
function validate(argv) {
  const /* added upstream comment */ head = argv[0];
  if (head.startsWith('-')) throw new Error('unsupported flag');
}
const textResult = details => ({ details });
const errorResult = (message, extra) => textResult({ error: message, ...extra });
`;
    const argvPatched = patchWecomCliSource(source, 'argv');
    expect(argvPatched).not.toBeNull();
    const patched = patchWecomCliSource(argvPatched!, 'tool');
    expect(patched).not.toBeNull();
    const { validate, errorResult } = new Function(`${patched}; return { validate, errorResult };`)();
    expect(() => validate(['--help'])).not.toThrow();
    expect(() => validate(['-h'])).not.toThrow();
    expect(() => validate(['--help', '--config-dir=/other'])).toThrow('unsupported flag');
    expect(errorResult('failed', { code: 1 })).toEqual({ isError: true, details: { error: 'failed', code: 1 } });
  });

  it('emits inbound media-pending hints before Weixin, Lark, and QQ media downloads', async () => {
    const hints: Array<Record<string, unknown>> = [];
    const globals = globalThis as { __agenteamNotifyInboundMediaPending?: (opts: Record<string, unknown>) => void };
    const previous = globals.__agenteamNotifyInboundMediaPending;
    globals.__agenteamNotifyInboundMediaPending = opts => { hints.push(opts); };
    try {
      // Weixin process-message.ts
      const wxSrc = `async function run(full, mediaItem, refMediaItem) {
  if (mediaItem) {
    const label = refMediaItem ? "ref" : "inbound";
    return label;
  }
}`;
      const wxPatched = patchInboundMediaPendingSource(wxSrc, 'weixin');
      expect(wxPatched).not.toBeNull();
      const wxRun = new Function(`${wxPatched}; return run;`)();
      await wxRun({ from_user_id: 'wx-u1' }, { type: 2 }, null);

      // Weixin monitor.ts batch pre-scan (emits before processing text in same getUpdates batch,
      // and reports count > 1 when multiple media items arrive for the same user)
      const wxMonitorSrc = `function poll(resp, handled) {
      const list = resp.msgs ?? [];
      for (const full of list) { handled.push(full.message_id); }
}`;
      const wxMonitorPatched = patchInboundMediaPendingSource(wxMonitorSrc, 'weixinMonitor');
      expect(wxMonitorPatched).not.toBeNull();
      const wxMonitorRun = new Function(`${wxMonitorPatched}; return poll;`)();
      const handled: string[] = [];
      wxMonitorRun({
        msgs: [
          { message_id: 'm-text', from_user_id: 'wx-u-batch', item_list: [{ type: 1 }] },
          { message_id: 'm-img', from_user_id: 'wx-u-batch', item_list: [{ type: 2 }] },
          { message_id: 'm-img2-a', from_user_id: 'wx-u-multi', item_list: [{ type: 2 }] },
          { message_id: 'm-img2-b', from_user_id: 'wx-u-multi', item_list: [{ type: 2 }] },
          { message_id: 'm-plain', from_user_id: 'wx-u-plain', item_list: [{ type: 1 }] },
        ],
      }, handled);
      expect(handled).toEqual(['m-text', 'm-img', 'm-img2-a', 'm-img2-b', 'm-plain']);

      // Lark enrich.js
      const larkSrc = `async function resolveMedia(ctx, media_resolver_1) {
    const mediaList = await (0, media_resolver_1.downloadResources)({ resources: ctx.resources });
    return mediaList;
}`;
      const larkPatched = patchInboundMediaPendingSource(larkSrc, 'larkEnrich');
      expect(larkPatched).not.toBeNull();
      const larkRun = new Function(`${larkPatched}; return resolveMedia;`)();
      await larkRun(
        { chatId: 'oc_group1', senderId: 'ou_u2', chatType: 'group', resources: [{ fileKey: 'k1' }] },
        { downloadResources: async () => [] },
      );

      // QQ gateway.ts
      const qqSrc = `async function run(event) {
        if (event.attachments?.length) {
          const otherAttachments: string[] = [];
          return otherAttachments;
        }
}`;
      const qqPatched = patchInboundMediaPendingSource(qqSrc, 'qq');
      expect(qqPatched).not.toBeNull();
      const qqRun = new Function(
        `${qqPatched!
          .replace('otherAttachments: string[]', 'otherAttachments')}; return run;`,
      )();
      await qqRun({ type: 'group', groupOpenid: 'qq-g1', senderId: 'qq-u3', attachments: [{ url: 'https://x' }] });

      expect(hints).toEqual([
        { chatId: 'wx-u1', senderId: 'wx-u1', chatType: 'direct' },
        { chatId: 'wx-u-batch', senderId: 'wx-u-batch', chatType: 'direct' },
        { chatId: 'wx-u-multi', senderId: 'wx-u-multi', chatType: 'direct', count: 2 },
        { chatId: 'oc_group1', senderId: 'ou_u2', chatType: 'group' },
        { chatId: 'qq-g1', senderId: 'qq-u3', chatType: 'group' },
      ]);
      expect(patchInboundMediaPendingSource('function unrelated() {}', 'weixin')).toBeNull();
    } finally {
      globals.__agenteamNotifyInboundMediaPending = previous;
    }
  });

  it('patches Weixin monitor admission in both TS (() => {}) and compiled JS (() => { }) without TS syntax', () => {
    const compiledJs = `async function loop(full, opts, accountId, config, channelRuntime, baseUrl, cdnBaseUrl, token, cachedConfig, errLog, processOneMessage) {
      await processOneMessage(full, {
          accountId,
          config,
          channelRuntime,
          baseUrl,
          cdnBaseUrl,
          token,
          typingTicket: cachedConfig.typingTicket,
          log: opts.runtime?.log ?? (() => { }),
          errLog,
      });
    }`;
    const tsSrc = compiledJs.replace('(() => { })', '(() => {})');

    const patchedJs = patchImMonitorAdmissionSource(compiledJs, 'weixin');
    const patchedTs = patchImMonitorAdmissionSource(tsSrc, 'weixin');
    expect(patchedJs).not.toBeNull();
    expect(patchedTs).not.toBeNull();
    expect(patchedJs).not.toContain('as any');
    // Must parse as plain JS (no TypeScript-only syntax)
    expect(() => new Function(`${patchedJs}; return loop;`)).not.toThrow();
  });
});
