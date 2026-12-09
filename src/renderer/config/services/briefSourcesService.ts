import { invoke } from '@tauri-apps/api/core';

/**
 * Plugins > Industry Brief > 信源账号. Rust owns provider API keys (OS keychain)
 * and performs every credentialed request for the collector; a key goes
 * Renderer -> Rust once and no command returns one. See
 * specs/tech_docs/industry_brief.md (credentialed sources).
 */
export interface BriefSourceCheck {
  at: string;
  ok: boolean;
  code?: string;
  balance?: string;
}

export interface BriefSourceProvider {
  id: string;
  name: string;
  platforms: string[];
  signupUrl: string;
  connected: boolean;
  dailyBudget: number;
  usedToday: number;
  lastCheck?: BriefSourceCheck;
}

export interface BriefSourcesState {
  providers: BriefSourceProvider[];
}

export const getBriefSources = () => invoke<BriefSourcesState>('cmd_brief_sources_state');

export const connectBriefSource = (provider: string, secret: string) =>
  invoke<BriefSourcesState>('cmd_brief_sources_connect', { provider, secret });

export const testBriefSource = (provider: string) =>
  invoke<BriefSourcesState>('cmd_brief_sources_test', { provider });

export const setBriefSourceBudget = (provider: string, budget: number) =>
  invoke<BriefSourcesState>('cmd_brief_sources_set_budget', { provider, budget });

export const disconnectBriefSource = (provider: string) =>
  invoke<BriefSourcesState>('cmd_brief_sources_disconnect', { provider });
