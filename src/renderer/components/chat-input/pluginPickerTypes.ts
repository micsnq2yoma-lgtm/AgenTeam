import type { OfficialToolId } from '../../../shared/official-tools';
import type { AgentPluginOverrides } from '../../../shared/unifiedPlugin';

export type ComposerPluginPickerMode = 'session' | 'workspace';

export interface ComposerPluginPickerSelections {
  enabledPluginIds?: readonly string[];
  mcpEnabledServers?: readonly string[];
  enabledOfficialToolIds?: readonly OfficialToolId[];
}

export interface ComposerPluginToggleResult {
  ok: boolean;
  error?: string;
  /** Full override object after the write; keeps the picker in sync without a refetch. */
  overrides?: AgentPluginOverrides;
}

export interface ComposerPluginPickerConfig {
  mode: ComposerPluginPickerMode;
  agentId?: string | null;
  workspacePath?: string | null;
  sessionOverrides?: AgentPluginOverrides | null;
  sessionSelections?: ComposerPluginPickerSelections;
  /**
   * Mirrors `canManageSessionExtensions`: native CLI runtimes own MCP/plugin
   * configuration themselves, so the picker renders those rows read-only.
   */
  canManageExtensions?: boolean;
  onToggle?: (pluginId: string, enabled: boolean) => Promise<ComposerPluginToggleResult>;
  onReset?: () => Promise<ComposerPluginToggleResult>;
  /** Keeps the composer toolbar badge identical to the picker header count. */
  onEnabledCountChange?: (count: number) => void;
}
