import { formatTime } from '@/utils/taskCenterUtils';
import type { SupportedLocale } from '../../../shared/i18n';

export function formatSidebarTime(value: string, now: Date, locale: SupportedLocale): string {
  const full = formatTime(value, now, locale);
  if (locale === 'en-US') return full.replace(/^0(?=\d:)/, '').replace(' days ago', 'd ago');
  return full.replace(/^(\d+)月(\d+)日$/, '$1/$2');
}
