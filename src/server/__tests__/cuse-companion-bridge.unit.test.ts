import { describe, expect, it, vi } from 'vitest';
import {
  detectCuseInvocation,
  ExternalCuseBridgeTracker,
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

  it('rejects non-command mentions (excuse / grep / echo / git commit) and handles global flags + PowerShell call operator', () => {
    // False-positive guard (P1-3)
    expect(detectCuseInvocation('Bash', { command: 'echo "excuse status"' })).toBeNull();
    expect(detectCuseInvocation('Bash', { command: 'git commit -m "excuse reasons"' })).toBeNull();
    expect(detectCuseInvocation('Bash', { command: 'grep cuse notes' })).toBeNull();
    expect(detectCuseInvocation('Bash', { command: 'cat cuse.md' })).toBeNull();
    expect(detectCuseInvocation('Bash', { command: 'echo "cuse screenshot" && git status' })).toBeNull();

    // Global flags before subcommand + PowerShell `&` call operator (P1-3)
    expect(
      detectCuseInvocation('Bash', { command: 'cuse.exe --json screenshot' }),
    ).toEqual({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'cuse --format json --timeout 5000 screenshot --out C:\\temp\\a.png',
      }),
    ).toEqual({ subcommand: 'screenshot', isCapture: true, prePhase: 'capture_start' });

    expect(
      detectCuseInvocation('Bash', {
        command: '& "C:\\Users\\alice\\.agenteam\\skills\\cuse\\bin\\cuse.exe" click 10 20',
      }),
    ).toEqual({ subcommand: 'click', isCapture: false, prePhase: 'acting' });

    expect(
      detectCuseInvocation('Bash', {
        command: 'cd /tmp && cuse.exe --json windows',
      }),
    ).toEqual({ subcommand: 'windows', isCapture: false, prePhase: 'observing' });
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

  it('denies external permission_request fail-closed when host is emergency-stopped (P1-2)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    const fetchStopped = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, allowed: false, emergencyStopped: true }),
        { status: 200 },
      ),
    );
    const onDeny = vi.fn();
    const onAllow = vi.fn();

    const handled = await tracker.gatePermissionRequest({
      toolUseId: 'ext-perm-1',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe click 10 20' },
      onDeny,
      onAllow,
      deps: { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} },
    });

    expect(handled).toBe(true);
    expect(onDeny).toHaveBeenCalledTimes(1);
    expect(onDeny.mock.calls[0][0]).toContain('急停');
    expect(onAllow).not.toHaveBeenCalled();
  });

  it('interrupts external auto-approved tool_use_start turn when emergency-stopped (P1-2)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    const fetchStopped = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, allowed: false, emergencyStopped: true }),
        { status: 200 },
      ),
    );
    const onBlocked = vi.fn();

    const decision = await tracker.handleToolUseStart({
      toolUseId: 'ext-bypass-1',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe click 50 60' },
      onBlocked,
      deps: { managementPort: '43123', fetchFn: fetchStopped as unknown as typeof fetch, headers: {} },
    });

    expect(decision?.blocked).toBe(true);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onBlocked.mock.calls[0][0]).toContain('急停');
  });

  it('strictly serializes pre -> post activity per toolUseId even when pre resolves slower than tool_result (P1-2)', async () => {
    const tracker = new ExternalCuseBridgeTracker();
    const receivedPhases: string[] = [];
    let releasePre!: () => void;
    const preGate = new Promise<void>((resolve) => {
      releasePre = resolve;
    });

    const fetchDelayedPre = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { phase: string };
      if (body.phase === 'capture_start') {
        await preGate;
      }
      receivedPhases.push(body.phase);
      return new Response(
        JSON.stringify({ ok: true, allowed: true, emergencyStopped: false }),
        { status: 200 },
      );
    });
    const deps = {
      managementPort: '43123',
      fetchFn: fetchDelayedPre as unknown as typeof fetch,
      headers: {},
    };

    const prePromise = tracker.handleToolUseStart({
      toolUseId: 'ext-race-1',
      toolName: 'Bash',
      toolInput: { command: 'cuse.exe --json screenshot' },
      onBlocked: vi.fn(),
      deps,
    });
    // Tool finishes immediately before the pre-tool HTTP request resolves.
    const postPromise = tracker.handleToolResult('ext-race-1', deps);

    // Yield microtasks: post MUST NOT have sent capture_end/idle yet!
    await Promise.resolve();
    await Promise.resolve();
    expect(receivedPhases).toEqual([]);

    // Release pre -> post runs only after pre settles.
    releasePre();
    await Promise.all([prePromise, postPromise]);
    expect(receivedPhases).toEqual(['capture_start', 'capture_end', 'idle']);
  });
});
