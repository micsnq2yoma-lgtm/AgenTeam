import { useCallback, useEffect, useRef, useState } from 'react';
import { isDeveloperSectionUnlocked } from '@/utils/developerMode';

import {
  VALID_SECTIONS,
  type SettingsSection,
} from '../settingsSections';

interface UseSettingsNavigationParams {
  initialSection?: string;
  /** Mount-only default; removing a consumed navigation target must preserve local selection. */
  defaultSection?: SettingsSection;
  navigationNonce?: number;
  onSectionChange?: () => void;
}

const LEGACY_SECTION_ALIASES: Record<string, SettingsSection> = {
  shortcuts: 'general',
  'default-session-mode': 'general',
};

function resolveRequestedSection(section?: string): SettingsSection | null {
  if (!section) return null;
  const mapped = LEGACY_SECTION_ALIASES[section] ?? section;
  if (!VALID_SECTIONS.includes(mapped as SettingsSection)) return null;
  if (mapped === 'developer' && !isDeveloperSectionUnlocked()) {
    return 'about';
  }
  return mapped as SettingsSection;
}

export function useSettingsNavigation({
  initialSection,
  defaultSection = 'providers',
  navigationNonce,
  onSectionChange,
}: UseSettingsNavigationParams) {
  const onSectionChangeRef = useRef(onSectionChange);

  useEffect(() => {
    onSectionChangeRef.current = onSectionChange;
  }, [onSectionChange]);

  const getInitialSection = (): SettingsSection =>
    resolveRequestedSection(initialSection) ?? defaultSection;

  const [activeSection, setActiveSection] = useState<SettingsSection>(getInitialSection);

  const notifySectionChange = useCallback(() => {
    onSectionChangeRef.current?.();
  }, []);

  useEffect(() => {
    const resolved = resolveRequestedSection(initialSection);
    if (resolved) {
      const timer = window.setTimeout(() => {
        setActiveSection(resolved);
        notifySectionChange();
      }, 0);

      return () => {
        window.clearTimeout(timer);
      };
    }
  }, [initialSection, navigationNonce, notifySectionChange]);

  const navigateToProxySettings = useCallback(() => {
    setActiveSection('proxy');
  }, []);

  return {
    activeSection,
    setActiveSection,
    navigateToProxySettings,
    notifySectionChange,
  };
}
