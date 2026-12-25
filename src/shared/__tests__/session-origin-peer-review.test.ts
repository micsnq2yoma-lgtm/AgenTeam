import { describe, expect, it } from 'vitest';
import messageDetails from '../session-transcript-message-details.json';
import {
  isOriginSurface,
  isPeerReviewOrigin,
  normalizeSessionOrigin,
} from '../session-origin';

describe('peer_review shared origin & transcript whitelist', () => {
  it('registers peer_review in OriginSurface and detects it via isPeerReviewOrigin', () => {
    expect(isOriginSurface('peer_review')).toBe(true);
    expect(isPeerReviewOrigin({ kind: 'automation', surface: 'peer_review' })).toBe(true);
    expect(isPeerReviewOrigin({ kind: 'desktop', surface: 'launcher_input' })).toBe(false);
    expect(isPeerReviewOrigin(null)).toBe(false);
    expect(
      normalizeSessionOrigin({ kind: 'automation', surface: 'peer_review' }),
    ).toEqual({ kind: 'automation', surface: 'peer_review' });
  });

  it('registers peerReviewCard in shared session-transcript-message-details.json', () => {
    expect(Object.prototype.hasOwnProperty.call(messageDetails, 'peerReviewCard')).toBe(true);
  });
});
