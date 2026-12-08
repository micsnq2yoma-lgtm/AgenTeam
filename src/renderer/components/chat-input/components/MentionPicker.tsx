import { useLayoutEffect, useRef, type KeyboardEventHandler } from "react";
import { useTranslation } from "react-i18next";
import { RefreshIcon } from "@/components/icons";
import WorkspaceIcon from "@/components/launcher/WorkspaceIcon";
import {
  findHighlightRanges,
  renderTextWithHighlights,
} from "@/utils/highlightSearchMatches";
import { retainFocusOnMouseDown } from "@/utils/focusRetention";
import type {
  MentionOption,
  useMentionPicker,
} from "../hooks/useMentionPicker";

type Picker = ReturnType<typeof useMentionPicker>;

const PANEL_CHROME =
  "overflow-hidden rounded-2xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] text-[var(--ink)]";

export function MentionPicker({
  picker,
  query,
  onChoose,
  onKeyDown,
  localWorkspaceIcons = {},
}: {
  localWorkspaceIcons?: Readonly<Record<string, string | undefined>>;
  picker: Picker;
  query: string;
  onChoose: (option: MentionOption) => void;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
}) {
  const { t } = useTranslation("chat");
  const agentsListRef = useRef<HTMLDivElement>(null);
  const teamsListRef = useRef<HTMLDivElement>(null);

  const highlight = (text: string) =>
    query.trim()
      ? renderTextWithHighlights(text, findHighlightRanges(text, query))
      : text;

  useLayoutEffect(() => {
    const selected = agentsListRef.current?.querySelector('[aria-selected="true"]');
    selected?.scrollIntoView?.({ block: "nearest" });
  }, [picker.selectedKey, picker.activeTeamKey]);

  useLayoutEffect(() => {
    const selectedTeam = teamsListRef.current?.querySelector('[aria-selected="true"]');
    selectedTeam?.scrollIntoView?.({ block: "nearest" });
  }, [picker.activeTeamKey]);

  if (picker.loading) {
    return (
      <div
        data-mention-picker-panel
        onKeyDown={onKeyDown}
        style={{ boxShadow: "var(--shadow-md)" }}
        className={`${PANEL_CHROME} w-[380px] max-w-[calc(100vw-2rem)]`}
      >
        <div
          ref={agentsListRef}
          role="listbox"
          aria-label={t("input.mention.results")}
          className="px-3.5 py-3"
        >
          <p role="status" className="text-sm text-[var(--ink-muted)]">
            {t("input.mention.searching")}
          </p>
        </div>
      </div>
    );
  }

  if (picker.error) {
    const retryOption = picker.allOptions[0];
    const retryActive = retryOption?.key === picker.selectedKey;
    return (
      <div
        data-mention-picker-panel
        onKeyDown={onKeyDown}
        style={{ boxShadow: "var(--shadow-md)" }}
        className={`${PANEL_CHROME} w-[380px] max-w-[calc(100vw-2rem)]`}
      >
        <div
          ref={agentsListRef}
          role="listbox"
          aria-label={t("input.mention.results")}
          className="flex items-center justify-between gap-2 px-3.5 py-3"
        >
          <p role="status" className="text-xs text-[var(--ink-muted)]">
            {t("input.mention.failed")}
          </p>
          {retryOption && (
            <button
              type="button"
              role="option"
              aria-selected={retryActive}
              onMouseDown={retainFocusOnMouseDown}
              onMouseEnter={() => picker.select(retryOption.key)}
              onClick={() => onChoose(retryOption)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium text-[var(--ink)] transition-colors ${
                retryActive ? "bg-[var(--hover-bg)]" : "hover:bg-[var(--hover-bg)]"
              }`}
            >
              <RefreshIcon className="h-3 w-3" aria-hidden="true" />
              {t("input.mention.retry")}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Search mode: flat cross-team agent filter with team attribution on the right.
  if (picker.isSearching) {
    return (
      <div
        data-mention-picker-panel
        data-mention-mode="search"
        onKeyDown={onKeyDown}
        style={{ boxShadow: "var(--shadow-md)" }}
        className={`${PANEL_CHROME} flex w-[380px] max-w-[calc(100vw-2rem)] flex-col`}
      >
        {picker.allOptions.length > 0 && (
          <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--line)] px-3.5">
            <span className="text-xs font-semibold text-[var(--ink-muted)]">
              {t("input.mention.agents")}
            </span>
          </div>
        )}
        <div
          ref={agentsListRef}
          role="listbox"
          aria-label={t("input.mention.results")}
          className="min-h-0 max-h-[240px] overflow-y-auto overscroll-contain p-1.5"
        >
          {picker.allOptions.length === 0 ? (
            <p className="px-2 py-2.5 text-center text-xs text-[var(--ink-muted)]">
              {t("input.mention.noMatches")}
            </p>
          ) : (
            <div className="flex flex-col gap-0.5">
              {picker.allOptions.map((option) => {
                if (option.kind !== "session") return null;
                const active = option.key === picker.selectedKey;
                return (
                  <button
                    key={option.key}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onMouseDown={retainFocusOnMouseDown}
                    onFocus={() => picker.select(option.key)}
                    onMouseEnter={() => picker.select(option.key)}
                    onClick={() => onChoose(option)}
                    className={`flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors ${
                      active ? "bg-[var(--hover-bg)]" : "hover:bg-[var(--hover-bg)]"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        option.value.pinnedAt
                          ? "bg-[var(--accent)]"
                          : "bg-[var(--ink-subtle)]/65"
                      }`}
                    />
                    <span
                      className={`min-w-0 flex-1 truncate text-sm ${
                        active ? "font-semibold text-[var(--ink)]" : "font-medium text-[var(--ink)]"
                      }`}
                    >
                      {highlight(option.value.title)}
                    </span>
                    <span
                      title={option.value.workspaceName}
                      className="max-w-[40%] shrink-0 truncate text-xs text-[var(--ink-subtle)]"
                    >
                      {highlight(option.value.workspaceName)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Default mode: 2-column cascading Team (left) -> Agents (right) picker.
  if (picker.teamGroups.length === 0) {
    return (
      <div
        data-mention-picker-panel
        data-mention-mode="cascading"
        onKeyDown={onKeyDown}
        style={{ boxShadow: "var(--shadow-md)" }}
        className={`${PANEL_CHROME} w-[380px] max-w-[calc(100vw-2rem)]`}
      >
        <div
          ref={agentsListRef}
          role="listbox"
          aria-label={t("input.mention.results")}
          className="px-3.5 py-4 text-center"
        >
          <p className="text-xs text-[var(--ink-muted)]">
            {t("input.mention.emptyAgents")}
          </p>
        </div>
      </div>
    );
  }

  const activeTeam = picker.activeTeam;

  return (
    <div
      data-mention-picker-panel
      data-mention-mode="cascading"
      data-active-pane={picker.activePane}
      onKeyDown={onKeyDown}
      style={{ boxShadow: "var(--shadow-md)" }}
      className={`${PANEL_CHROME} flex h-[280px] max-h-[min(280px,60vh)] w-[440px] max-w-[calc(100vw-2rem)]`}
    >
      {/* Left Column: Teams navigation */}
      <div className="flex w-[168px] shrink-0 flex-col border-r border-[var(--line)] bg-[var(--paper-inset)]/45">
        <div className="flex h-9 shrink-0 items-center border-b border-[var(--line)] px-3">
          <span className="text-xs font-semibold text-[var(--ink-muted)]">
            {t("input.mention.teams")}
          </span>
        </div>
        <div
          ref={teamsListRef}
          role="tablist"
          aria-orientation="vertical"
          aria-label={t("input.mention.teams")}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
        >
          <div className="flex flex-col gap-0.5">
            {picker.teamGroups.map((team) => {
              const isSelectedTeam = team.key === activeTeam?.key;
              const isKeyboardFocused = isSelectedTeam && picker.activePane === "teams";
              const iconId =
                team.icon ??
                (team.agentId ? localWorkspaceIcons[team.agentId] : undefined);
              return (
                <div key={team.key} className="relative">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelectedTeam}
                    title={team.name}
                    onMouseDown={retainFocusOnMouseDown}
                    onMouseEnter={() => picker.selectTeam(team.key, "agents")}
                    onClick={() => picker.selectTeam(team.key, "agents")}
                    className={`flex h-9 w-full items-center gap-2 rounded-lg px-2 text-left transition-colors ${
                      isSelectedTeam
                        ? "bg-[var(--hover-bg)] font-semibold text-[var(--ink)]"
                        : "font-medium text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                    } ${isKeyboardFocused ? "ring-1 ring-inset ring-[var(--accent)]/40" : ""}`}
                  >
                    <WorkspaceIcon icon={iconId} size={16} />
                    <span className="min-w-0 flex-1 truncate text-sm">
                      {team.name}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-[var(--ink-subtle)]">
                      {team.sessions.length}
                    </span>
                  </button>
                  {isSelectedTeam && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute right-0 top-1.5 bottom-1.5 w-[2.5px] rounded-l-full bg-[var(--accent)]"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Right Column: Agents under the active team */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--line)] px-3.5">
          <span className="shrink-0 text-xs font-semibold text-[var(--ink-muted)]">
            {t("input.mention.agents")}
          </span>
          {activeTeam && (
            <span className="min-w-0 truncate text-xs font-medium text-[var(--ink-subtle)]">
              {activeTeam.name}
            </span>
          )}
        </div>
        <div
          ref={agentsListRef}
          role="listbox"
          aria-label={t("input.mention.results")}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
        >
          {picker.allOptions.length === 0 ? (
            <div className="flex h-full items-center justify-center px-3 text-center">
              <p className="text-xs text-[var(--ink-muted)]">
                {t("input.mention.emptyAgents")}
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {picker.allOptions.map((option) => {
                if (option.kind !== "session") return null;
                const active =
                  picker.activePane === "agents" && option.key === picker.selectedKey;
                return (
                  <button
                    key={option.key}
                    type="button"
                    role="option"
                    aria-selected={active}
                    title={option.value.title}
                    onMouseDown={retainFocusOnMouseDown}
                    onFocus={() => picker.select(option.key)}
                    onMouseEnter={() => picker.select(option.key)}
                    onClick={() => onChoose(option)}
                    className={`flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors ${
                      active ? "bg-[var(--hover-bg)]" : "hover:bg-[var(--hover-bg)]"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        option.value.pinnedAt
                          ? "bg-[var(--accent)]"
                          : "bg-[var(--ink-subtle)]/65"
                      }`}
                    />
                    <span
                      className={`min-w-0 flex-1 truncate text-sm ${
                        active ? "font-semibold text-[var(--ink)]" : "font-medium text-[var(--ink)]"
                      }`}
                    >
                      {option.value.title}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
