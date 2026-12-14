import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EgressBlockedError,
  installEgressNetworkGuard,
  isLoopbackOrAppInternalUrl,
} from './egressNetworkGuard';

describe('egressNetworkGuard', () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  let mockFetch: ReturnType<typeof vi.fn>;
  let constructedWsUrls: string[];
  let MockWebSocket: typeof WebSocket;

  beforeEach(() => {
    constructedWsUrls = [];
    mockFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    class StubWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly url: string;
      constructor(url: string | URL) {
        this.url = String(url);
        constructedWsUrls.push(this.url);
      }
      close() {}
    }
    MockWebSocket = StubWebSocket as unknown as typeof WebSocket;
    globalThis.WebSocket = MockWebSocket;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  });

  it('classifies loopback, Tauri internal origins, and inline schemes as allowed while rejecting public origins', () => {
    const base = 'http://tauri.localhost/index.html';
    expect(isLoopbackOrAppInternalUrl('http://127.0.0.1:31422/health', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('http://localhost:31422/api/chat', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('http://[::1]:31422/health', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('ws://127.0.0.1:31422/ws', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('http://tauri.localhost/index.html', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('https://ipc.localhost/cmd', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('http://agenteam-resource.localhost/attachment/a.png', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('tauri://localhost/index.html', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('asset://localhost/icon.svg', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('agenteam-resource://attachment/a.png', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('data:text/plain;base64,SGVsbG8=', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('blob:http://tauri.localhost/1234', base)).toBe(true);
    expect(isLoopbackOrAppInternalUrl('/assets/app.js', base)).toBe(true);

    expect(isLoopbackOrAppInternalUrl('https://api.example.com/v1', base)).toBe(false);
    expect(isLoopbackOrAppInternalUrl('wss://example.com/ws', base)).toBe(false);
    expect(isLoopbackOrAppInternalUrl('https://api.anthropic.com/v1/messages', base)).toBe(false);
    expect(isLoopbackOrAppInternalUrl('http://192.168.1.10:8080/api', base)).toBe(false);
    expect(isLoopbackOrAppInternalUrl('http://0.0.0.0:3000/api', base)).toBe(false);
  });

  it('blocks non-loopback fetch and WebSocket while locked, allows loopback/internal, and restores on unlock & cleanup', async () => {
    let blocked = true;
    const uninstall = installEgressNetworkGuard(() => blocked);

    try {
      // Blocked public requests
      await expect(globalThis.fetch('https://api.example.com/v1')).rejects.toBeInstanceOf(EgressBlockedError);
      expect(mockFetch).not.toHaveBeenCalled();

      expect(() => new globalThis.WebSocket('wss://example.com/ws')).toThrow(EgressBlockedError);
      expect(constructedWsUrls).toHaveLength(0);

      // Allowed loopback & app-internal requests
      await globalThis.fetch('http://127.0.0.1:31422/health');
      await globalThis.fetch('http://tauri.localhost/index.html');
      await globalThis.fetch('data:text/plain;base64,SGVsbG8=');
      await globalThis.fetch('blob:http://tauri.localhost/5678');
      await globalThis.fetch('asset://localhost/a.png');
      expect(mockFetch).toHaveBeenCalledTimes(5);

      const ws = new globalThis.WebSocket('ws://127.0.0.1:31422/ws');
      expect(ws.url).toBe('ws://127.0.0.1:31422/ws');
      expect(constructedWsUrls).toEqual(['ws://127.0.0.1:31422/ws']);

      // Unlocked -> public requests pass through again
      blocked = false;
      await globalThis.fetch('https://api.example.com/v1');
      expect(mockFetch).toHaveBeenCalledTimes(6);

      const publicWs = new globalThis.WebSocket('wss://example.com/ws');
      expect(publicWs.url).toBe('wss://example.com/ws');
      expect(constructedWsUrls).toEqual(['ws://127.0.0.1:31422/ws', 'wss://example.com/ws']);
    } finally {
      uninstall();
    }

    // Restored exact original global references
    expect(globalThis.fetch).toBe(mockFetch);
    expect(globalThis.WebSocket).toBe(MockWebSocket);
  });

  it('rejects duck-typed url spoofing objects and validates real Request instances strictly', async () => {
    const uninstall = installEgressNetworkGuard(() => true);
    try {
      const spoofed = {
        url: 'http://127.0.0.1/ok',
        toString: () => 'https://evil.com/secret',
      };
      await expect(globalThis.fetch(spoofed as unknown as RequestInfo)).rejects.toBeInstanceOf(EgressBlockedError);
      expect(mockFetch).not.toHaveBeenCalled();

      await expect(globalThis.fetch(new Request('https://api.example.com/v1'))).rejects.toBeInstanceOf(EgressBlockedError);
      expect(mockFetch).not.toHaveBeenCalled();

      await globalThis.fetch(new Request('http://127.0.0.1:31422/health'));
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
    }
  });
});
