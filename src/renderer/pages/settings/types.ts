import type { CapabilityInitialSelect } from '../../../shared/skillsTypes';
import type { OfficialToolId } from '../../../shared/official-tools';
import type { SubscriptionStatusWithVerify } from '@/types/subscription';
import type {
  CheckUpdateResult,
  UpdaterChannel,
  UpdaterEligibilityResult,
  UpdaterErrorCode,
  UpdaterPhase,
} from '@/hooks/useUpdater';

export type SubscriptionStatus = SubscriptionStatusWithVerify;

export interface NetworkProbeResult {
  ok: boolean;
  stage: string;
  kind: string;
  message: string;
  detail?: string;
  httpStatus?: number;
  url: string;
}

export type ProxyProbeState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'ok'; message: string; detail?: string }
  | { status: 'error'; message: string; detail?: string; stage?: string; kind?: string };

export interface ProviderVerifyError {
  error: string;
  detail?: string;
  action?: 'proxy-settings';
}

export interface SettingsProps {
  mode?: 'settings' | 'capabilities';
  initialSection?: string;
  navigationNonce?: number;
  initialMcpId?: string;
  initialOfficialToolId?: OfficialToolId;
  initialSelect?: CapabilityInitialSelect;
  onSectionChange?: () => void;
  isActive?: boolean;
  updateReady?: boolean;
  updateAvailable?: boolean;
  updatePhase?: UpdaterPhase;
  updateVersion?: string | null;
  updateNotes?: string | null;
  skippedVersion?: string | null;
  autoCheckEnabled?: boolean;
  updateChannel?: UpdaterChannel;
  updateSelectedChannel?: UpdaterChannel;
  updateBetaAllowed?: boolean;
  updateErrorCode?: UpdaterErrorCode | null;
  updateProgress?: number | null;
  updateChecking?: boolean;
  updateDownloading?: boolean;
  updateInstalling?: boolean;
  updatePreparing?: boolean;
  onUpdateChannelChange?: (channel: UpdaterChannel) => void | Promise<void>;
  onCheckUpdaterEligibility?: () => Promise<UpdaterEligibilityResult | null>;
  onCheckForUpdate?: () => Promise<CheckUpdateResult>;
  onDownloadAvailable?: () => void | Promise<void>;
  onSkipVersion?: (version: string) => void | Promise<void>;
  onClearSkippedVersion?: () => void | Promise<void>;
  onSetAutoCheck?: (enabled: boolean) => void | Promise<void>;
  onRestartAndUpdate?: () => void;
}
