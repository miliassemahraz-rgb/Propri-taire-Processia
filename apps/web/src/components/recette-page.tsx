'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  RecetteCorrectionDto,
  RecetteDetailDto,
  RecetteOverviewDto,
  RecetteScenarioDto,
  RecetteScenarioStatusDto,
  RecetteStatusDto,
} from '@processia/contracts';
import { t } from '@processia/i18n';
import {
  Button,
  DataTable,
  Dialog,
  Notice,
  ProgressMeter,
  Select,
  StatusBadge,
  Tabs,
  TextField,
  showToast,
  type BadgeTone,
} from '@processia/ui';
import { ApiRequestError } from '../lib/api';
import { useCollab } from '../lib/collab';
import { endpoints } from '../lib/endpoints';
import { errorMessage } from '../lib/errors';
import { formatDateTime } from '../lib/format';
import { scenarioHeading, stepText } from '../lib/recette-view';
import { useMode } from '../lib/mode';
import { useMission } from './mission-frame';

type Loaded =
  | { status: 'loading' }
  | { status: 'locked' }
  | { status: 'error'; message: string }
  | { status: 'ready'; overview: RecetteOverviewDto };

const POLL_MS = 2000;
const TAB = {
  scenarios: 'scenarios',
  accounts: 'accounts',
  data: 'data',
  corrections: 'corrections',
  versions: 'versions',
} as const;
/** Même point de rupture que `.recette-layout` (globals.css) : en dessous, le scénario est un dialogue. */
const NARROW_QUERY = '(max-width: 1000px)';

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

const STATUS_TONES: Record<RecetteScenarioStatusDto, BadgeTone> = {
  todo: 'neutral',
  passed: 'success',
  failed: 'danger',
  blocked: 'warning',
  accepted_with_reserve: 'info',
};

const RECETTE_TONES: Record<RecetteStatusDto, BadgeTone> = {
  open: 'info',
  closed: 'success',
  superseded: 'neutral',
};

const NEEDS_COMMENT: readonly RecetteScenarioStatusDto[] = [
  'failed',
  'blocked',
  'accepted_with_reserve',
];

const RESULT_OPTIONS = (
  ['todo', 'passed', 'failed', 'blocked', 'accepted_with_reserve'] as const
).map((id) => ({ id, label: t(`recette.result.status.${id}`) }));

function ResultBadge({ status }: { status: RecetteScenarioStatusDto }) {
  return (
    <StatusBadge tone={STATUS_TONES[status]}>{t(`recette.result.status.${status}`)}</StatusBadge>
  );
}

/**
 * Page « Recette » (WP-37, spécification increment-2 4.3) : la version de recette sur le code
 * approuvé, les scénarios du modèle à dérouler avec leur résultat, les comptes de test par rôle,
 * les données fictives, les demandes de correction ouvertes par les échecs et la clôture. Rien ici
 * ne modifie le modèle : un échec devient une demande de correction de la génération.
 */
