import { describe, expect, it, vi } from 'vitest';
import {
  detectCuseInvocation,
  reportCusePostToolUse,
  reportCusePreToolUse,
} from '../tools/cuse-companion-bridge';

describe('cuse-companion-bridge (ISS-038 Wave 1B-2)', () => {
  it('detects bundled cuse.exe observe, act, and screenshot commands without leaking arguments', () => {
    expect(
      detectCuseInvocation('Bash', {
        command: '"C:\\Users\\alice\\.agenteam\\skills\\cuse\\bin\\cuse.exe" windows --json',
      }),
    ).toEqual({ subcommand: 'windows', isCapture: false, prePhase: 'observing' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'cuse.exe click --x 320 --y 480',
      }),
    ).toEqual({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'cuse.exe screenshot --out C:\\temp\\screen.png',
      }),
    ).toEqual({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    expect(detectCuseInvocation('mcp__cuse__type', { text: 'secret-password' })).toEqual({
      subcommand: 'type',
      isCapture: false,
      prePhase: 'acting',
    });

    expect(detectCuseInvocation('Bash', { command: 'git status --short' })).toBeNull();
    expect(detectCuseInvocation('Read', { file_path: 'cuse.exe' })).toBeNull();
  });

  it('reports activity with zero plaintext and fails closed when host is emergency-stopped', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchOk = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return new Response(
        JSON.stringify({ ok: true, allowed: true, emergencyStopped: false }),
        { status: 200 },
      );
    });

    const okRes = await reportCusePreToolUse(
      'Bash',
      { command: 'cuse.exe type "super-secret-value"' },
      { managementPort: '43123', fetchFn: fetchOk as unknown as typeof fetch, headers: {} },
    );
    expect(okRes).toEqual({ detected: true, blocked: false, subcommand: 'type' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:43123/api/desktop-control/activity');
    expect(calls[0].body).toEqual({ phase: 'acting', toolName: 'Bash', subcommand: 'type' });
    expect(JSON.stringify(calls[0].body)).not.toContain('super-secret-value');

    // Host reports emergencyStopped -> MUST fail closed (`blocked: true`).
    const fetchStopped = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, allowed: false, emergencyStopped: true }),
        { status: 200 },
      ),
    );
    const blockedRes = await reportCusePreToolUse(
      'Bash',
      { command: 'cuse.exe click --x 10 --y 20' },
      { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} },
    );
    expect(blockedRes.detected).toBe(true);
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.reason).toContain('急停');
  });

  it('emits capture_end then idle after screenshot commands and degrades silently without host', async () => {
    const phases: string[] = [];
    const fetchCapture = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { phase: string };
      phases.push(body.phase);
      return new Response(JSON.stringify({ ok: true, allowed: true }), { status: 200 });
    });

    await reportCusePostToolUse(
      'Bash',
      { command: 'cuse.exe screenshot' },
      { managementPort: '43123', fetchFn: fetchCapture as unknown as typeof fetch, headers: {} },
    );
    expect(phases).toEqual(['capture_end', 'idle']);

    // Headless / unreachable host degrades silently without throwing or blocking.
    const fetchErr = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const degraded = await reportCusePreToolUse(
      'Bash',
      { command: 'cuse.exe windows' },
      { managementPort: '43123', fetchFn: fetchErr as unknown as typeof fetch, headers: {} },
    );
    expect(degraded).toEqual({ detected: true, blocked: false, subcommand: 'windows' });
  });
});
