import type {
  CheckUpdateResult,
  UpdaterChannel,
  UpdaterEligibilityResult,
  UpdaterErrorCode,
  UpdaterPhase,
} from '@/hooks/useUpdater';

export interface SettingsUpdaterBinding {
  updateReady: boolean;
  updateAvailable?: boolean;
  updatePhase?: UpdaterPhase;
  updateVersion: string | null;
  updateNotes?: string | null;
  skippedVersion?: string | null;
  autoCheckEnabled?: boolean;
  updateChannel: UpdaterChannel;
  updateSelectedChannel: UpdaterChannel;
  updateBetaAllowed: boolean;
  updateErrorCode: UpdaterErrorCode | null;
  updateProgress: number | null;
  updateChecking: boolean;
  updateDownloading: boolean;
  updateInstalling: boolean;
  updatePreparing: boolean;
  onUpdateChannelChange: (channel: UpdaterChannel) => void | Promise<void>;
  onCheckUpdaterEligibility: () => Promise<UpdaterEligibilityResult | null>;
  onCheckForUpdate: () => Promise<CheckUpdateResult>;
  onDownloadAvailable?: () => void | Promise<void>;
  onSkipVersion?: (version: string) => void | Promise<void>;
  onClearSkippedVersion?: () => void | Promise<void>;
  onSetAutoCheck?: (enabled: boolean) => void | Promise<void>;
  onRestartAndUpdate: () => void;
}
