import React from 'react';
import { useTranslation } from 'react-i18next';
import type { McpServerDefinition } from '@/config/types';

export default function McpToolsCard({
    availableMcpServers,
    enabledServerIds,
    onToggle,
    title,
    subtitle,
    emptyHint,
    disabled = false,
}: {
    availableMcpServers: readonly Pick<McpServerDefinition, 'id' | 'name' | 'description'>[];
    enabledServerIds: readonly string[];
    onToggle: (serverId: string) => void;
    /** PRD 0.2.17 — optional override so the card can be reused for plugins. */
    title?: string;
    subtitle?: string;
    emptyHint?: string;
    disabled?: boolean;
}) {
    const { t } = useTranslation('settings');
    return (
        <div className="rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-5">
            <h3 className="mb-3 text-sm font-semibold text-[var(--ink)]">{title ?? t('agentSettings.toolsCard.mcpTitle')}</h3>
            {subtitle && (
                <p className="mb-3 text-xs text-[var(--ink-muted)]">
                    {subtitle}
                </p>
            )}
            {availableMcpServers.length > 0 ? (
                <div className="space-y-2">
                    {availableMcpServers.map((server) => {
                        const checked = enabledServerIds.includes(server.id);
                        return (
                            <label
                                key={server.id}
                                className={`flex items-center gap-3 rounded-lg border border-[var(--line)] p-3 transition-colors ${disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:border-[var(--line-strong)]'}`}
                            >
                                <input
                                    type="checkbox"
                                    checked={checked}
                                    disabled={disabled}
                                    onChange={() => onToggle(server.id)}
                                    className="h-4 w-4 rounded border-[var(--line)]"
                                />
                                <div>
                                    <p className="text-sm font-medium text-[var(--ink)]">{server.name}</p>
                                    {server.description && (
                                        <p className="text-xs text-[var(--ink-muted)]">{server.description}</p>
                                    )}
                                </div>
                            </label>
                        );
                    })}
                </div>
            ) : (
                <p className="text-xs text-[var(--ink-muted)]">
                    {emptyHint ?? t('agentSettings.toolsCard.mcpEmpty')}
                </p>
            )}
        </div>
    );
}
