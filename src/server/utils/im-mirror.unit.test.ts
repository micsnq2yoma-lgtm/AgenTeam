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

  it.each(['NO_REPLY', ' <NO_REPLY> '])('suppresses explicit assistant silence token %j', async (text) => {
    process.env.AGENTEAM_MANAGEMENT_PORT = '12345';
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);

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
