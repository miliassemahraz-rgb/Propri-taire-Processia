'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  GenerationDetailDto,
  GenerationDto,
  GenerationOverviewDto,
  GenerationStatusDto,
} from '@processia/contracts';
import { t } from '@processia/i18n';
import {
  Button,
  DataTable,
  Notice,
  ProgressMeter,
  StatusBadge,
  TextField,
  showToast,
  type BadgeTone,
} from '@processia/ui';
import { ApiRequestError } from '../lib/api';
import { useCollab } from '../lib/collab';
import { endpoints } from '../lib/endpoints';
import { errorMessage } from '../lib/errors';
import { formatDateTime } from '../lib/format';
import { useMission } from './mission-frame';

const POLL_MS = 2000;
const ACTIVE: readonly GenerationStatusDto[] = [
  'planning',
  'plan_ready',
  'writing',
  'checking',
  'fixing',
];
const WORKING: readonly GenerationStatusDto[] = ['planning', 'writing', 'checking', 'fixing'];

type Loaded =
  | { status: 'loading' }
  | { status: 'locked' }
  | { status: 'error'; message: string }
  | { status: 'ready'; overview: GenerationOverviewDto; current: GenerationDetailDto | null };

const TONES: Record<GenerationStatusDto, BadgeTone> = {
  planning: 'info',
  plan_ready: 'warning',
  writing: 'info',
  checking: 'info',
  fixing: 'info',
  paused_budget: 'warning',
  failed: 'danger',
  completed: 'success',
  cancelled: 'neutral',
};

const euros = (value: number): string =>
  new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(
    value,
  );

function parseCap(text: string): number | null {
  const value = Number(text.replace(',', '.'));
  return Number.isFinite(value) && value > 0 ? value : null;
}

function StatusLabel({ status }: { status: GenerationStatusDto }) {
  return <StatusBadge tone={TONES[status]}>{t(`generation.status.${status}`)}</StatusBadge>;
}

/**
 * Page « Génération » (WP-33, spécification increment-2 section 7) : le plan et son estimation de
 * coût, la progression tâche par tâche, le coût consommé face au plafond, les contrôles du bac à
 * sable et la relance après une pause ou un échec. L'IA écrit dans l'espace de travail Git de la
 * mission, jamais dans le modèle : la page ne fait que piloter l'agent et afficher son journal.
 */
