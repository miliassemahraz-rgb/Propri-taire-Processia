'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AppVersionDto } from '@processia/contracts';
import { t } from '@processia/i18n';
import { Button, Dialog, Notice } from '@processia/ui';
import { endpoints } from '../../lib/endpoints';
import { errorMessage } from '../../lib/errors';
import { formatDateTime } from '../../lib/format';

function causeLabel(cause: string): string {
  switch (cause) {
    case 'proposal':
      return t('application.history.cause.proposal');
    case 'hypothesis_decision':
      return t('application.history.cause.hypothesis_decision');
    case 'dialogue_edit':
      return t('application.history.cause.dialogue_edit');
    case 'manual_edit':
      return t('application.history.cause.manual_edit');
    case 'to_be_sync':
      return t('application.history.cause.to_be_sync');
    case 'validation':
      return t('application.history.cause.validation');
    case 'rollback':
      return t('application.history.cause.rollback');
    default:
      return cause;
  }
}

interface Props {
  missionId: string;
  canRollback: boolean;
  headVersion: number;
  onRolledBack: (version: number) => void;
}

/** Historique des versions du modèle de l'application et retour arrière (nouvelle version). */
export function AppHistoryPanel({ missionId, canRollback, headVersion, onRolledBack }: Props) {
  const [versions, setVersions] = useState<AppVersionDto[]>([]);
  const [target, setTarget] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setVersions(await endpoints.appHistory(missionId));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [missionId]);

  useEffect(() => {
    void load();
  }, [load, headVersion]);

  async function rollback(): Promise<void> {
    if (target === null) return;
    setBusy(true);
    try {
      const result = await endpoints.rollbackApp(missionId, target);
      setTarget(null);
      onRolledBack(result.version);
    } catch (e) {
      setError(errorMessage(e));
      setTarget(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="app-history-heading"
      className="stack"
      data-testid="app-history-panel"
    >
      <h2 id="app-history-heading" tabIndex={-1} className="h3">
        {t('application.history.heading')}
      </h2>
      {error === null ? null : (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      )}
      <ol className="plain stack-sm" data-testid="app-history-list">
        {versions.map((v) => (
          <li key={v.version} className="row row-between" data-version={v.version}>
            <span className="small">
              <span className="strong">
                {t('application.history.version', { version: v.version })}
              </span>
              {' · '}
              {causeLabel(v.cause)}
              {v.summary === null ? '' : ` · ${v.summary}`}
              <span className="muted"> · {formatDateTime(v.createdAt)}</span>
            </span>
            {canRollback && v.version !== headVersion ? (
              <Button
                variant="secondary"
                onPress={() => setTarget(v.version)}
                aria-label={t('application.history.rollbackLabel', { version: v.version })}
                data-testid="app-rollback"
              >
                {t('application.history.rollback', { version: v.version })}
              </Button>
            ) : null}
          </li>
        ))}
      </ol>
      <Dialog
        title={t('application.history.confirmTitle', { version: target ?? 0 })}
        isOpen={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
      >
        <div className="stack">
          <p>{t('application.history.confirmBody', { version: target ?? 0 })}</p>
          <div className="row end">
            <Button variant="secondary" onPress={() => setTarget(null)}>
              {t('application.cancel')}
            </Button>
            <Button
              isDisabled={busy}
              onPress={() => void rollback()}
              data-testid="app-rollback-confirm"
            >
              {t('application.history.confirm')}
            </Button>
          </div>
        </div>
      </Dialog>
    </section>
  );
}
