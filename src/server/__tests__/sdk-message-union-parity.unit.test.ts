import { describe, expect, it } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { KnownSdkMessageType, KnownSdkSystemSubtype } from '../agent-session';

type SdkMessageType = SDKMessage['type'];
type SdkSystemSubtype = Extract<SDKMessage, { type: 'system' }>['subtype'];

// These aliases MUST stay `never`. If a future SDK adds a public union member,
// `Exclude` becomes non-empty and the annotated assignments below stop
// typechecking — the upgrade surface cannot silently outgrow the runtime
// sentinels in agent-session.ts.
type MissingMessageType = Exclude<SdkMessageType, KnownSdkMessageType>;
type MissingSystemSubtype = Exclude<SdkSystemSubtype, KnownSdkSystemSubtype>;

const messageTypesCovered: MissingMessageType extends never ? true : MissingMessageType = true;
const systemSubtypesCovered: MissingSystemSubtype extends never ? true : MissingSystemSubtype = true;

describe('Claude Agent SDK public union parity', () => {
  it('covers every SDKMessage type and system subtype', () => {
    expect(messageTypesCovered).toBe(true);
    expect(systemSubtypesCovered).toBe(true);
  });
});