export function GenerationPage() {
  const mission = useMission();
  const missionId = mission.id;
  const { canEdit } = useCollab();
  const isValidator = mission.myRole === 'validator';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [capText, setCapText] = useState('');
  const [capError, setCapError] = useState(false);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const overview = await endpoints.generationOverview(missionId);
      const latest = overview.generations[0];
      const current =
        latest === undefined ? null : await endpoints.generation(missionId, latest.id);
      setLoaded({ status: 'ready', overview, current });
      setCapText((previous) =>
        previous === '' ? String(overview.capEurDefault).replace('.', ',') : previous,
      );
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'PHASE_LOCKED') {
        setLoaded({ status: 'locked' });
        return;
      }
      setLoaded((previous) =>
        previous.status === 'ready' ? previous : { status: 'error', message: errorMessage(error) },
      );
    }
  }, [missionId]);

  useEffect(() => {
    if (isValidator) return;
    void reload();
  }, [isValidator, reload]);

  // Suivi : la page relit l'état tant qu'une génération travaille.
  const working =
    loaded.status === 'ready' && loaded.current !== null && WORKING.includes(loaded.current.status);
  useEffect(() => {
    if (!working) return;
    timer.current = setTimeout(() => void reload(), POLL_MS);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [working, loaded, reload]);

  async function act(
    action: (cap: number | undefined) => Promise<GenerationDto>,
    message: string,
    withCap: boolean,
  ): Promise<void> {
    const cap = parseCap(capText);
    if (withCap && cap === null) {
      setCapError(true);
      return;
    }
    setCapError(false);
    setBusy(true);
    try {
      await action(withCap ? (cap ?? undefined) : undefined);
      showToast({ tone: 'info', title: message });
      await reload();
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  if (isValidator) {
    return (
      <div className="stack-lg">
        <h1>{t('generation.heading')}</h1>
        <Notice tone="info">{t('generation.validatorNotice')}</Notice>
      </div>
    );
  }

  if (loaded.status === 'locked') {
    return (
      <div className="stack-lg" data-testid="generation-locked">
        <h1>{t('generation.heading')}</h1>
        <p className="muted">{t('generation.intro')}</p>
        <Notice tone="info" role="status">
          {t('errors.PHASE_LOCKED')}
        </Notice>
      </div>
    );
  }

  const overview = loaded.status === 'ready' ? loaded.overview : null;
  const current = loaded.status === 'ready' ? loaded.current : null;
  const hasActive = overview?.generations.some((g) => ACTIVE.includes(g.status)) ?? false;
  const canStart =
    canEdit &&
    overview !== null &&
    !hasActive &&
    // Une génération en pause ou en échec se relance ou s'abandonne avant d'en commencer une autre.
    !(current !== null && ['paused_budget', 'failed'].includes(current.status)) &&
    overview.headVersion > 0 &&
    overview.coherenceErrors === 0 &&
    overview.headVersion !== overview.generatedVersion;
  const writes = current?.tasks.filter((task) => task.kind === 'write') ?? [];
  const doneWrites = writes.filter((task) => task.status === 'done').length;
  const resumable = current !== null && ['paused_budget', 'failed'].includes(current.status);

  return (
    <div className="stack-lg" data-testid="generation-page">
      <div className="stack-sm">
        <h1>{t('generation.heading')}</h1>
        <p className="muted">{t('generation.intro')}</p>
        {overview !== null && overview.simulatedChecks ? (
          <Notice tone="warning" role="status">
            {t('generation.simulatedChecks')}
          </Notice>
        ) : null}
      </div>

      {loaded.status === 'loading' ? <p role="status">{t('generation.loading')}</p> : null}
      {loaded.status === 'error' ? (
        <Notice tone="danger" role="alert">
          {loaded.message}
        </Notice>
      ) : null}

      {overview !== null ? (
        <section className="stack-sm" aria-labelledby="generation-start">
          <h2 id="generation-start">{t('generation.estimateHeading')}</h2>
          {overview.headVersion === 0 ? (
            <Notice tone="info" role="status">
              {t('generation.noVersion')}
            </Notice>
          ) : (
            <p className="muted small" data-testid="generation-version">
              {t('generation.version', {
                head: overview.headVersion,
                generated: overview.generatedVersion,
              })}
            </p>
          )}
          {overview.coherenceErrors > 0 ? (
            <Notice tone="warning" role="alert">
              {t('generation.incoherent', { count: overview.coherenceErrors })}
            </Notice>
          ) : null}
          {overview.estimate !== null ? (
            <p data-testid="generation-estimate">
              {t('generation.estimate', {
                expected: euros(overview.estimate.expectedEur),
                low: euros(overview.estimate.lowEur),
                high: euros(overview.estimate.highEur),
                tasks: overview.estimate.tasks,
                cap: euros(overview.capEurDefault),
                relaunches: overview.estimate.relaunches,
              })}
            </p>
          ) : null}
          {canStart ? (
            <div className="stack-sm">
              <TextField
                label={t('generation.capLabel')}
                description={t('generation.capHelp')}
                value={capText}
                onChange={setCapText}
                inputMode="numeric"
                isInvalid={capError}
                errorMessage={capError ? t('generation.capInvalid') : undefined}
                data-testid="generation-cap"
              />
              <div className="row">
                <Button
                  isDisabled={busy}
                  onPress={() =>
                    void act(
                      (cap) => endpoints.startGeneration(missionId, cap),
                      t('generation.started'),
                      true,
                    )
                  }
                  data-testid="generation-start"
                >
                  {t('generation.start')}
                </Button>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {current !== null ? (
        <section
          className="stack-sm"
          aria-labelledby="generation-current"
          data-testid="generation-current"
        >
          <h2 id="generation-current">{t('generation.currentHeading')}</h2>
          <p>
            <StatusLabel status={current.status} />
          </p>
          <div role="status" data-testid="generation-progress">
            <ProgressMeter
              announce={WORKING.includes(current.status)}
              value={writes.length === 0 ? 0 : doneWrites / writes.length}
              label={t('generation.progress')}
              valueText={t('generation.progressText', { done: doneWrites, total: writes.length })}
            />
          </div>
          <div data-testid="generation-cost">
            <ProgressMeter
              value={current.capEur === 0 ? 0 : Math.min(1, current.spentEur / current.capEur)}
              label={t('generation.costMeter')}
              valueText={t('generation.costMeterText', {
                spent: euros(current.spentEur),
                cap: euros(current.capEur),
              })}
            />
            <p className="muted small">
              {t('generation.cost', {
                spent: euros(current.spentEur),
                cap: euros(current.capEur),
                version: current.modelVersion,
                total: euros(current.versionCostEur),
              })}
            </p>
          </div>

          {current.status === 'paused_budget' ? (
            <Notice tone="warning" role="status">
              <span data-testid="generation-paused">{t('generation.paused')}</span>
            </Notice>
          ) : null}
          {current.status === 'failed' ? (
            <Notice tone="danger" role="alert">
              {failureReason(current.errorCode) ??
                t('generation.failedNotice', { code: current.errorCode ?? 'INTERNAL' })}
            </Notice>
          ) : null}
          {Object.keys(current.fixRounds).length > 0 ? (
            <p className="muted small" data-testid="generation-fix-rounds">
              {t('generation.fixRounds', {
                rounds: Object.entries(current.fixRounds)
                  .map(([check, rounds]) => `${check} : ${rounds}`)
                  .join(', '),
              })}
            </p>
          ) : null}

          {canEdit ? (
            <div className="stack-sm">
              {resumable ? (
                <TextField
                  label={t('generation.capLabel')}
                  description={t('generation.capHelp')}
                  value={capText}
                  onChange={setCapText}
                  inputMode="numeric"
                  isInvalid={capError}
                  errorMessage={capError ? t('generation.capInvalid') : undefined}
                  data-testid="generation-resume-cap"
                />
              ) : null}
              <div className="row">
                {current.status === 'plan_ready' ? (
                  <Button
                    isDisabled={busy}
                    onPress={() =>
                      void act(
                        () => endpoints.approveGeneration(missionId, current.id),
                        t('generation.approved'),
                        false,
                      )
                    }
                    data-testid="generation-approve"
                  >
                    {t('generation.approve')}
                  </Button>
                ) : null}
                {resumable ? (
                  <Button
                    isDisabled={busy}
                    onPress={() =>
                      void act(
                        (cap) => endpoints.resumeGeneration(missionId, current.id, cap),
                        t('generation.resumed'),
                        true,
                      )
                    }
                    data-testid="generation-resume"
                  >
                    {t('generation.resume')}
                  </Button>
                ) : null}
                {current.status === 'plan_ready' || resumable ? (
                  <Button
                    variant="secondary"
                    isDisabled={busy}
                    onPress={() =>
                      void act(
                        () => endpoints.cancelGeneration(missionId, current.id),
                        t('generation.cancelled'),
                        false,
                      )
                    }
                  >
                    {t('generation.cancel')}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}

          {current.planSummary !== null ? (
            <div className="stack-sm">
              <h3>{t('generation.planHeading')}</h3>
              <p data-testid="generation-plan-summary">{current.planSummary}</p>
            </div>
          ) : null}

          {current.tasks.length > 0 ? (
            <div className="stack-sm">
              <h3>{t('generation.tasksHeading')}</h3>
              <DataTable caption={t('generation.tasksCaption')}>
                <thead>
                  <tr>
                    <th scope="col">{t('generation.col.key')}</th>
                    <th scope="col">{t('generation.col.title')}</th>
                    <th scope="col">{t('generation.col.files')}</th>
                    <th scope="col">{t('generation.col.status')}</th>
                    <th scope="col">{t('generation.col.commit')}</th>
                    <th scope="col">{t('generation.col.cost')}</th>
                  </tr>
                </thead>
                <tbody>
                  {current.tasks.map((task) => (
                    <tr key={task.id} data-testid="generation-task">
                      <th scope="row">{task.key}</th>
                      <td>
                        {task.title}
                        <span className="muted small"> ({t(`generation.kind.${task.kind}`)})</span>
                      </td>
                      <td>
                        {t('generation.files', {
                          count: Math.max(task.plannedFiles.length, task.changedPaths.length),
                        })}
                      </td>
                      <td>{t(`generation.taskStatus.${task.status}`)}</td>
                      <td>
                        {task.commit === null ? t('generation.noCommit') : task.commit.slice(0, 8)}
                      </td>
                      <td>{euros(task.costEur)}</td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </div>
          ) : null}

          {current.checks.length > 0 ? (
            <div className="stack-sm">
              <h3>{t('generation.checksHeading')}</h3>
              <ul className="plain">
                {current.checks.map((check) => (
                  <li key={check.round} data-testid="generation-check">
                    {t('generation.check', {
                      round: check.round,
                      status: t(`generation.checkStatus.${check.status}`),
                      commit: check.revision,
                    })}
                    {check.simulated ? ` (${t('generation.checkSimulated')})` : ''}
                    <ul className="plain small muted">
                      {check.steps.map((step) => (
                        <li key={`${check.round}-${step.command}`}>
                          {t('generation.step', {
                            command: step.script ?? step.command,
                            status: t(`generation.stepStatus.${step.status}`),
                          })}
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ) : null}

      {overview !== null && overview.generations.length > 1 ? (
        <section className="stack-sm" aria-labelledby="generation-history">
          <h2 id="generation-history">{t('generation.historyHeading')}</h2>
          <DataTable caption={t('generation.historyCaption')}>
            <thead>
              <tr>
                <th scope="col">{t('generation.historyCol.created')}</th>
                <th scope="col">{t('generation.historyCol.version')}</th>
                <th scope="col">{t('generation.historyCol.status')}</th>
                <th scope="col">{t('generation.historyCol.cost')}</th>
                <th scope="col">{t('generation.historyCol.relaunch')}</th>
              </tr>
            </thead>
            <tbody>
              {overview.generations.map((generation) => (
                <tr key={generation.id}>
                  <th scope="row">{formatDateTime(generation.createdAt)}</th>
                  <td>{generation.modelVersion}</td>
                  <td>
                    <StatusLabel status={generation.status} />
                  </td>
                  <td>{euros(generation.spentEur)}</td>
                  <td>
                    {generation.resumesId === null ? t('generation.no') : t('generation.yes')}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        </section>
      ) : null}
      <Link className="small" href={`/missions/${missionId}`}>
        {t('shell.nav.dashboard')}
      </Link>
    </div>
  );
}

/** Explication d'un code d'échec connu de l'interface ; `null` pour les autres (message générique). */
function failureReason(code: string | null): string | null {
  switch (code) {
    case 'BUDGET_EXCEEDED':
      return t('generation.failureReason.BUDGET_EXCEEDED');
    case 'TIMEOUT':
      return t('generation.failureReason.TIMEOUT');
    case 'STALE':
      return t('generation.failureReason.STALE');
    case 'JOB_ENQUEUE_FAILED':
      return t('generation.failureReason.JOB_ENQUEUE_FAILED');
    default:
      return null;
  }
}
