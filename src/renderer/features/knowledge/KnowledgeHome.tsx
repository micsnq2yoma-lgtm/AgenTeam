import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/Toast';
import { useConfig } from '@/hooks/useConfig';

import { resolveDefaultCuratorAgentId } from './curatorAgentOptions';
import KnowledgeDetail from './KnowledgeDetail';
import { knowledgeClient, knowledgeErrorCode } from './knowledgeClient';
import KnowledgeStream from './KnowledgeStream';
import type { KnowledgeBaseRecord } from './types';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';

interface KnowledgeHomeProps {
  isActive?: boolean;
}

/**
 * Knowledge landing (the knowledge stream) & in-page detail host. The Rust Store is the only authority:
 * every mutation or `knowledge:changed` event refetches instead of patching a local copy.
 */
export default function KnowledgeHome({ isActive = true }: KnowledgeHomeProps) {
  const { t, i18n } = useTranslation('launcher');
  const { config, projects } = useConfig();
  const toast = useToast();
  const toastRef = useRef(toast);
  useLayoutEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const [selectedKbId, setSelectedKbId] = useState<string | null>(null);
  const [bases, setBases] = useState<KnowledgeBaseRecord[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);

  const mounted = useRef(false);
  const loadSeq = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const list = await knowledgeClient.list();
      if (!mounted.current || loadSeq.current !== seq) return;
      setLoadFailed(false);
      setBases(list);
    } catch {
      if (mounted.current && loadSeq.current === seq) setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useKnowledgeChangeSubscription(() => {
    void reload();
  });

  const create = async () => {
    const trimmed = name.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const defaultCuratorAgentId = resolveDefaultCuratorAgentId(
        projects,
        config.agents ?? [],
        config.defaultWorkspacePath,
      );
      const baseInput = {
        name: trimmed,
        description: description.trim() || undefined,
        locale: i18n.language,
      };
      try {
        await knowledgeClient.create(
          defaultCuratorAgentId
            ? { ...baseInput, curatorAgentId: defaultCuratorAgentId }
            : baseInput,
        );
      } catch (error) {
        // Default curator binding must never block library creation; fall back to unbound Manual.
        if (defaultCuratorAgentId && knowledgeErrorCode(error) === 'KB_INVALID_INPUT') {
          await knowledgeClient.create(baseInput);
        } else {
          throw error;
        }
      }
      if (!mounted.current) return;
      setCreating(false);
      setName('');
      setDescription('');
      await reload();
    } catch (error) {
      toastRef.current.error(
        t(`knowledge.errors.${knowledgeErrorCode(error)}`, {
          defaultValue: t('knowledge.errors.unknown'),
        }),
      );
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  if (selectedKbId) {
    const initialBase = bases?.find((base) => base.id === selectedKbId);
    return (
      <KnowledgeDetail
        kbId={selectedKbId}
        initialBase={initialBase}
        isActive={isActive}
        onBack={() => {
          setSelectedKbId(null);
          void reload();
        }}
        onDeleted={() => {
          setSelectedKbId(null);
          void reload();
        }}
      />
    );
  }

  const createForm = creating ? (
    <form
      className="mb-5 space-y-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      <input
        autoFocus
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder={t('knowledge.namePlaceholder')}
        aria-label={t('knowledge.nameLabel')}
        maxLength={80}
        className="h-10 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
      />
      <textarea
        value={description}
        onChange={(event) => setDescription(event.target.value)}
        placeholder={t('knowledge.descriptionPlaceholder')}
        aria-label={t('knowledge.descriptionLabel')}
        rows={2}
        className="w-full resize-none rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 py-2 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
      />
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={() => {
            setCreating(false);
            setName('');
            setDescription('');
          }}
          className="rounded-lg px-3 py-1.5 text-sm text-[var(--ink-muted)] hover:bg-[var(--hover-bg)]"
        >
          {t('knowledge.cancel')}
        </button>
        <button
          type="submit"
          disabled={!name.trim() || busy}
          className="rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
        >
          {t('knowledge.createConfirm')}
        </button>
      </div>
    </form>
  ) : undefined;

  return (
    <div className="h-full min-h-0 w-full" data-testid="knowledge-libraries">
      <KnowledgeStream
        bases={bases}
        basesFailed={loadFailed}
        onRetryBases={() => void reload()}
        onOpenKb={setSelectedKbId}
        onCreateKb={() => setCreating(true)}
        createForm={createForm}
      />
    </div>
  );
}
