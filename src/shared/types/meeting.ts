/**
 * Shared Agent Meeting domain types (Session-backed group chat).
 *
 * A meeting is a Product Session with `sessionKind: 'meeting'`.
 * User messages, dispatch statuses, and returned `send.result` replies are
 * stored in the meeting Session's V2 transcript via `SessionMessage.meetingMeta`.
 */

export type MeetingSessionKind = 'meeting';

export type MeetingMentionTarget =
  | {
      kind: 'all_leaders';
      displayName?: string;
    }
  | {
      kind: 'assistant';
      displayName?: string;
    }
  | {
      kind: 'employee';
      employeeId: string;
      displayName: string;
      teamAgentId?: string;
      teamName?: string;
    }
  | {
      kind: 'session';
      sessionId: string;
      displayName: string;
      teamAgentId?: string;
      teamName?: string;
    };

export type MeetingDispatchStatus =
  | 'queued'
  | 'replied'
  | 'failed'
  | 'unconfirmed';

export type MeetingSpeakerType = 'employee' | 'session' | 'assistant';

export interface MeetingDispatchRecord {
  /** Pre-allocated request event ID correlated with `send.result.requestEventId`. */
  requestEventId: string;
  targetType: 'employee' | 'session';
  employeeId?: string;
  teamAgentId?: string;
  teamName?: string;
  displayName: string;
  /** Resolved concrete Product Session ID at dispatch time. Absent if resolution failed before send. */
  targetSessionId?: string;
  status: MeetingDispatchStatus;
  errorCode?: string;
  errorMessage?: string;
  replyMessageId?: string;
  updatedAt: string;
}

export interface MeetingUserMessageMeta {
  kind: 'user-message';
  clientRequestId: string;
  mentionedAssistant?: boolean;
  mentionedAllLeaders?: boolean;
  dispatches: MeetingDispatchRecord[];
}

export interface MeetingAgentReplyMeta {
  kind: 'agent-reply';
  speakerType: 'employee' | 'session';
  employeeId?: string;
  teamAgentId?: string;
  teamName?: string;
  speakerName: string;
  sourceSessionId: string;
  requestEventId?: string;
  inReplyToMessageId?: string;
  eventId: string;
  status: 'ok' | 'error';
  errorCode?: string;
}

export interface MeetingAssistantReplyMeta {
  kind: 'assistant-reply';
  inReplyToMessageId?: string;
}

export type MeetingMessageMeta =
  | MeetingUserMessageMeta
  | MeetingAgentReplyMeta
  | MeetingAssistantReplyMeta;

export interface MeetingEnsureResponse {
  sessionId: string;
  workspacePath: string;
  title: string;
  created: boolean;
}

import type { ModelAliases } from '../config-types';

export interface MeetingProviderEnv {
  providerId?: string;
  providerName?: string;
  baseUrl?: string;
  apiKey?: string;
  authType?: 'auth_token' | 'api_key' | 'both' | 'auth_token_clear_api_key';
  apiProtocol?: 'anthropic' | 'openai';
  maxOutputTokens?: number;
  maxOutputTokensParamName?: 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens';
  upstreamFormat?: 'chat_completions' | 'responses';
  modelAliases?: ModelAliases;
  orgSlug?: string;
}

export interface MeetingImage {
  id: string;
  name: string;
  mimeType: string;
  data: string;
}

export interface MeetingSendRequest {
  images?: MeetingImage[];
  clientRequestId: string;
  text: string;
  mentions: MeetingMentionTarget[];
  /** Optional provider/model/env override for the meeting assistant (公公) turn. */
  providerId?: string;
  model?: string;
  providerEnv?: MeetingProviderEnv | 'subscription';
  reasoningEffort?: string;
}

export interface MeetingSendResponse {
  ok: boolean;
  messageId?: string;
  deduplicated?: boolean;
  dispatches: MeetingDispatchRecord[];
  assistantTriggered: boolean;
  assistantError?: string;
  error?: string;
  code?: string;
}