export function RecettePage() {
  const mission = useMission();
  const missionId = mission.id;
  const { canEdit } = useCollab();
  const isValidator = mission.myRole === 'validator';
  const narrow = useNarrowScreen();
  const expert = useMode().mode === 'expert';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [tab, setTab] = useState<string>(TAB.scenarios);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [focusPending, setFocusPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [extra, setExtra] = useState('');
  const [closeComment, setCloseComment] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const overview = await endpoints.recetteOverview(missionId);
      setLoaded({ status: 'ready', overview });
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

  // Suivi : tant qu'une correction est en cours dans la génération, la page relit l'état.
  const running = loaded.status === 'ready' && loaded.overview.correctionRunning;
  useEffect(() => {
    if (!running) return;
    timer.current = setTimeout(() => void reload(), POLL_MS);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [running, loaded, reload]);

  // Un changement de largeur ne rouvre jamais le dialogue : il ne s'ouvre que sur un choix explicite.
  useEffect(() => {
    setDialogOpen(false);
  }, [narrow]);

  // Sur grand écran, le choix d'un scénario (et lui seul) place le focus sur le titre du panneau.
  useEffect(() => {
    if (!focusPending) return;
    setFocusPending(false);
    document.getElementById('recette-panel')?.focus();
  }, [focusPending]);

  async function run<T>(action: () => Promise<T>, message: string | null): Promise<T | null> {
    setBusy(true);
    try {
      const result = await action();
      if (message !== null) showToast({ tone: 'success', title: message });
      await reload();
      return result;
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
      return null;
    } finally {
      setBusy(false);
    }
  }

  if (isValidator) {
    return (
      <div className="stack-lg">
        <h1>{t('recette.heading')}</h1>
        <Notice tone="info">{t('recette.validatorNotice')}</Notice>
      </div>
    );
  }

  if (loaded.status === 'locked') {
    return (
      <div className="stack-lg" data-testid="recette-locked">
        <h1>{t('recette.heading')}</h1>
        <p className="muted">{t('recette.intro')}</p>
        <Notice tone="info">{t('errors.PHASE_LOCKED')}</Notice>
      </div>
    );
  }

  const overview = loaded.status === 'ready' ? loaded.overview : null;
  const current = overview?.current ?? null;
  const open = current?.status === 'open';
  const selected = current?.scenarios.find((s) => s.id === selectedId) ?? null;
  const nextVersion = (overview?.versions[0]?.version ?? 0) + 1;
  const openCorrections = current?.corrections.filter((c) => c.status === 'open') ?? [];
  const pending =
    current === null ? 0 : current.counts.todo + current.counts.failed + current.counts.blocked;
  // Version ouverte sur ce code sans correction en cours : l'état de la version suffit, pas d'avis.
  const showGate =
    overview !== null && (overview.createBlocker !== 'ALREADY_OPEN' || overview.correctionRunning);

  const panel =
    selected === null || current === null ? null : (
      <ScenarioPanel
        key={selected.id}
        scenario={selected}
        entity={selected.definition.entityLabel}
        editable={canEdit && open}
        expert={expert}
        busy={busy}
        onSave={async (status, comment) => {
          // Confirmation en ligne dans le panneau : pas de notification pour chaque résultat.
          const done = await run(
            () =>
              endpoints.recordRecetteResult(missionId, current.id, selected.id, status, comment),
            null,
          );
          return done !== null;
        }}
      />
    );

  const scenariosTab =
    current === null ? null : (
      <div className="recette-layout">
        <section className="stack-sm recette-list" aria-labelledby="recette-list">
          <h2 id="recette-list" className="h4">
            {t('recette.scenarios.heading')}
          </h2>
          {current.scenarios.length === 0 ? (
            <Notice tone="info">{t('recette.scenarios.empty')}</Notice>
          ) : (
            <DataTable caption={t('recette.scenarios.heading')}>
              <thead>
                <tr>
                  <th scope="col">{t('recette.scenarios.columns.scenario')}</th>
                  <th scope="col" className="recette-extra">
                    {t('recette.scenarios.columns.type')}
                  </th>
                  <th scope="col" className="recette-extra">
                    {t('recette.scenarios.columns.roles')}
                  </th>
                  <th scope="col">{t('recette.scenarios.columns.state')}</th>
                  <th scope="col">{t('recette.scenarios.columns.action')}</th>
                </tr>
              </thead>
              <tbody>
                {current.scenarios.map((scenario) => {
                  const heading = scenarioHeading(scenario.definition);
                  return (
                    <tr
                      key={scenario.id}
                      data-testid="recette-scenario-row"
                      data-state={scenario.status}
                      aria-current={scenario.id === selectedId ? 'true' : undefined}
                    >
                      <th scope="row">{heading}</th>
                      <td className="recette-extra">
                        {t(`recette.scenarios.kind.${scenario.kind}`)}
                      </td>
                      <td className="recette-extra">{scenario.definition.roles.join(', ')}</td>
                      <td>
                        <ResultBadge status={scenario.status} />
                      </td>
                      <td>
                        <Button
                          variant="secondary"
                          data-testid="recette-scenario-view"
                          aria-label={t('recette.scenarios.viewLabel', { title: heading })}
                          onPress={() => {
                            setSelectedId(scenario.id);
                            if (narrow) setDialogOpen(true);
                            else setFocusPending(true);
                          }}
                        >
                          {t('recette.scenarios.view')}
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </DataTable>
          )}
        </section>

        {narrow ? (
          <Dialog
            title={selected === null ? '' : scenarioHeading(selected.definition)}
            isOpen={dialogOpen && selected !== null}
            onOpenChange={setDialogOpen}
          >
            {panel}
          </Dialog>
        ) : (
          <section
            className="stack-sm recette-panel"
            aria-labelledby="recette-panel"
            data-testid="recette-panel"
          >
            {selected === null ? (
              <p className="muted">{t('recette.scenarios.select')}</p>
            ) : (
              <>
                <h2 id="recette-panel" className="h4" tabIndex={-1}>
                  {scenarioHeading(selected.definition)}
                </h2>
                {panel}
              </>
            )}
          </section>
        )}
      </div>
    );

  const accountsTab =
    current === null ? null : (
      <section className="stack-sm" aria-labelledby="recette-accounts">
        <h2 id="recette-accounts" className="h4">
          {t('recette.accounts.heading')}
        </h2>
        <p className="muted small">{t('recette.accounts.intro')}</p>
        <DataTable caption={t('recette.accounts.caption')}>
          <thead>
            <tr>
              <th scope="col">{t('recette.accounts.columns.role')}</th>
              <th scope="col">{t('recette.accounts.columns.email')}</th>
              <th scope="col">{t('recette.accounts.columns.password')}</th>
              <th scope="col" className="recette-extra">
                {t('recette.accounts.columns.connection')}
              </th>
            </tr>
          </thead>
          <tbody>
            {current.accounts.map((account) => (
              <tr key={account.roleCode} data-testid="recette-account-row">
                <th scope="row">
                  {account.roleLabel}
                  {account.administrator ? ` (${t('recette.accounts.administrator')})` : ''}
                  {account.external ? ` (${t('recette.accounts.external')})` : ''}
                </th>
                <td className="mono">{account.email}</td>
                <td className="mono">{account.password}</td>
                <td className="recette-extra">
                  {t(`recette.accounts.authentication.${account.authentication}`)}
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </section>
    );

  const dataTab =
    current === null ? null : (
      <section className="stack-sm" aria-labelledby="recette-data">
        <h2 id="recette-data" className="h4">
          {t('recette.data.heading')}
        </h2>
        <p className="muted small">{t('recette.data.intro')}</p>
        {current.datasets.length === 0 ? (
          <p className="muted">{t('recette.data.empty')}</p>
        ) : (
          current.datasets.map((dataset) => (
            <div key={dataset.entityKey} className="stack-sm" data-testid="recette-dataset">
              <h3 className="h5">{dataset.entityLabel}</h3>
              <DataTable caption={t('recette.data.caption', { entity: dataset.entityLabel })}>
                <thead>
                  <tr>
                    <th scope="col">{t('recette.data.label')}</th>
                    {dataset.fields.map((field) => (
                      <th key={field.key} scope="col">
                        {field.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {dataset.records.map((record) => (
                    <tr key={record.label}>
                      <th scope="row">{record.label}</th>
                      {dataset.fields.map((field) => (
                        <td key={field.key}>{String(record.values[field.key] ?? '')}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </div>
          ))
        )}
      </section>
    );

  const correctionsTab =
    current === null ? null : (
      <section className="stack-sm" aria-labelledby="recette-corrections">
        <h2 id="recette-corrections" className="h4">
          {t('recette.corrections.heading')}
        </h2>
        <p className="muted small">{t('recette.corrections.intro')}</p>
        {current.corrections.length === 0 ? (
          <p className="muted" data-testid="recette-corrections-none">
            {t('recette.corrections.none')}
          </p>
        ) : (
          <DataTable caption={t('recette.corrections.caption')}>
            <thead>
              <tr>
                <th scope="col">{t('recette.corrections.columns.scenario')}</th>
                <th scope="col">{t('recette.corrections.columns.message')}</th>
                <th scope="col">{t('recette.corrections.columns.state')}</th>
              </tr>
            </thead>
            <tbody>
              {current.corrections.map((correction) => (
                <tr
                  key={correction.id}
                  data-testid="recette-correction"
                  data-state={correction.status}
                >
                  <th scope="row">{correctionTitle(current, correction)}</th>
                  <td>{correction.message}</td>
                  <td>
                    {t(`recette.corrections.status.${correction.status}`)}
                    {correction.resolvedInVersion === null
                      ? ''
                      : ` ${t('recette.corrections.resolvedIn', { version: correction.resolvedInVersion })}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
        {canEdit && open && openCorrections.length > 0 ? (
          <div className="stack-sm">
            <TextField
              label={t('recette.corrections.extra')}
              multiline
              value={extra}
              onChange={setExtra}
            />
            <div className="row">
              <Button
                isDisabled={busy || overview?.correctionRunning === true}
                data-testid="recette-corrections-handle"
                onPress={() =>
                  void run(
                    () => endpoints.handleRecetteCorrections(missionId, current.id, extra.trim()),
                    t('recette.corrections.handled'),
                  ).then((done) => {
                    if (done !== null) setExtra('');
                  })
                }
              >
                {t('recette.corrections.handle')}
              </Button>
              <Link
                href={`/missions/${missionId}/generation`}
                className="pr-button pr-button--secondary"
              >
                {t('recette.corrections.goGeneration')}
              </Link>
            </div>
          </div>
        ) : null}
      </section>
    );

  const versionsTab = (
    <section className="stack-sm" aria-labelledby="recette-versions">
      <h2 id="recette-versions" className="h4">
        {t('recette.versions.heading')}
      </h2>
      {overview === null || overview.versions.length === 0 ? (
        <p className="muted">{t('recette.versions.none')}</p>
      ) : (
        <DataTable caption={t('recette.versions.caption')}>
          <thead>
            <tr>
              <th scope="col">{t('recette.versions.columns.version')}</th>
              {expert ? (
                <th scope="col" className="recette-extra">
                  {t('recette.versions.columns.revision')}
                </th>
              ) : null}
              <th scope="col">{t('recette.versions.columns.state')}</th>
              <th scope="col">{t('recette.versions.columns.results')}</th>
              <th scope="col" className="recette-extra">
                {t('recette.versions.columns.date')}
              </th>
            </tr>
          </thead>
          <tbody>
            {overview.versions.map((version) => (
              <tr key={version.id} data-testid="recette-version-row">
                <th scope="row">{version.version}</th>
                {expert ? <td className="mono recette-extra">{version.revision}</td> : null}
                <td>
                  <StatusBadge tone={RECETTE_TONES[version.status]}>
                    {t(`recette.status.${version.status}`)}
                  </StatusBadge>
                </td>
                <td>
                  {t('recette.versions.results', {
                    passed: version.counts.passed + version.counts.acceptedWithReserve,
                    failed: version.counts.failed,
                    todo: version.counts.todo + version.counts.blocked,
                  })}
                </td>
                <td className="recette-extra">{formatDateTime(version.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
    </section>
  );

  return (
    <div className="stack-lg" data-testid="recette-page">
      <div className="stack-sm">
        <h1>{t('recette.heading')}</h1>
        <p className="muted">{t('recette.intro')}</p>
      </div>

      {loaded.status === 'loading' ? <p>{t('recette.loading')}</p> : null}
      {loaded.status === 'error' ? (
        <Notice tone="danger" role="alert">
          {loaded.message}
        </Notice>
      ) : null}

      {overview !== null && showGate ? (
        <section className="stack-sm" aria-labelledby="recette-gate" data-testid="recette-gate">
          <h2 id="recette-gate">{t('recette.gate.heading')}</h2>
          {overview.canCreate ? (
            <>
              <Notice tone="success">{t('recette.gate.ready')}</Notice>
              {canEdit ? (
                <div className="row">
                  <Button
                    isDisabled={busy}
                    data-testid="recette-create"
                    onPress={() =>
                      void run(() => endpoints.createRecette(missionId), t('recette.created'))
                    }
                  >
                    {t('recette.create', { version: nextVersion })}
                  </Button>
                </div>
              ) : null}
            </>
          ) : overview.createBlocker !== null ? (
            <>
              {overview.createBlocker === 'ALREADY_OPEN' ? null : (
                <Notice tone={overview.createBlocker === 'UP_TO_DATE' ? 'info' : 'warning'}>
                  {t(`recette.gate.${overview.createBlocker}`)}
                </Notice>
              )}
              {overview.correctionRunning ? (
                <p className="muted small">{t('recette.gate.correctionRunning')}</p>
              ) : null}
              {overview.createBlocker !== 'ALREADY_OPEN' &&
              overview.createBlocker !== 'UP_TO_DATE' ? (
                <div className="row">
                  <Link
                    href={`/missions/${missionId}/generation`}
                    className="pr-button pr-button--secondary"
                  >
                    {t('recette.gate.goGeneration')}
                  </Link>
                </div>
              ) : null}
            </>
          ) : null}
        </section>
      ) : null}

      {current !== null ? (
        <section
          className="stack-sm"
          aria-labelledby="recette-current"
          data-testid="recette-current"
        >
          <h2 id="recette-current">
            {t('recette.currentHeading', { version: current.version })}{' '}
            <StatusBadge tone={RECETTE_TONES[current.status]}>
              {t(`recette.status.${current.status}`)}
            </StatusBadge>
          </h2>
          <p className="muted small">
            {t('recette.currentSummary', { model: current.modelVersion })}
            {expert ? ` ${t('recette.currentRevision', { revision: current.revision })}` : ''}
          </p>
          {open ? (
            <Notice tone={current.envStatus === 'unavailable' ? 'warning' : 'info'}>
              {current.envStatus === 'unavailable'
                ? t('recette.envUnavailable')
                : t('recette.envSimulated')}
            </Notice>
          ) : null}
          {current.invalidScenarios > 0 ? (
            <Notice tone="warning">
              {current.invalidScenarios === 1
                ? t('recette.invalidScenarios_one')
                : t('recette.invalidScenarios_other', { count: current.invalidScenarios })}
            </Notice>
          ) : null}
          <p className="small" data-testid="recette-counts">
            {t('recette.counts', {
              passed: current.counts.passed,
              reserve: current.counts.acceptedWithReserve,
              failed: current.counts.failed,
              blocked: current.counts.blocked,
              todo: current.counts.todo,
              total: current.counts.total,
            })}
          </p>
          <ProgressMeter
            label={t('recette.progressLabel')}
            value={
              current.counts.total === 0
                ? 0
                : (current.counts.passed + current.counts.acceptedWithReserve) /
                  current.counts.total
            }
            tone="success"
          />
        </section>
      ) : null}

      {current !== null ? (
        <Tabs
          label={t('recette.tabs.label')}
          selected={tab}
          onSelectionChange={setTab}
          items={[
            { id: TAB.scenarios, label: t('recette.tabs.scenarios'), content: scenariosTab },
            { id: TAB.accounts, label: t('recette.tabs.accounts'), content: accountsTab },
            { id: TAB.data, label: t('recette.tabs.data'), content: dataTab },
            {
              id: TAB.corrections,
              label: `${t('recette.tabs.corrections')} (${current.corrections.filter((c) => c.status === 'open' || c.status === 'in_progress').length})`,
              content: correctionsTab,
            },
            { id: TAB.versions, label: t('recette.tabs.versions'), content: versionsTab },
          ]}
        />
      ) : overview !== null ? (
        versionsTab
      ) : null}

      {current !== null && canEdit && open ? (
        <section className="stack-sm" aria-labelledby="recette-close" data-testid="recette-close">
          <h2 id="recette-close">{t('recette.close.heading')}</h2>
          <p className="muted small">{t('recette.close.intro')}</p>
          {pending > 0 ? (
            <p className="small" data-testid="recette-close-pending">
              {pending === 1
                ? t('recette.close.pending_one')
                : t('recette.close.pending_other', { count: pending })}
            </p>
          ) : null}
          <TextField
            label={t('recette.close.comment')}
            multiline
            value={closeComment}
            onChange={setCloseComment}
          />
          <div className="row">
            <Button
              isDisabled={busy || pending > 0}
              data-testid="recette-close-action"
              onPress={() =>
                void run(
                  () => endpoints.closeRecette(missionId, current.id, closeComment.trim()),
                  t('recette.close.closed'),
                )
              }
            >
              {t('recette.close.action')}
            </Button>
          </div>
        </section>
      ) : current?.closedAt !== null && current?.closedAt !== undefined ? (
        <p className="small" data-testid="recette-closed">
          {t('recette.close.doneAt', { date: formatDateTime(current.closedAt) })}
        </p>
      ) : null}

      <Link className="small" href={`/missions/${missionId}`}>
        {t('shell.nav.dashboard')}
      </Link>
    </div>
  );
}

function correctionTitle(current: RecetteDetailDto, correction: RecetteCorrectionDto): string {
  const scenario = current.scenarios.find((candidate) => candidate.id === correction.scenarioId);
  return scenario === undefined ? correction.scenarioTitle : scenarioHeading(scenario.definition);
}

function ScenarioPanel({
  scenario,
  entity,
  editable,
  expert,
  busy,
  onSave,
}: {
  scenario: RecetteScenarioDto;
  entity: string;
  editable: boolean;
  expert: boolean;
  busy: boolean;
  onSave: (status: RecetteScenarioStatusDto, comment: string) => Promise<boolean>;
}) {
  const [status, setStatus] = useState<RecetteScenarioStatusDto>(scenario.status);
  const [comment, setComment] = useState(scenario.comment ?? '');
  const [invalid, setInvalid] = useState(false);
  const [saved, setSaved] = useState(false);
  const needsComment = NEEDS_COMMENT.includes(status);

  return (
    <div className="stack-sm" data-testid="recette-scenario-panel">
      {expert ? (
        <p className="muted small">{t('recette.scenarios.marker', { id: scenario.scenarioId })}</p>
      ) : null}
      {scenario.previousStatus !== null ? (
        <p className="small" data-testid="recette-previous">
          {t('recette.scenarios.previous', {
            status: t(`recette.result.status.${scenario.previousStatus}`),
          })}
        </p>
      ) : null}
      <h3 className="h5">{t('recette.step.heading')}</h3>
      <ol className="stack-sm recette-steps" data-testid="recette-steps">
        {scenario.definition.steps.map((step, index) => (
          <li key={`${step.kind}-${String(index)}`}>{stepText(step, entity)}</li>
        ))}
      </ol>
      {editable ? (
        <div className="stack-sm">
          <Select
            label={t('recette.result.state')}
            options={RESULT_OPTIONS}
            value={status}
            onChange={(value) => {
              setStatus(value as RecetteScenarioStatusDto);
              setInvalid(false);
              setSaved(false);
            }}
            placeholder={t('recette.result.state')}
          />
          <TextField
            label={t('recette.result.comment')}
            description={needsComment ? t('recette.result.commentHelp') : undefined}
            multiline
            value={comment}
            onChange={(value) => {
              setComment(value);
              setInvalid(false);
              setSaved(false);
            }}
            isInvalid={invalid}
            errorMessage={invalid ? t('recette.result.commentRequired') : undefined}
          />
          <div className="row">
            <Button
              isDisabled={busy}
              data-testid="recette-result-save"
              onPress={() => {
                if (needsComment && comment.trim() === '') {
                  setInvalid(true);
                  return;
                }
                void onSave(status, comment.trim()).then(setSaved);
              }}
            >
              {t('recette.result.save')}
            </Button>
            {/* Zone live propre au panneau : présente avant le message, qui s'y inscrit. */}
            <p className="small" role="status" data-testid="recette-saved">
              {saved ? t('recette.result.saved') : ''}
            </p>
          </div>
        </div>
      ) : (
        <>
          <h3 className="h5">{t('recette.result.heading')}</h3>
          <p>
            <ResultBadge status={scenario.status} />
          </p>
          {scenario.comment !== null ? <p className="small">{scenario.comment}</p> : null}
          <p className="muted small">{t('recette.result.readOnly')}</p>
        </>
      )}
    </div>
  );
}
