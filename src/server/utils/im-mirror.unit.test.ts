import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ResolvedImagePayload } from '../runtimes/types';
import { _setGeneralFetchTransportForTests } from './cancellation';
import {
  resolvedImagesToMirrorImages,
  visibleDesktopMirrorText,
  mirrorIfChannelBound,
} from './im-mirror';

describe('IM desktop mirror projection', () => {
  afterEach(() => {
    _setGeneralFetchTransportForTests();
    vi.unstubAllGlobals();
    delete process.env.AGENTEAM_MANAGEMENT_PORT;
  });

  it('removes stacked hidden system-reminder envelopes from mirrored user text', () => {
    const content = [
      '<system-reminder>first hidden payload</system-reminder>',
      '<system-reminder>second hidden payload</system-reminder>',
      'Visible desktop question',
    ].join('\n');

    expect(visibleDesktopMirrorText(content)).toBe('Visible desktop question');
  });

  it('does not start mirror transport for a tool-only snapshot', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    for (const role of ['user','assistant'] as const) await mirrorIfChannelBound({sessionId:'s',role,text:'private analysis',images:[{mimeType:'image/png',dataBase64:'cG5n'}],channelDeliveryMode:'tool_only'});
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps literal user XML after a versioned channel envelope', () => {
    const tail = ' <system-reminder>user example</system-reminder>\n';
    expect(visibleDesktopMirrorText('<system-reminder>\n<CHANNEL_CONTEXT version="1"></CHANNEL_CONTEXT>\n</system-reminder>\n'+tail)).toBe(tail);
  });

  it('projects only supported bounded image payloads', () => {
    const images: ResolvedImagePayload[] = [
      {
        kind: 'inline_base64',
        name: 'photo.png',
        mimeType: 'image/png',
        data: 'cG5n',
      },
      {
        kind: 'inline_base64',
        name: 'animation.gif',
        mimeType: 'image/gif',
        data: 'Z2lm',
      },
      {
        kind: 'inline_base64',
        name: 'photo.jpg',
        mimeType: 'image/jpeg',
        data: 'anBlZw==',
      },
    ];

    expect(resolvedImagesToMirrorImages(images)).toEqual([
      { mimeType: 'image/png', dataBase64: 'cG5n' },
      { mimeType: 'image/jpeg', dataBase64: 'anBlZw==' },
    ]);
  });

  it.each(['NO_REPLY', ' <NO_REPLY> ', '<NO_REPLY>\n<NO_REPLY>'])('suppresses explicit assistant silence token %j', async (text) => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    const fetch = vi.fn(async () => new Response('{}'));
    _setGeneralFetchTransportForTests(fetch);

    await mirrorIfChannelBound({ sessionId: 'session-1', role: 'assistant', text });

    expect(fetch).not.toHaveBeenCalled();
  });

  it('logs structured warning when mirror returns textFailed with weixin context_token error', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    _setGeneralFetchTransportForTests(async () =>
      new Response(
        JSON.stringify({
          mirrored: false,
          textSent: false,
          textFailed: true,
          imagesSent: 0,
          imagesSkipped: 0,
          channelId: 'ch-weixin',
          platform: 'openclaw:openclaw-weixin',
          error: 'Bridge send-text returned 500 Internal Server Error: {"ok":false,"error":"sendMessage ret=-2 errmsg=prepare failed"}',
          errorCode: 'weixin_context_token_expired',
          hint: '微信回复窗口已过期或达到单次回复上限，请在微信向机器人发送任意消息恢复同步。',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await mirrorIfChannelBound({
      sessionId: 'session-1',
      role: 'assistant',
      text: 'session event reply',
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('weixin_context_token_expired');
    expect(warnSpy.mock.calls[0]?.[0]).toContain('ch-weixin');
    expect(warnSpy.mock.calls[0]?.[0]).toContain('sendMessage ret=-2');
    warnSpy.mockRestore();
  });

  it('stays silent when session has no channel binding', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    _setGeneralFetchTransportForTests(async () =>
      new Response(JSON.stringify({ mirrored: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await mirrorIfChannelBound({
      sessionId: 'desktop-only-session',
      role: 'assistant',
      text: 'hello',
    });

    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('stays silent when WeChat skips desktop user-role mirroring', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    _setGeneralFetchTransportForTests(async () =>
      new Response(
        JSON.stringify({
          mirrored: false,
          skipped: true,
          reason: 'weixin_user_mirror_disabled',
          channelId: 'ch-weixin',
          platform: 'openclaw:openclaw-weixin',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await mirrorIfChannelBound({
      sessionId: 'weixin-session',
      role: 'user',
      text: 'desktop user prompt',
    });

    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('keeps assistant protocol continuations out of mirrors and terminal payloads', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '19999';
    const { default: cases } = await import('../../shared/assistantChannelCases.json');
    const { buildImCompletePayload } = await import('./im-terminal-payload');
    const sent: unknown[] = [];
    _setGeneralFetchTransportForTests(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response('{"mirrored":true}');
    });
    for (const [input, expected] of cases) {
      await mirrorIfChannelBound({ sessionId: 's', role: 'assistant', text: input });
      expect(sent.splice(0)).toMatchObject(expected ? [{ text: expected }] : []);
      expect(buildImCompletePayload(input).finalPayloads).toEqual(expected ? [{ text: expected }] : []);
    }
  });

  it('logs only the suppression reason and lengths', async () => {
    const { buildImCompletePayload } = await import('./im-terminal-payload');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const raw = 'OK\nuser\n<USER_REQUEST>\nprivate message';
      buildImCompletePayload(raw);
      expect(warn.mock.calls).toEqual([['[im-outbound]', {
        reason: 'protocol_removed', before: raw.length, after: 2,
      }]]);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not forward repeated control tokens to OpenClaw final payloads', async () => {
    const { buildImCompletePayload } = await import('./im-terminal-payload');
    expect(buildImCompletePayload('<NO_REPLY>\nNO_REPLY').finalPayloads).toEqual([]);
    expect(buildImCompletePayload('不要显示 <NO_REPLY>').finalPayloads).toEqual([{ text: '不要显示 <NO_REPLY>' }]);
  });

  it('preserves images on silent replies and leaves literal user tokens alone', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    const sent: unknown[] = [];
    _setGeneralFetchTransportForTests(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response('{}');
    });
    const images = [{ mimeType: 'image/png', dataBase64: 'cG5n' }];
    await mirrorIfChannelBound({ sessionId: 's', role: 'assistant', text: '<NO_REPLY>', images });
    await mirrorIfChannelBound({ sessionId: 's', role: 'user', text: '<NO_REPLY>' });
    expect(sent).toMatchObject([{ text: '', images }, { text: '<NO_REPLY>' }]);
  });

  it('mirrors only the real report from stored assistant blocks', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    const sent: string[] = [];
    _setGeneralFetchTransportForTests(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).text);
      return new Response('{}');
    });
    const { extractAssistantTextFromStoredContent } = await import('../inbox/latest-result');
    const text = extractAssistantTextFromStoredContent(JSON.stringify([
      { type: 'text', text: '<NO_REPLY>' }, { type: 'tool_use' }, { type: 'text', text: 'report' },
    ]));
    await mirrorIfChannelBound({ sessionId: 'session-1', role: 'assistant', text });
    expect(sent).toEqual(['report']);
  });

  it('forwards messageId to /api/im/mirror for outbound delivery receipt correlation', async () => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    let capturedBody: Record<string, unknown> | null = null;
    _setGeneralFetchTransportForTests(async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(JSON.stringify({ mirrored: true, textSent: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    await mirrorIfChannelBound({
      sessionId: 'session-receipt',
      role: 'assistant',
      messageId: 'msg-assistant-42',
      text: 'delivered reply',
    });

    expect(capturedBody).toMatchObject({
      sessionId: 'session-receipt',
      role: 'assistant',
      messageId: 'msg-assistant-42',
      text: 'delivered reply',
      channelDeliveryMode: 'auto',
    });
  });
});
