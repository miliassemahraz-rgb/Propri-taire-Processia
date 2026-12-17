'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  GenerationCheckDto,
  GenerationCheckFindingDto,
  GenerationCheckStepDto,
  GenerationDetailDto,
  GenerationDiffDto,
  GenerationDto,
  GenerationOverviewDto,
  GenerationStatusDto,
} from '@processia/contracts';
import { t } from '@processia/i18n';
import {
  Button,
  Checkbox,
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
import { useMode } from '../lib/mode';
import {
  findingText,
  findingWhere,
  keyedValue,
  reviewKey,
  stepLabels,
  type Keyed,
} from '../lib/generation-view';
import { useMission } from './mission-frame';

const POLL_MS = 2000;
const ACTIVE: readonly GenerationStatusDto[] = [
  'planning',
  'plan_ready',
  'writing',
  'checking',
  'fixing',
  'reviewing',
];
const WORKING: readonly GenerationStatusDto[] = [
  'planning',
  'writing',
  'checking',
  'fixing',
  'reviewing',
];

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
  reviewing: 'info',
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
  const { mode } = useMode();
  const isValidator = mission.myRole === 'validator';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [capText, setCapText] = useState('');
  const [capError, setCapError] = useState(false);
  const [busy, setBusy] = useState(false);
  // Différence ouverte et acquittement valent pour UNE révision relue : le rafraîchissement
  // (suivi) qui apporte une autre génération ou une autre révision les remet à zéro.
  const [diffState, setDiffState] = useState<Keyed<GenerationDiffDto | null> | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [acknowledgedState, setAcknowledgedState] = useState<Keyed<boolean> | null>(null);
  const [correction, setCorrection] = useState('');
  const [correctionError, setCorrectionError] = useState(false);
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

  const shown = loaded.status === 'ready' ? loaded.current : null;
  const currentKey = reviewKey(shown);
  const diff = keyedValue(diffState, currentKey, null);
  const acknowledged = keyedValue(acknowledgedState, currentKey, false);
  const setAcknowledged = (value: boolean): void =>
    setAcknowledgedState({ key: currentKey, value });

  async function loadDiff(generationId: string): Promise<void> {
    setDiffLoading(true);
    try {
      const loadedDiff = await endpoints.generationDiff(missionId, generationId);
      setDiffState({ key: currentKey, value: loadedDiff });
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    } finally {
      setDiffLoading(false);
    }
  }

  async function approveCode(generationId: string): Promise<void> {
    setBusy(true);
    try {
      await endpoints.approveGenerationCode(missionId, generationId, acknowledged);
      showToast({ tone: 'info', title: t('generation.decision.codeApproved') });
      await reload();
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  async function requestCorrection(generationId: string): Promise<void> {
    const message = correction.trim();
    if (message === '') {
      setCorrectionError(true);
      return;
    }
    setCorrectionError(false);
    const cap = parseCap(capText);
    setBusy(true);
    try {
      await endpoints.requestGenerationCorrection(
        missionId,
        generationId,
        message,
        cap ?? undefined,
      );
      showToast({ tone: 'info', title: t('generation.decision.correctionRequested') });
      setCorrection('');
      setAcknowledgedState(null);
      setDiffState(null);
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
          <h2 id="generation-start">
            {overview.estimate !== null
              ? t('generation.estimateHeading')
              : t('generation.versionHeading')}
          </h2>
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
          <div data-testid="generation-progress">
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
            <ChecksBlock checks={current.checks} expert={mode === 'expert'} />
          ) : null}

          {current.review !== null ? (
            <section
              className="stack-sm"
              aria-labelledby="generation-review"
              data-testid="generation-review"
            >
              <h3 id="generation-review">{t('generation.review.heading')}</h3>
              <p className="muted small">{t('generation.review.intro')}</p>
              <p>
                <StatusBadge
                  tone={
                    current.review.verdict === 'ok'
                      ? 'success'
                      : current.review.verdict === 'blocking'
                        ? 'danger'
                        : 'warning'
                  }
                >
                  {t(`generation.review.verdict.${current.review.verdict}`)}
                </StatusBadge>
              </p>
              <p>{current.review.summary}</p>
              {current.review.findings.length === 0 ? (
                <p className="muted">{t('generation.review.none')}</p>
              ) : (
                <ul className="plain stack-sm">
                  {current.review.findings.map((finding, index) => (
                    <li key={`${finding.title}-${index}`} data-testid="generation-review-finding">
                      <strong>
                        {t('generation.review.finding', {
                          severity: t(`generation.review.severity.${finding.severity}`),
                          title: finding.title,
                        })}
                      </strong>{' '}
                      <span className="muted small">
                        (
                        {t(
                          `generation.review.category.${finding.category}` as 'generation.review.category.quality',
                        )}
                        )
                      </span>
                      {finding.path !== null ? (
                        <p className="small muted">
                          {t('generation.review.findingPath', { path: finding.path })}
                        </p>
                      ) : null}
                      <p className="small">{finding.detail}</p>
                      <p className="small muted">
                        {t('generation.review.recommendation', { text: finding.recommendation })}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ) : null}

          {current.status === 'completed' ? (
            <section
              className="stack-sm"
              aria-labelledby="generation-diff"
              data-testid="generation-diff"
            >
              <h3 id="generation-diff">{t('generation.diff.heading')}</h3>
              {diff === null ? (
                <div className="row">
                  <Button
                    variant="secondary"
                    isDisabled={diffLoading}
                    onPress={() => void loadDiff(current.id)}
                    data-testid="generation-diff-load"
                  >
                    {diffLoading ? t('generation.diff.loading') : t('generation.diff.load')}
                  </Button>
                </div>
              ) : (
                <>
                  <p className="small muted">
                    {t('generation.diff.summary', {
                      files: diff.files.length,
                      additions: diff.additions,
                      deletions: diff.deletions,
                    })}
                  </p>
                  {diff.files.map((file) => (
                    <details
                      key={file.path}
                      className="diff-file"
                      data-testid="generation-diff-file"
                    >
                      <summary>
                        {t('generation.diff.file', {
                          path: file.path,
                          status: t(`generation.diff.status.${file.status}`),
                          additions: file.additions,
                          deletions: file.deletions,
                        })}
                      </summary>
                      {file.binary ? (
                        <p className="small muted">{t('generation.diff.binary')}</p>
                      ) : (
                        <pre
                          className="diff-patch"
                          // Région défilante : le clavier doit pouvoir la faire défiler (axe).
                          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                          tabIndex={0}
                          aria-label={t('generation.diff.region', { path: file.path })}
                        >
                          {file.patch}
                        </pre>
                      )}
                      {file.truncated ? (
                        <p className="small muted">{t('generation.diff.truncated')}</p>
                      ) : null}
                    </details>
                  ))}
                </>
              )}
            </section>
          ) : null}

          {current.status === 'completed' ? (
            <section
              className="stack-sm"
              aria-labelledby="generation-decision"
              data-testid="generation-decision"
            >
              <h3 id="generation-decision">{t('generation.decision.heading')}</h3>
              <p className="muted small">{t('generation.decision.intro')}</p>
              {current.decisions.map((decision) => (
                <p key={`${decision.createdAt}-${decision.decision}`} className="small">
                  {decision.decision === 'approved'
                    ? t('generation.decision.approvedOn', {
                        date: formatDateTime(decision.createdAt),
                        revision: decision.revision,
                      })
                    : t('generation.decision.correctionOn', {
                        date: formatDateTime(decision.createdAt),
                        message: decision.message ?? '',
                      })}
                </p>
              ))}
              <p data-testid="generation-recette">
                {current.recette.allowed
                  ? t('generation.recette.allowed', { revision: current.recette.revision ?? '' })
                  : t(`generation.recette.${current.recette.reason ?? 'NOT_APPROVED'}`)}
              </p>
              {canEdit && current.review !== null && !current.recette.allowed ? (
                <div className="stack-sm">
                  {current.review.blockingFindings > 0 ? (
                    <Checkbox
                      isSelected={acknowledged}
                      onChange={setAcknowledged}
                      data-testid="generation-acknowledge"
                    >
                      {t('generation.decision.acknowledge', {
                        count: current.review.blockingFindings,
                      })}
                    </Checkbox>
                  ) : null}
                  <div className="row">
                    <Button
                      isDisabled={busy || (current.review.blockingFindings > 0 && !acknowledged)}
                      onPress={() => void approveCode(current.id)}
                      data-testid="generation-approve-code"
                    >
                      {t('generation.decision.approveCode')}
                    </Button>
                  </div>
                  <TextField
                    label={t('generation.decision.correctionLabel')}
                    description={t('generation.decision.correctionHelp')}
                    value={correction}
                    onChange={setCorrection}
                    multiline
                    isInvalid={correctionError}
                    errorMessage={
                      correctionError ? t('generation.decision.correctionInvalid') : undefined
                    }
                    data-testid="generation-correction"
                  />
                  <div className="row">
                    <Button
                      variant="secondary"
                      isDisabled={busy}
                      onPress={() => void requestCorrection(current.id)}
                      data-testid="generation-request-correction"
                    >
                      {t('generation.decision.requestCorrection')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </section>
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
    case 'CORRECTION_NO_CHANGE':
      return t('generation.failureReason.CORRECTION_NO_CHANGE');
    case 'CORRECTION_REFUSED':
      return t('generation.failureReason.CORRECTION_REFUSED');
    default:
      return null;
  }
}

/** Un constat des contrôles de Processia : catégorie, texte construit depuis son code, emplacement. */
/** Contrôles : le dernier passage en tableau, les précédents repliés (un `details` par passage). */
function ChecksBlock({ checks, expert }: { checks: GenerationCheckDto[]; expert: boolean }) {
  const ordered = [...checks].sort(
    (a, b) => b.round - a.round || b.createdAt.localeCompare(a.createdAt),
  );
  const [latest, ...previous] = ordered;
  if (latest === undefined) return null;
  return (
    <div className="stack-sm">
      <h3>{t('generation.checksHeading')}</h3>
      <div className="stack-sm" data-testid="generation-check">
        <p>
          <strong>{checkSummary(latest, expert)}</strong>
        </p>
        <CheckBody check={latest} expert={expert} />
      </div>
      {previous.map((check) => (
        <details
          key={`${check.round}-${check.createdAt}`}
          className="check-pass"
          data-testid="generation-check"
        >
          <summary>{checkSummary(check, expert)}</summary>
          <div className="stack-sm">
            <CheckBody check={check} expert={expert} />
          </div>
        </details>
      ))}
    </div>
  );
}

/** Résumé d'un passage ; le hash de la révision n'apparaît qu'en mode Expert. */
function checkSummary(check: GenerationCheckDto, expert: boolean): string {
  const text = expert
    ? t('generation.check', {
        round: check.round,
        status: t(`generation.checkStatus.${check.status}`),
        commit: check.revision,
      })
    : t('generation.checkSimple', {
        round: check.round,
        status: t(`generation.checkStatus.${check.status}`),
      });
  return check.simulated ? `${text} (${t('generation.checkSimulated')})` : text;
}

function CheckBody({ check, expert }: { check: GenerationCheckDto; expert: boolean }) {
  const labels = stepLabels(check.steps, categoryLabel);
  return (
    <>
      {check.steps.length > 0 ? (
        <DataTable caption={t('generation.checkTableCaption', { round: check.round })}>
          <thead>
            <tr>
              <th scope="col">{t('generation.checkColumns.control')}</th>
              <th scope="col">{t('generation.checkColumns.result')}</th>
            </tr>
          </thead>
          <tbody>
            {check.steps.map((step, index) => {
              const label = labels[index];
              const failed = step.status !== 'passed' && step.status !== 'skipped';
              return (
                <tr
                  key={`${check.round}-${step.command}-${step.script ?? ''}-${index}`}
                  data-testid="generation-check-step"
                  data-status={step.status}
                  className={failed ? 'check-step check-step--failed' : 'check-step'}
                >
                  <th scope="row">
                    {label}
                    {expert && step.category !== null ? (
                      <span className="muted small mono"> ({step.script ?? step.command})</span>
                    ) : null}
                  </th>
                  <td>
                    <StatusBadge tone={stepTone(step.status)}>
                      {t(`generation.stepStatus.${step.status}`)}
                    </StatusBadge>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      ) : null}
      {check.findings.length > 0 ? (
        <div data-testid="generation-check-findings">
          <p className="small">{t('generation.findingsHeading')}</p>
          <ul className="plain small muted">
            {check.findings.map((finding, index) => (
              <li key={`${check.round}-f${index}`}>
                <FindingLine finding={finding} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {check.missingDependencies.length > 0 ? (
        <p className="small muted">
          {t('generation.missingDependencies', {
            list: check.missingDependencies.map((dep) => `${dep.name}@${dep.version}`).join(', '),
          })}
        </p>
      ) : null}
    </>
  );
}

function stepTone(status: GenerationCheckStepDto['status']): BadgeTone {
  if (status === 'passed') return 'success';
  if (status === 'skipped') return 'neutral';
  return 'danger';
}

function FindingLine({ finding }: { finding: GenerationCheckFindingDto }) {
  const where = findingWhere(finding);
  return (
    <>
      {where === null
        ? t('generation.finding.lineNoWhere', {
            category: categoryLabel(finding.check),
            text: findingText(finding),
          })
        : t('generation.finding.line', {
            category: categoryLabel(finding.check),
            text: findingText(finding),
            where,
          })}
    </>
  );
}

/** Libellé d'une catégorie de contrôle (liste fermée côté serveur). */
function categoryLabel(category: string): string {
  return t(`generation.category.${category}` as 'generation.category.build');
}
