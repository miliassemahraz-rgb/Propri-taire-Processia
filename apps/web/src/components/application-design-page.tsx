'use client';

import Link from 'next/link';
import type { MouseEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AppDesignDto } from '@processia/contracts';
import { t } from '@processia/i18n';
import { Button, Dialog, Notice, ProgressMeter, StatusBadge, showToast } from '@processia/ui';
import { ApiRequestError } from '../lib/api';
import { groupByKind, statusCounts } from '../lib/application';
import { useCollab } from '../lib/collab';
import { endpoints } from '../lib/endpoints';
import { errorMessage } from '../lib/errors';
import { activeRun } from '../lib/guided';
import { useGuidedRuns } from '../lib/guided-runs';
import { AppDialoguePanel } from './application/dialogue-panel';
import { ElementDetail } from './application/element-detail';
import { AppHistoryPanel } from './application/history-panel';
import { useMission } from './mission-frame';

const WATCHED = ['app_propose'] as const;

/** Lien d'évitement : fait défiler jusqu'au titre ciblé et lui donne le focus (RGAA 12.7). */
function jumpTo(event: MouseEvent<HTMLAnchorElement>, id: string): void {
  const target = document.getElementById(id);
  if (target === null) return;
  event.preventDefault();
  target.focus();
  target.scrollIntoView({ block: 'start' });
}

/** Même point de rupture que `.app-layout` (globals.css) : en dessous, le détail est un panneau. */
const NARROW_QUERY = '(max-width: 800px)';

function useNarrowScreen(): boolean {
  return useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia(NARROW_QUERY);
      query.addEventListener('change', notify);
      return () => query.removeEventListener('change', notify);
    },
    () => window.matchMedia(NARROW_QUERY).matches,
    () => false,
  );
}

type Loaded =
  | { status: 'loading' }
  | { status: 'locked' }
  | { status: 'error'; message: string }
  | { status: 'ready'; design: AppDesignDto };

/**
 * Page « Conception » (WP-29) : le modèle de l'application proposé à partir du TO-BE clos, par
 * type d'élément, avec le détail de chaque élément (origine, liens vers le TO-BE), les constats de
 * cohérence, les décisions du consultant, le dialogue de modification et l'historique. Tout ce que
 * l'IA propose est une hypothèse : rien n'est retenu sans décision.
 */
