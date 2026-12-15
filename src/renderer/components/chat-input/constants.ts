import type { SlashCommand } from '../SlashCommandMenu';
import { USER_IMAGE_ATTACHMENT_MAX_COUNT, USER_IMAGE_ATTACHMENT_MAX_BYTES } from '../../../shared/fileTypes';

export const BUILTIN_FALLBACK_SLASH_COMMANDS: SlashCommand[] = [
  { name: 'compact', description: 'Compress chat history to free context space', source: 'builtin' },
  { name: 'context', description: 'Show or manage the current context', source: 'builtin' },
  { name: 'cost', description: 'View token usage and cost', source: 'builtin' },
  { name: 'init', description: 'Initialize project config (.CLAUDE.md)', source: 'builtin' },
  { name: 'pr-comments', description: 'Generate Pull Request comments', source: 'builtin' },
  { name: 'release-notes', description: 'Generate release notes from recent commits', source: 'builtin' },
  { name: 'review', description: 'Review code', source: 'builtin' },
  { name: 'security-review', description: 'Run a security-focused code review', source: 'builtin' },
];

export const LINE_HEIGHT = 26;
export const MAX_LINES = 9;
export const CHAT_MIN_LINES = 3;
export const LAUNCHER_MIN_LINES = 3;
export const MAX_IMAGES = USER_IMAGE_ATTACHMENT_MAX_COUNT;
export const MAX_IMAGE_SIZE = USER_IMAGE_ATTACHMENT_MAX_BYTES;

/**
 * Character-count ceiling for the composer's expensive per-keystroke work.
 *
 * Above this size the composer:
 *  - drops the transparent-text + mention-backdrop overlay (rendering the whole
 *    draft a second time as a DOM text node costs O(draft) per keystroke), and
 *  - skips the `height:auto` + `scrollHeight` forced layout used for auto-resize
 *    (a draft this large always exceeds the max height anyway).
 *
 * Both are only needed for ordinary-sized drafts; keeping them on a multi-MB
 * paste turns typing into a 0.2–1s-per-keystroke stall (observed with a file
 * reference present: 0.6 MB ≈ 150 ms/key, 4 MB ≈ 950 ms/key).
 */
export const COMPOSER_HEAVY_DRAFT_CHARS = 20_000;

