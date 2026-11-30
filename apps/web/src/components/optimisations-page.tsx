'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OptimisationsOverviewDto, SubmissionKind } from '@processia/contracts';
import { t } from '@processia/i18n';
import type { BusinessModel, Optimisation } from '@processia/model';
import { Button, Notice, ProgressMeter, showToast } from '@processia/ui';
import { ApiRequestError } from '../lib/api';
import { useCollab, useMissionModel } from '../lib/collab';
import { endpoints, type DialogueThread } from '../lib/endpoints';
import { errorMessage } from '../lib/errors';
import { activeRun } from '../lib/guided';
import { useGuidedRuns } from '../lib/guided-runs';
import {
  buildMatrix,
  confirmedFindingCount,
  optimisationsOf,
  toBeIssues,
  untreatedConfirmedFindings,
} from '../lib/optimisations';
import { DialoguePanel } from './mapping/dialogue-panel';
import { useMission } from './mission-frame';
import { GainEffortMatrix } from './optimisations/matrix';
import { OptimisationCard } from './optimisations/optimisation-card';
import { SubmitToValidator } from './validation/submit-dialog';

const WATCHED = ['optimisations'] as const;
const TO_BE: SubmissionKind = 'to_be';
const ROOT_DIAGRAM = 'L0';
const THREAD: DialogueThread = 'transformation';

type Loaded =
  | { status: 'loading' }
  | { status: 'locked' }
  | { status: 'error'; message: string }
  | { status: 'ready'; overview: OptimisationsOverviewDto };

const codeOf = (model: BusinessModel, id: string): string => model.elements[id]?.code ?? id;

/** Les points qui bloquent la soumission, en phrases (cycle, conflit, dépendance non confirmée). */
function IssuesNotice({
  model,
  ignoreIds,
}: {
  model: BusinessModel;
  ignoreIds: ReadonlySet<string>;
}) {
  const issues = toBeIssues(model, { ignoreIds });
  const lines: string[] = [];
  if (issues.cycle !== null) {
    lines.push(
      t('optimisations.issues.cycle', {
        cycle: issues.cycle.map((id) => codeOf(model, id)).join(' → '),
      }),
    );
  }
  for (const c of issues.conflicts) {
    lines.push(
      t('optimisations.issues.conflict', {
        a: codeOf(model, c.a),
        b: codeOf(model, c.b),
        elements: c.elementIds.map((id) => codeOf(model, id)).join(', '),
      }),
    );
  }
  for (const u of issues.unconfirmedDependencies) {
    lines.push(
      t('optimisations.issues.unconfirmed', {
        code: codeOf(model, u.optimisationId),
        dependencies: u.dependencyIds.map((id) => codeOf(model, id)).join(', '),
      }),
    );
  }
  if (lines.length === 0) return null;
  return (
    <div data-testid="optimisation-issues">
      <Notice tone="warning" role="alert">
        <p className="strong">{t('optimisations.issues.heading')}</p>
        <ul className="plain">
          {lines.map((line) => (
            <li key={line} data-testid="optimisation-issue">
              {line}
            </li>
          ))}
        </ul>
      </Notice>
    </div>
  );
}

/**
 * Page « TO-BE (préparation) » (WP-22, maquette `Optimisations.dc.html`) : les optimisations
 * proposées à partir des constats confirmés, avec leur gain (hypothèses de calcul dépliables), leur
 * effort justifié, leurs dépendances et les éléments qu'elles modifient ; la matrice gain × effort
 * (SVG décrit et tableau équivalent) ; l'avant/après de chacune ; la confirmation par le consultant
 * puis la soumission du TO-BE. Chaque optimisation est une hypothèse de l'IA : rien n'est retenu
 * sans la décision du consultant. La page lit le modèle partagé.
 */
