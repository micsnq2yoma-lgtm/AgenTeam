import type { MeetingImage, MeetingMentionTarget } from '../../../shared/types/meeting';

interface MeetingDraft {
  text: string;
  mentions: MeetingMentionTarget[];
  images: MeetingImage[];
}

// 112 MiB of ASCII base64 fits one full 8 × 10 MiB upload, including padding.
// The composer writes on mount and every edit, so insertion order tracks last use.
export function createMeetingDrafts(maxEntries = 32, maxImageBytes = 112 * 1024 * 1024) {
  const entries = new Map<string, MeetingDraft>();
  const mounted = new Map<string, () => void>();
  return {
    onSent(key: string, reset: () => void) {
      mounted.set(key, reset);
      return () => {
        if (mounted.get(key) === reset) mounted.delete(key);
      };
    },
    completeSend(key: string, submitted: MeetingDraft | undefined) {
      if (entries.get(key) !== submitted) return;
      entries.delete(key);
      mounted.get(key)?.();
    },
    retirePreviousResident(sessionId: string) {
      // A fresh singleton is created only when no resident meeting remains.
      for (const key of entries.keys()) {
        if (key !== sessionId) entries.delete(key);
      }
    },
    get: (key: string) => entries.get(key),
    delete: (key: string) => entries.delete(key),
    set(key: string, draft: MeetingDraft) {
      // Remount restores the original arrays. Keep the revision identity so
      // an in-flight success can clear it, but never a subsequent edit.
      const prev = entries.get(key);
      const unchanged = prev && prev.text === draft.text
        && prev.images === draft.images && prev.mentions === draft.mentions;
      entries.delete(key);
      entries.set(key, unchanged ? prev : draft);
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);

      // Keep text and mentions when only the image budget is exhausted.
      const imageBytes = (item: MeetingDraft) => item.images.reduce((sum, image) => sum + image.data.length, 0);
      let total = 0;
      for (const item of entries.values()) total += imageBytes(item);
      for (const [id, item] of entries) {
        if (total <= maxImageBytes) break;
        const bytes = imageBytes(item);
        if (!bytes) continue;
        total -= bytes;
        if (item.text || item.mentions.length) {
          entries.set(id, { ...item, images: [] });
        } else {
          entries.delete(id);
        }
      }
    },
  };
}

export const meetingDrafts = createMeetingDrafts();
