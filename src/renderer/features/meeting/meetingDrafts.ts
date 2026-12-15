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
  return {
    get: (key: string) => entries.get(key),
    delete: (key: string) => entries.delete(key),
    set(key: string, draft: MeetingDraft) {
      entries.delete(key);
      entries.set(key, draft);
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
