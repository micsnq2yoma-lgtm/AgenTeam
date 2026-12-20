export type InboxResultMode = 'full' | 'ref' | 'receipt';

export function isInboxResultMode(value: unknown): value is InboxResultMode {
  return value === 'full' || value === 'ref' || value === 'receipt';
}
