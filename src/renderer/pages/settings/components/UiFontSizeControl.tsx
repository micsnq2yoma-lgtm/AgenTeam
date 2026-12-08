import { useTranslation } from 'react-i18next';

import { UI_FONT_SIZE_OPTIONS, type UiFontSize } from '../../../../shared/config-types';

interface UiFontSizeControlProps {
  value: UiFontSize;
  onChange: (size: UiFontSize) => void;
}

export function UiFontSizeControl({ value, onChange }: UiFontSizeControlProps) {
  const { t } = useTranslation('settings');

  return (
    <div className="mt-4 flex items-center justify-between gap-4 border-t border-[var(--line)] pt-4">
      <div className="min-w-0 flex-1 pr-4">
        <p className="text-sm font-medium text-[var(--ink)]">{t('general.uiFontSizeTitle')}</p>
      </div>
      <div
        role="group"
        aria-label={t('general.uiFontSizeTitle')}
        className="flex shrink-0 gap-0.5 rounded-full bg-[var(--paper-inset)] p-0.5"
      >
        {UI_FONT_SIZE_OPTIONS.map(size => (
          <button
            key={size}
            type="button"
            aria-pressed={value === size}
            onClick={() => onChange(size)}
            className={`rounded-full px-3 py-1 text-xs font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
              value === size
                ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-sm'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]'
            }`}
          >
            {t(`general.uiFontSize.${size}`)}
          </button>
        ))}
      </div>
    </div>
  );
}
