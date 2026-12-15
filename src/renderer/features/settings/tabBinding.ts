import type {
  CheckUpdateResult,
  UpdaterChannel,
  UpdaterEligibilityResult,
  UpdaterErrorCode,
} from '@/hooks/useUpdater';

export interface SettingsUpdaterBinding {
  updateReady: boolean;
  updateVersion: string | null;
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
  onRestartAndUpdate: () => void;
}