export function ApplicationDesignPage() {
  const mission = useMission();
  const missionId = mission.id;
  const { canEdit } = useCollab();
  const isValidator = mission.myRole === 'validator';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const narrow = useNarrowScreen();
  const [announcement, setAnnouncement] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  const reloadRef = useRef<() => Promise<void>>(async () => {});

  const { runs, track } = useGuidedRuns(missionId, WATCHED, ({ run, mine }) => {
    void reloadRef.current();
    if (!mine) return;
    if (run.status === 'failed') {
      showToast({ tone: 'error', title: t('application.failed') });
      return;
    }
    showToast({ tone: 'success', title: t('application.done') });
  });

  const reload = useCallback(async () => {
    try {
      const design = await endpoints.appDesign(missionId);
      setLoaded({ status: 'ready', design });
      setRefreshKey((k) => k + 1);
      const last = design.lastRun;
      if (last !== null && (last.status === 'queued' || last.status === 'running')) {
        track(last.runId, 'app_propose');
      }
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'PHASE_LOCKED') {
        setLoaded({ status: 'locked' });
        return;
      }
      setLoaded((previous) =>
        previous.status === 'ready' ? previous : { status: 'error', message: errorMessage(error) },
      );
    }
  }, [missionId, track]);
  reloadRef.current = reload;

  useEffect(() => {
    if (isValidator) return;
    void reload();
  }, [isValidator, reload]);

  const design = loaded.status === 'ready' ? loaded.design : null;
  const groups = useMemo(() => groupByKind(design?.model ?? null), [design]);
  const counts = useMemo(() => statusCounts(design?.model ?? null), [design]);
  const selected =
    design?.model === null || design === null || selectedId === null
      ? null
      : (design.model.elements[selectedId] ?? null);

  const onError = useCallback((message: string) => {
    showToast({ tone: 'error', title: message });
  }, []);

  const onChanged = useCallback((message: string) => {
    setAnnouncement(message);
    void reloadRef.current();
  }, []);

  async function start(): Promise<void> {
    try {
      const started = await endpoints.startAppProposal(missionId);
      track(started.runId, 'app_propose');
      showToast({ tone: 'info', title: t('application.started') });
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    }
  }

  if (isValidator) {
    return (
      <div className="stack-lg">
        <h1>{t('application.heading')}</h1>
        <Notice tone="info">{t('application.validatorNotice')}</Notice>
      </div>
    );
  }

  if (loaded.status === 'locked') {
    return (
      <div className="stack-lg" data-testid="application-locked">
        <h1>{t('application.heading')}</h1>
        <p className="muted">{t('application.intro')}</p>
        <Notice tone="info" role="status">
          {t('application.locked')}{' '}
          <Link href={`/missions/${missionId}/validation`}>{t('application.lockedLink')}</Link>
        </Notice>
      </div>
    );
  }

  const detail = (element: NonNullable<typeof selected>) =>
    design === null ? null : (
      <ElementDetail
        key={element.id}
        missionId={missionId}
        element={element}
        design={design}
        canEdit={canEdit}
        onChanged={onChanged}
        onError={onError}
      />
    );

  const running = activeRun(runs, 'app_propose');
  const hasModel = design !== null && design.model !== null && counts.total > 0;
  const skipped = design?.lastRun?.skipped ?? [];
  const errors = design?.issues.filter((i) => i.severity === 'error') ?? [];
  const warnings = design?.issues.filter((i) => i.severity === 'warning') ?? [];

  return (
    <div className="stack-lg" data-testid="application-page">
      <div className="stack-sm">
        <h1>{t('application.heading')}</h1>
        <p className="muted">{t('application.intro')}</p>
        {design !== null && hasModel ? (
          <p className="muted small" data-testid="application-summary">
            {t('application.summary', {
              total: counts.total,
              pending: counts.hypothesis,
              confirmed: counts.confirmed,
              version: design.headVersion,
            })}
          </p>
        ) : null}
        {design !== null && design.currentToBeVersion !== design.toBeVersion && hasModel ? (
          <Notice tone="warning" role="status">
            {t('application.toBeChanged', {
              from: design.toBeVersion,
              to: design.currentToBeVersion,
            })}
          </Notice>
        ) : null}
        {design !== null && hasModel ? (
          <p className="small" data-testid="app-skip-links">
            <a href="#app-dialogue-heading" onClick={(e) => jumpTo(e, 'app-dialogue-heading')}>
              {t('application.skip.dialogue')}
            </a>
            {' · '}
            <a href="#app-history-heading" onClick={(e) => jumpTo(e, 'app-history-heading')}>
              {t('application.skip.history')}
            </a>
          </p>
        ) : null}
      </div>

      {canEdit && design !== null && !hasModel ? (
        <div className="stack-sm">
          <div className="row">
            <Button
              isDisabled={running !== null}
              onPress={() => void start()}
              data-testid="app-run"
            >
              {t('application.run')}
            </Button>
          </div>
          <p className="muted small">{t('application.runHelp')}</p>
        </div>
      ) : null}

      {running !== null ? (
        <div role="status" className="stack-sm" data-testid="application-progress">
          <ProgressMeter
            announce
            value={running.progress / 100}
            label={t('application.progress')}
            valueText={t('application.progressText', { percent: running.progress })}
          />
        </div>
      ) : null}

      <p role="status" className="small pr-visually-hidden" data-testid="application-announcement">
        {announcement}
      </p>

      {loaded.status === 'loading' ? <p role="status">{t('application.loading')}</p> : null}
      {loaded.status === 'error' ? (
        <Notice tone="danger" role="alert">
          {loaded.message}
        </Notice>
      ) : null}

      {design !== null && !hasModel && running === null ? (
        <Notice tone="info" role="status">
          {t('application.empty')}
        </Notice>
      ) : null}

      {skipped.length > 0 && running === null ? (
        <Notice tone="warning" role="status">
          <p className="strong">{t('application.skippedHeading', { count: skipped.length })}</p>
          <ul className="plain" data-testid="application-skipped">
            {skipped.map((s) => (
              <li key={s.tmpId} className="small">
                {s.label} : {s.reason}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      {design !== null && hasModel ? (
        <>
          {design.issues.length > 0 ? (
            <section
              aria-labelledby="app-issues-heading"
              className="stack-sm"
              data-testid="app-issues"
            >
              <h2 id="app-issues-heading" className="h3">
                {t('application.issues.heading', {
                  errors: errors.length,
                  warnings: warnings.length,
                })}
              </h2>
              <ul className="plain stack-sm">
                {[...errors, ...warnings].map((i) => (
                  <li
                    key={`${i.code}-${i.elementId}-${i.path ?? ''}-${i.message}`}
                    className="row"
                    data-severity={i.severity}
                    data-testid="app-issue"
                  >
                    <StatusBadge tone={i.severity === 'error' ? 'danger' : 'warning'}>
                      {t(`application.issues.severity.${i.severity}`)}
                    </StatusBadge>
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => setSelectedId(i.elementId)}
                    >
                      {i.message}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : (
            <Notice tone="success" role="status">
              <span data-testid="app-coherent">{t('application.issues.none')}</span>
            </Notice>
          )}

          <div className="app-layout">
            <nav aria-label={t('application.tree.label')} data-testid="app-tree" className="stack">
              {groups.map((group) => (
                <section key={group.kind} className="stack-sm" data-kind={group.kind}>
                  <h2 className="h4">
                    {t('application.tree.group', {
                      kind: t(`application.kinds.${group.kind}`),
                      count: group.elements.length,
                    })}
                  </h2>
                  <ul className="plain">
                    {group.elements.map((e) => (
                      <li key={e.id}>
                        <button
                          type="button"
                          className={`app-tree-item${selectedId === e.id ? ' is-selected' : ''}`}
                          aria-pressed={selectedId === e.id}
                          data-testid="app-tree-item"
                          data-code={e.code}
                          data-status={e.status.value}
                          onClick={() => setSelectedId(e.id)}
                        >
                          <span className="mono">{e.code}</span> {e.label}
                          {e.status.value === 'hypothesis' ? (
                            <span className="muted small">
                              {' '}
                              · {t('application.tree.hypothesis')}
                            </span>
                          ) : null}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </nav>
            <div className={narrow ? 'stack' : 'stack app-detail'} data-testid="app-detail-column">
              {narrow ? (
                <Dialog
                  title={
                    selected === null
                      ? ''
                      : t('application.detail.panelTitle', { code: selected.code })
                  }
                  isOpen={selected !== null}
                  onOpenChange={(open) => {
                    if (!open) setSelectedId(null);
                  }}
                >
                  {selected === null ? null : detail(selected)}
                </Dialog>
              ) : selected === null ? (
                <p className="muted" data-testid="app-detail-empty">
                  {t('application.detail.select')}
                </p>
              ) : (
                detail(selected)
              )}
            </div>
          </div>

          <AppDialoguePanel
            missionId={missionId}
            canEdit={canEdit}
            refreshKey={refreshKey}
            onApplied={(version) => onChanged(t('application.dialogue.applied', { version }))}
          />
          <AppHistoryPanel
            missionId={missionId}
            canRollback={canEdit}
            headVersion={design.headVersion}
            onRolledBack={(version) => onChanged(t('application.history.rolledBack', { version }))}
          />
        </>
      ) : null}
    </div>
  );
}