export function OptimisationsPage() {
  const mission = useMission();
  const missionId = mission.id;
  const { canEdit, self } = useCollab();
  const model = useMissionModel();
  const isValidator = mission.myRole === 'validator';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const reloadRef = useRef<() => Promise<void>>(async () => {});

  const { runs, track } = useGuidedRuns(missionId, WATCHED, ({ run, dto, mine }) => {
    void reloadRef.current();
    if (!mine) return;
    if (run.status === 'failed') {
      showToast({
        tone: 'error',
        title: t('optimisations.failed'),
        description: t('optimisations.failedDetail'),
      });
      return;
    }
    showToast({
      tone: 'success',
      title: t('optimisations.done'),
      description:
        dto?.resultVersion === null || dto === null
          ? undefined
          : t('optimisations.doneVersion', { version: dto.resultVersion }),
    });
  });

  const reload = useCallback(async () => {
    try {
      const overview = await endpoints.optimisationsOverview(missionId);
      setLoaded({ status: 'ready', overview });
      const last = overview.lastRun;
      if (last !== null && (last.status === 'queued' || last.status === 'running')) {
        track(last.runId, 'optimisations');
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

  const optimisations = useMemo(() => optimisationsOf(model), [model]);
  const points = useMemo(() => buildMatrix(optimisations), [optimisations]);

  async function start(): Promise<void> {
    try {
      const started = await endpoints.startOptimisations(missionId);
      track(started.runId, 'optimisations');
      showToast({ tone: 'info', title: t('optimisations.started') });
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    }
  }

  async function confirm(optimisation: Optimisation): Promise<void> {
    try {
      await endpoints.confirmOptimisation(missionId, optimisation.id);
      setAnnouncement(t('optimisations.card.confirmed', { code: optimisation.code }));
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    }
  }

  async function reject(optimisation: Optimisation, reason: string): Promise<void> {
    try {
      await endpoints.decideElement(missionId, optimisation.id, {
        decision: 'reject',
        ...(reason === '' ? {} : { reason }),
      });
      setAnnouncement(t('optimisations.card.rejected', { code: optimisation.code }));
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    }
  }

  function select(id: string): void {
    setSelectedId(id);
    // Le détail de l'optimisation est plus bas : le focus s'y place pour le clavier et les lecteurs d'écran.
    const heading = document.getElementById(`opt-${id}`);
    heading?.scrollIntoView({ block: 'nearest' });
    heading?.focus();
  }

  if (isValidator) {
    return (
      <div className="stack-lg">
        <h1>{t('optimisations.heading')}</h1>
        <Notice tone="info">{t('optimisations.validatorNotice')}</Notice>
      </div>
    );
  }

  if (loaded.status === 'locked') {
    return (
      <div className="stack-lg" data-testid="optimisations-locked">
        <h1>{t('optimisations.heading')}</h1>
        <p className="muted">{t('optimisations.intro')}</p>
        <Notice tone="info" role="status">
          {t('optimisations.locked')}{' '}
          <Link href={`/missions/${missionId}/validation`}>{t('optimisations.lockedLink')}</Link>
        </Notice>
      </div>
    );
  }

  const running = activeRun(runs, 'optimisations');
  const overview = loaded.status === 'ready' ? loaded.overview : null;
  // Décisions du validateur (WP-23) : une optimisation refusée n'entre plus dans les contrôles.
  const validatorDecisions = new Map(
    (overview?.validatorDecisions ?? []).map((d) => [d.optimisationId, d] as const),
  );
  const refused = new Set(
    [...validatorDecisions.values()]
      .filter((d) => d.value === 'rejected')
      .map((d) => d.optimisationId),
  );
  const failures = overview?.lastRun?.failures ?? [];
  const findingCount = confirmedFindingCount(model);
  const untreated = untreatedConfirmedFindings(model);
  const issues = model === null ? null : toBeIssues(model, { ignoreIds: refused });
  const pending = optimisations.filter((o) => o.status.value === 'hypothesis').length;
  const confirmedCount = optimisations.length - pending;

  return (
    <div className="stack-lg" data-testid="optimisations-page">
      <div className="stack-sm">
        <h1>{t('optimisations.heading')}</h1>
        <p className="muted">{t('optimisations.intro')}</p>
        {overview !== null ? (
          <p className="muted small" data-testid="optimisations-summary">
            {t('optimisations.summary', {
              findings: findingCount,
              untreated,
              total: optimisations.length,
              pending,
              confirmed: confirmedCount,
            })}
          </p>
        ) : null}
      </div>

      {canEdit ? (
        <div className="stack-sm">
          <div className="row">
            <Button
              isDisabled={running !== null || untreated === 0}
              onPress={() => void start()}
              data-testid="run-optimisations"
            >
              {optimisations.length === 0 ? t('optimisations.run') : t('optimisations.rerun')}
            </Button>
          </div>
          <p className="muted small">{t('optimisations.runHelp')}</p>
        </div>
      ) : null}

      {running !== null ? (
        <div role="status" className="stack-sm" data-testid="optimisations-progress">
          <ProgressMeter
            announce
            value={running.progress / 100}
            label={t('optimisations.progress')}
            valueText={t('optimisations.progressText', { percent: running.progress })}
          />
        </div>
      ) : null}

      <p
        role="status"
        className="small pr-visually-hidden"
        data-testid="optimisations-announcement"
      >
        {announcement}
      </p>

      {failures.length > 0 && running === null ? (
        <Notice tone="warning" role="alert">
          <p className="strong">{t('optimisations.failuresHeading')}</p>
          <ul className="plain">
            {failures.map((failure) => (
              <li key={`${failure.code}-${failure.error}`} data-testid="optimisations-failure">
                {t('optimisations.failureItem', { code: failure.code, error: failure.error })}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      {loaded.status === 'loading' ? <p role="status">{t('optimisations.loading')}</p> : null}
      {loaded.status === 'error' ? (
        <Notice tone="danger" role="alert">
          {loaded.message}
        </Notice>
      ) : null}

      {overview !== null && findingCount === 0 && optimisations.length === 0 ? (
        <div data-testid="optimisations-need-findings">
          <Notice tone="info" role="status">
            {t('optimisations.needFindings')}{' '}
            <Link href={`/missions/${missionId}/diagnostic`}>
              {t('optimisations.needFindingsLink')}
            </Link>
          </Notice>
        </div>
      ) : null}
      {overview !== null && findingCount > 0 && untreated === 0 && optimisations.length === 0 ? (
        <Notice tone="info" role="status">
          {t('optimisations.allTreated')}
        </Notice>
      ) : null}
      {overview !== null &&
      findingCount > 0 &&
      untreated > 0 &&
      optimisations.length === 0 &&
      running === null ? (
        <Notice tone="info" role="status">
          {t('optimisations.empty')}
        </Notice>
      ) : null}

      {model !== null && optimisations.length > 0 ? (
        <>
          <IssuesNotice model={model} ignoreIds={refused} />

          <section aria-labelledby="matrix-heading" className="stack" data-testid="matrix-section">
            <h2 id="matrix-heading" className="h3">
              {t('optimisations.matrix.heading')}
            </h2>
            <GainEffortMatrix points={points} selectedId={selectedId} onSelect={select} />
          </section>

          <section aria-labelledby="list-heading" className="stack" data-testid="optimisation-list">
            <div className="row row-between">
              <h2 id="list-heading" className="h3">
                {t('optimisations.list.heading')}
              </h2>
              <span className="muted small">
                {t('optimisations.list.count', { count: optimisations.length })}
              </span>
            </div>
            <ul className="plain stack">
              {optimisations.map((o) => (
                <li key={o.id}>
                  <OptimisationCard
                    optimisation={o}
                    all={optimisations}
                    model={model}
                    missionId={missionId}
                    canEdit={canEdit}
                    selected={selectedId === o.id}
                    validatorDecision={validatorDecisions.get(o.id) ?? null}
                    onConfirm={confirm}
                    onReject={reject}
                  />
                </li>
              ))}
            </ul>
          </section>

          <section
            aria-labelledby="submit-heading"
            className="card-soft stack-sm"
            data-testid="to-be-submit"
          >
            <h2 id="submit-heading" className="h4">
              {t('optimisations.submit.heading')}
            </h2>
            <p className="muted small">{t('optimisations.submit.help')}</p>
            <p className="small" data-testid="to-be-counts">
              {t('optimisations.submit.counts', { confirmed: confirmedCount, pending })}
            </p>
            {canEdit ? (
              <div className="row">
                <SubmitToValidator missionId={missionId} kind={TO_BE} />
                <Link
                  href={`/missions/${missionId}/validation`}
                  className="pr-button pr-button--secondary"
                >
                  {t('cartography.asIs.validationLink')}
                </Link>
              </div>
            ) : (
              <Notice tone="info">{t('optimisations.submit.readOnly')}</Notice>
            )}
            {issues !== null && issues.blockers.length > 0 ? (
              <p className="small muted" data-testid="to-be-blocked">
                {t(`validation.submit.blockerToBe.${issues.blockers[0] ?? 'NO_OPTIMISATION'}`)}
              </p>
            ) : null}
          </section>
        </>
      ) : null}

      {model !== null && (optimisations.length > 0 || untreated > 0) ? (
        <DialoguePanel
          missionId={missionId}
          model={model}
          diagram={ROOT_DIAGRAM}
          selectedId={null}
          canEdit={canEdit}
          selfId={self.id}
          thread={THREAD}
        />
      ) : null}
    </div>
  );
}
