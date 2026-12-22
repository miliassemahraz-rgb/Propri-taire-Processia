'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AppDocumentationDto,
  AppPackageDto,
  EditVersionPlanDto,
  VersionPlanDto,
  VersionsOverviewDto,
} from '@processia/contracts';
import { t, type MessageKey } from '@processia/i18n';
import {
  Button,
  DataTable,
  Dialog,
  Notice,
  Select,
  StatusBadge,
  showToast,
  type BadgeTone,
} from '@processia/ui';
import { ApiRequestError } from '../lib/api';
import { useCollab } from '../lib/collab';
import { endpoints } from '../lib/endpoints';
import { errorMessage } from '../lib/errors';
import { formatDateTime } from '../lib/format';
import { useMission } from './mission-frame';

type Loaded =
  | { status: 'loading' }
  | { status: 'locked' }
  | { status: 'error'; message: string }
  | { status: 'ready'; overview: VersionsOverviewDto };

type Workflow = VersionPlanDto['map']['workflows'][number];

const POLL_MS = 3000;
const PACKAGE_TONES: Record<AppPackageDto['status'], BadgeTone> = {
  building: 'info',
  ready: 'success',
  failed: 'danger',
};

/** Brouillon local : ce que le consultant a changé et n'a pas encore enregistré. */
interface Draft {
  workflows: Record<
    string,
    {
      decision: Workflow['decision'];
      table: string | null;
      stateColumn: string;
      states: Record<string, string | null>;
    }
  >;
  fields: Record<string, string | null>;
}

const fieldKey = (f: { entityKey: string; from: string; to: string }): string =>
  `${f.entityKey}.${f.from}.${f.to}`;

function draftOf(plan: VersionPlanDto): Draft {
  return {
    workflows: Object.fromEntries(
      plan.map.workflows.map((w) => [
        w.workflowId,
        {
          decision: w.decision,
          table: w.table,
          stateColumn: w.stateColumn,
          states: Object.fromEntries(w.states.map((s) => [s.from, s.to])),
        },
      ]),
    ),
    fields: Object.fromEntries(plan.map.fields.map((f) => [fieldKey(f), f.table])),
  };
}

function sameDraft(a: Draft, b: Draft): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function bodyOf(plan: VersionPlanDto, draft: Draft): EditVersionPlanDto {
  return {
    revision: plan.revision,
    workflows: plan.map.workflows.map((w) => {
      const d = draft.workflows[w.workflowId];
      return {
        workflowId: w.workflowId,
        decision: d?.decision ?? w.decision,
        table: d?.table ?? null,
        stateColumn: d?.stateColumn ?? w.stateColumn,
        states: w.states.map((s) => ({ from: s.from, to: d?.states[s.from] ?? null })),
      };
    }),
    fields: plan.map.fields.map((f) => ({
      entityKey: f.entityKey,
      table: draft.fields[fieldKey(f)] ?? null,
      from: f.from,
      to: f.to,
    })),
  };
}

/**
 * Résumé de la documentation d'un paquet, une donnée par ligne : guides, écrans, captures ; sans
 * capture, comment en ajouter ; écrans non retrouvés dans le code.
 */
function DocumentationSummary({ summary }: { summary: AppDocumentationDto }) {
  return (
    <div className="versions-doc small" data-testid="versions-documentation">
      <span>{t('versions.packages.documentedGuides', { count: summary.guides })}</span>
      <span>{t('versions.packages.documentedScreens', { count: summary.screens })}</span>
      <span>{t('versions.packages.documentedCaptures', { count: summary.captures })}</span>
      {summary.captures === 0 ? (
        <span className="muted" data-testid="versions-captures-hint">
          {capturesHint()}
        </span>
      ) : null}
      {summary.screensMissing.length === 0 ? null : (
        <span className="muted">
          {t('versions.packages.screensMissing', { codes: summary.screensMissing.join(', ') })}
        </span>
      )}
    </div>
  );
}

function issueText(issue: VersionPlanDto['issues'][number]): string {
  return t(`versions.plan.issues.${issue.code}`, {
    workflow: issue.workflowKey ?? '',
    state: issue.state ?? '',
    field: issue.field ?? '',
    subject: issue.workflowKey ?? issue.field ?? '',
  });
}

/** Un message dont les emplacements `{tool}`, `{command}` sont des commandes, rendues en `<code>`. */
function withCode(key: MessageKey, commands: Record<string, MessageKey>) {
  return t(key)
    .split(/(\{\w+\})/)
    .map((part, index) => {
      const command = commands[part.slice(1, -1)];
      return part.startsWith('{') && command !== undefined ? (
        <code key={index}>{t(command)}</code>
      ) : (
        part
      );
    });
}

const TOOL = { tool: 'versions.commands.tool' } as const;
const STATUS_COMMAND = { command: 'versions.commands.status' } as const;
const RETIRE_COMMAND = { command: 'versions.commands.retire' } as const;
const CAPTURE_COMMAND = { command: 'versions.commands.captures' } as const;
// Les clés sont nommées hors du JSX (règle i18next/no-literal-string).
const intro = () => withCode('versions.intro', TOOL);
const toolLabel = () => withCode('versions.packages.tool', TOOL);
const toolHint = () => withCode('versions.packages.toolHint', TOOL);
const statusHint = () => withCode('versions.cases.status', STATUS_COMMAND);
const retireHint = () => withCode('versions.cases.retire', RETIRE_COMMAND);
const capturesHint = () => withCode('versions.packages.capturesHint', CAPTURE_COMMAND);
const BUILD_BUTTON = 'versions-build-button';
const PACKAGES_HEADING = 'versions-packages';

/** Mène à l'étape suivante : le bouton de construction, sinon le titre de la section Paquets. */
function goToBuild(): void {
  const button = document.getElementById(BUILD_BUTTON);
  const target =
    button === null || button.hasAttribute('disabled')
      ? document.getElementById(PACKAGES_HEADING)
      : button;
  target?.scrollIntoView({ block: 'center' });
  target?.focus();
}

/**
 * Page « Versions » (WP-39, spécification increment-2 5.1 à 5.3) : paquets signés de l'application,
 * correspondance des états entre la version N et la version N+1, choix par circuit entre migration
 * et fin sur l'ancienne version, script généré et testé. Rien n'est appliqué ici : le plan validé est
 * embarqué dans le paquet et exécuté chez le client par `processia-app`.
 */
export function VersionsPage() {
  const mission = useMission();
  const missionId = mission.id;
  const { canEdit } = useCollab();
  const isValidator = mission.myRole === 'validator';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const planKey = useRef('');

  const reload = useCallback(async (): Promise<void> => {
    try {
      const overview = await endpoints.versionsOverview(missionId);
      setLoaded({ status: 'ready', overview });
      const plan = overview.plan;
      // Le brouillon local repart de la version enregistrée dès que le plan change côté serveur.
      const key = plan === null ? '' : `${plan.id}:${String(plan.revision)}:${plan.status}`;
      if (key !== planKey.current) {
        planKey.current = key;
        setDraft(plan === null ? null : draftOf(plan));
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
  }, [missionId]);

  useEffect(() => {
    if (isValidator) return;
    void reload();
  }, [isValidator, reload]);

  const building =
    loaded.status === 'ready' && loaded.overview.packages.some((p) => p.status === 'building');
  useEffect(() => {
    if (!building) return;
    timer.current = setTimeout(() => void reload(), POLL_MS);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, [building, loaded, reload]);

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

  const overview = loaded.status === 'ready' ? loaded.overview : null;
  const plan = overview?.plan ?? null;
  const dirty = useMemo(
    () => plan !== null && draft !== null && !sameDraft(draft, draftOf(plan)),
    [plan, draft],
  );

  if (isValidator) {
    return (
      <div className="stack-lg">
        <h1>{t('versions.heading')}</h1>
        <Notice tone="info">{t('versions.validatorNotice')}</Notice>
      </div>
    );
  }
  if (loaded.status === 'locked') {
    return (
      <div className="stack-lg" data-testid="versions-locked">
        <h1>{t('versions.heading')}</h1>
        <p className="muted">{intro()}</p>
        <Notice tone="info">{t('errors.PHASE_LOCKED')}</Notice>
      </div>
    );
  }
  if (loaded.status === 'error') {
    return (
      <div className="stack-lg">
        <h1>{t('versions.heading')}</h1>
        <Notice tone="danger">{loaded.message}</Notice>
      </div>
    );
  }
  if (overview === null) {
    return (
      <div className="stack-lg">
        <h1>{t('versions.heading')}</h1>
        <p role="status">{t('versions.loading')}</p>
      </div>
    );
  }

  const planBlocksBuild = overview.planRequired && plan?.status !== 'validated';
  const canBuild = canEdit && overview.signingConfigured && !planBlocksBuild && !busy && !building;

  async function validatePlan(planId: string): Promise<void> {
    const done = await run(() => endpoints.validateVersionPlan(missionId, planId), null);
    if (done === null) return;
    if (done.status === 'validated') {
      showToast({ tone: 'success', title: t('versions.plan.validated') });
    } else if (done.test?.errorCode) {
      showToast({
        tone: 'error',
        title: t('versions.plan.validationFailed', {
          reason: t(`versions.plan.test.${done.test.errorCode}`),
        }),
      });
    }
  }

  async function download(item: AppPackageDto, documentationOnly = false): Promise<void> {
    try {
      const link = documentationOnly
        ? await endpoints.appPackageDocumentation(missionId, item.id)
        : await endpoints.appPackageDownload(missionId, item.id);
      window.location.assign(link.url);
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    }
  }

  return (
    <div className="stack-lg" data-testid="versions-page">
      <header className="stack-sm">
        <h1>{t('versions.heading')}</h1>
        <p className="muted">{intro()}</p>
      </header>

      <section className="stack-sm" aria-labelledby="versions-packages">
        <h2 id={PACKAGES_HEADING} className="h3" tabIndex={-1}>
          {t('versions.packages.heading')}
        </h2>
        {!overview.signingConfigured ? (
          <Notice tone="warning">{t('versions.signingMissing')}</Notice>
        ) : null}
        {planBlocksBuild ? (
          <div data-testid="versions-need-plan">
            <Notice tone="info">{t('versions.packages.needPlan')}</Notice>
          </div>
        ) : null}
        {overview.packages.length === 0 ? (
          <p className="muted">{t('versions.packages.none')}</p>
        ) : (
          <DataTable caption={t('versions.packages.caption')}>
            <thead>
              <tr>
                <th scope="col">{t('versions.packages.columns.version')}</th>
                <th scope="col">{t('versions.packages.columns.model')}</th>
                <th scope="col">{t('versions.packages.columns.state')}</th>
                <th scope="col">{t('versions.packages.columns.documentation')}</th>
                <th scope="col">{t('versions.packages.columns.date')}</th>
                <th scope="col">{t('versions.packages.columns.action')}</th>
              </tr>
            </thead>
            <tbody>
              {overview.packages.map((item) => (
                <tr key={item.id} data-testid="versions-package-row" data-state={item.status}>
                  <th scope="row">{item.version}</th>
                  <td className="versions-nowrap">
                    {t('versions.packages.modelValue', { version: item.modelVersion })}
                  </td>
                  <td>
                    <StatusBadge tone={PACKAGE_TONES[item.status]}>
                      {t(`versions.packages.status.${item.status}`)}
                    </StatusBadge>
                    {item.errorCode === null ? null : (
                      <span className="muted small">
                        {' '}
                        {t('versions.packages.failed', {
                          code: t(`versions.packages.errors.${item.errorCode}`),
                        })}
                      </span>
                    )}
                  </td>
                  <td>
                    {item.documentation === null ? (
                      <span className="muted small">{t('versions.packages.noDocumentation')}</span>
                    ) : (
                      <DocumentationSummary summary={item.documentation} />
                    )}
                  </td>
                  <td className="versions-nowrap">{formatDateTime(item.createdAt)}</td>
                  <td>
                    {item.status === 'ready' ? (
                      <div className="versions-package-actions">
                        <Button
                          variant="secondary"
                          aria-label={t('versions.packages.downloadLabel', {
                            version: item.version,
                          })}
                          onPress={() => void download(item)}
                        >
                          {t('versions.packages.download')}
                        </Button>
                        {item.documentation === null ? null : (
                          <Button
                            variant="secondary"
                            aria-label={t('versions.packages.documentationLabel', {
                              version: item.version,
                            })}
                            onPress={() => void download(item, true)}
                          >
                            {t('versions.packages.documentation')}
                          </Button>
                        )}
                      </div>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
        <div className="row">
          {canEdit ? (
            <Button
              id={BUILD_BUTTON}
              data-testid="versions-build"
              isDisabled={!canBuild}
              onPress={() =>
                void run(() => endpoints.buildAppPackage(missionId), t('versions.packages.built'))
              }
            >
              {t('versions.packages.build')}
            </Button>
          ) : null}
          {overview.signingConfigured ? (
            <a
              className="pr-button pr-button--secondary"
              href={endpoints.appPackageToolPath(missionId)}
            >
              {toolLabel()}
            </a>
          ) : null}
        </div>
        <p className="muted small">{toolHint()}</p>
      </section>

      <section className="stack" aria-labelledby="versions-plan" data-testid="versions-plan">
        {plan === null || draft === null ? (
          <>
            <h2 id="versions-plan" className="h3">
              {overview.baseline === null
                ? t('versions.plan.firstHeading')
                : t('versions.plan.heading', {
                    from: overview.baseline.version,
                    model: overview.targetModelVersion ?? '–',
                  })}
            </h2>
            {overview.baseline === null ? (
              <p className="muted" data-testid="versions-no-baseline">
                {t('versions.plan.noBaseline')}
              </p>
            ) : (
              <>
                <p className="muted">
                  {t('versions.plan.none', { model: overview.targetModelVersion ?? 0 })}
                </p>
                {canEdit ? (
                  <div>
                    <Button
                      data-testid="versions-plan-create"
                      isDisabled={busy}
                      onPress={() =>
                        void run(
                          () => endpoints.createVersionPlan(missionId),
                          t('versions.plan.created'),
                        )
                      }
                    >
                      {t('versions.plan.create')}
                    </Button>
                  </div>
                ) : null}
              </>
            )}
          </>
        ) : (
          <PlanEditor
            plan={plan}
            draft={draft}
            dirty={dirty}
            busy={busy}
            canEdit={canEdit}
            buildPending={
              !overview.packages.some(
                (p) => p.modelVersion === plan.toModelVersion && p.status !== 'failed',
              )
            }
            onDraft={setDraft}
            onSave={() =>
              void run(
                () => endpoints.editVersionPlan(missionId, plan.id, bodyOf(plan, draft)),
                t('versions.plan.saved'),
              )
            }
            onValidate={() => void validatePlan(plan.id)}
            onRefresh={() =>
              void run(
                () => endpoints.refreshVersionPlan(missionId, plan.id),
                t('versions.plan.refreshed'),
              )
            }
          />
        )}
      </section>

      <section className="stack-sm" aria-labelledby="versions-cases">
        <h2 id="versions-cases" className="h3">
          {t('versions.cases.heading')}
        </h2>
        <p className="muted">{t('versions.cases.intro')}</p>
        <ul>
          <li>{statusHint()}</li>
          <li>{retireHint()}</li>
        </ul>
      </section>
    </div>
  );
}

function PlanEditor({
  plan,
  draft,
  dirty,
  busy,
  canEdit,
  buildPending,
  onDraft,
  onSave,
  onValidate,
  onRefresh,
}: {
  plan: VersionPlanDto;
  draft: Draft;
  dirty: boolean;
  busy: boolean;
  canEdit: boolean;
  /** Aucun paquet du modèle cible n'est prêt ni en construction. */
  buildPending: boolean;
  onDraft: (draft: Draft) => void;
  onSave: () => void;
  onValidate: () => void;
  onRefresh: () => void;
}) {
  const tables = plan.tables.map((table) => ({ id: table.name, label: table.name }));
  const decisions = [
    { id: 'migrate', label: t('versions.plan.workflow.migrate') },
    { id: 'finish_old', label: t('versions.plan.workflow.finishOld') },
  ];
  const editable = canEdit && !busy;
  const [confirmRefresh, setConfirmRefresh] = useState(false);
  const validated = plan.status === 'validated' && !dirty && !plan.stale;

  function patch(workflowId: string, change: Partial<Draft['workflows'][string]>): void {
    const current = draft.workflows[workflowId];
    if (current === undefined) return;
    onDraft({
      ...draft,
      workflows: { ...draft.workflows, [workflowId]: { ...current, ...change } },
    });
  }

  return (
    <>
      <div className="stack-sm">
        <h2 id="versions-plan" className="h3">
          {t('versions.plan.heading', {
            from: plan.fromVersion,
            model: plan.toModelVersion,
          })}
        </h2>
        <p className="muted">{t('versions.plan.intro')}</p>
        <p>
          <StatusBadge tone={plan.status === 'validated' ? 'success' : 'warning'}>
            <span data-testid="versions-plan-status">
              {t(`versions.plan.status.${plan.status}`)}
            </span>
          </StatusBadge>{' '}
          <span data-testid="versions-plan-mode">{t(`versions.plan.mode.${plan.mode}`)}</span>
        </p>
      </div>

      {plan.map.workflows.map((w) => {
        const d = draft.workflows[w.workflowId];
        if (d === undefined) return null;
        const columns = plan.tables.find((table) => table.name === d.table)?.columns ?? [];
        const columnOptions = [...new Set([d.stateColumn, ...columns])].map((id) => ({
          id,
          label: id,
        }));
        const targets = [
          ...new Set([
            ...w.states.flatMap((s) => (s.to === null ? [] : [s.to])),
            ...w.addedStates,
            ...Object.values(d.states).flatMap((to) => (to === null ? [] : [to])),
          ]),
        ].map((id) => ({ id, label: id }));
        return (
          <section
            key={w.workflowId}
            className="stack-sm card"
            aria-labelledby={`versions-wf-${w.workflowId}`}
            data-testid="versions-workflow"
          >
            <h3 id={`versions-wf-${w.workflowId}`} className="h4">
              {t('versions.plan.workflow.heading', { label: w.workflowLabel })}
            </h3>
            {w.removed ? (
              <Notice tone="warning">{t('versions.plan.workflow.removed')}</Notice>
            ) : null}
            <Select
              label={t('versions.plan.workflow.decision')}
              options={w.removed ? decisions.slice(1) : decisions}
              value={d.decision}
              isDisabled={!editable}
              onChange={(value) => patch(w.workflowId, { decision: value as Workflow['decision'] })}
              placeholder={t('versions.plan.workflow.decision')}
            />
            {d.decision === 'finish_old' ? (
              <p className="muted small">{t('versions.plan.workflow.finishNote')}</p>
            ) : null}
            <Select
              label={t('versions.plan.workflow.table')}
              description={t('versions.plan.workflow.tableHint')}
              options={tables}
              value={d.table}
              isDisabled={!editable}
              onChange={(value) => patch(w.workflowId, { table: value })}
              placeholder={t('versions.plan.workflow.tablePlaceholder')}
            />
            <Select
              label={t('versions.plan.workflow.stateColumn')}
              description={t('versions.plan.workflow.stateColumnHint')}
              options={columnOptions}
              value={d.stateColumn}
              isDisabled={!editable}
              onChange={(value) => {
                if (value !== null) patch(w.workflowId, { stateColumn: value });
              }}
              placeholder={t('versions.plan.workflow.stateColumnPlaceholder')}
            />
            {d.decision === 'migrate' && !w.removed ? (
              <>
                {/* Sur petit écran, chaque état passe en pile (globals.css). */}
                <div className="versions-states">
                  <DataTable
                    caption={t('versions.plan.workflow.statesCaption', { label: w.workflowLabel })}
                  >
                    <thead>
                      <tr>
                        <th scope="col">{t('versions.plan.workflow.columns.from')}</th>
                        <th scope="col">{t('versions.plan.workflow.columns.to')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {w.states.map((s) => (
                        <tr key={s.from} data-testid="versions-state-row">
                          <th scope="row">
                            {s.from}
                            {w.finalStates.includes(s.from) ? (
                              <span className="muted small">
                                {' '}
                                ({t('versions.plan.workflow.final')})
                              </span>
                            ) : null}
                          </th>
                          <td>
                            <Select
                              // Masqué quand l'en-tête de colonne le dit ; affiché quand le tableau est en pile.
                              label={
                                <span className="pr-visually-hidden versions-state-label">
                                  {t('versions.plan.workflow.stateTarget', { state: s.from })}
                                </span>
                              }
                              options={targets}
                              value={d.states[s.from] ?? null}
                              isDisabled={!editable}
                              onChange={(value) =>
                                patch(w.workflowId, { states: { ...d.states, [s.from]: value } })
                              }
                              placeholder={t('versions.plan.workflow.statePlaceholder')}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </DataTable>
                </div>
                {w.addedStates.length > 0 ? (
                  <p className="muted small">
                    {t('versions.plan.workflow.added', { states: w.addedStates.join(', ') })}
                  </p>
                ) : null}
              </>
            ) : null}
          </section>
        );
      })}

      <section className="stack-sm" aria-labelledby="versions-fields">
        <h3 id="versions-fields" className="h4">
          {t('versions.plan.fields.heading')}
        </h3>
        {plan.map.fields.length === 0 ? (
          <p className="muted">{t('versions.plan.fields.none')}</p>
        ) : (
          <DataTable caption={t('versions.plan.fields.caption')}>
            <thead>
              <tr>
                <th scope="col">{t('versions.plan.fields.columns.entity')}</th>
                <th scope="col">{t('versions.plan.fields.columns.from')}</th>
                <th scope="col">{t('versions.plan.fields.columns.to')}</th>
                <th scope="col">{t('versions.plan.fields.columns.table')}</th>
              </tr>
            </thead>
            <tbody>
              {plan.map.fields.map((f) => (
                <tr key={fieldKey(f)}>
                  <th scope="row">{f.entityKey}</th>
                  <td>{f.from}</td>
                  <td>{f.to}</td>
                  <td>
                    <Select
                      label={t('versions.plan.fields.table', { field: `${f.from} → ${f.to}` })}
                      options={tables}
                      value={draft.fields[fieldKey(f)] ?? null}
                      isDisabled={!editable}
                      onChange={(value) =>
                        onDraft({ ...draft, fields: { ...draft.fields, [fieldKey(f)]: value } })
                      }
                      placeholder={t('versions.plan.workflow.tablePlaceholder')}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
      </section>

      {plan.stale ? (
        <div data-testid="versions-plan-stale">
          <Notice tone="warning">{t('versions.plan.stale')}</Notice>
        </div>
      ) : null}

      {plan.issues.length > 0 ? (
        <section
          className="stack-sm"
          aria-labelledby="versions-issues"
          data-testid="versions-issues"
        >
          <h3 id="versions-issues" className="h4">
            {t('versions.plan.issues.heading')}
          </h3>
          <ul>
            {plan.issues.map((issue, index) => (
              <li key={`${issue.code}-${String(index)}`}>{issueText(issue)}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {canEdit ? (
        <section
          className="stack-sm versions-actions"
          aria-labelledby="versions-actions"
          data-testid="versions-actions"
        >
          <h3 id="versions-actions" className="pr-visually-hidden">
            {t('versions.plan.actions')}
          </h3>
          <div className="row">
            <Button
              variant="secondary"
              data-testid="versions-plan-save"
              isDisabled={!dirty || busy}
              onPress={onSave}
            >
              {t('versions.plan.save')}
            </Button>
            <Button
              variant={validated ? 'secondary' : 'primary'}
              data-testid="versions-plan-validate"
              isDisabled={validated || dirty || busy || plan.stale || plan.issues.length > 0}
              onPress={onValidate}
            >
              {validated ? t('versions.plan.alreadyValidated') : t('versions.plan.validate')}
            </Button>
            {validated && buildPending ? (
              <Button variant="quiet" data-testid="versions-next-step" onPress={goToBuild}>
                {t('versions.plan.nextStep')}
              </Button>
            ) : null}
            <Button
              variant="quiet"
              className="versions-actions-refresh"
              data-testid="versions-plan-refresh"
              isDisabled={dirty || busy}
              onPress={() => {
                if (plan.status === 'validated') setConfirmRefresh(true);
                else onRefresh();
              }}
            >
              {t('versions.plan.refresh')}
            </Button>
          </div>
          {dirty ? <p className="muted small">{t('versions.plan.dirty')}</p> : null}
          {plan.status === 'validated' ? (
            <p className="muted small">{t('versions.plan.revalidate')}</p>
          ) : null}
          <Dialog
            title={t('versions.plan.refreshDialog.title')}
            isOpen={confirmRefresh}
            onOpenChange={setConfirmRefresh}
          >
            <div className="stack">
              <Notice tone="warning">{t('versions.plan.refreshDialog.warning')}</Notice>
              <div className="row">
                <Button variant="secondary" onPress={() => setConfirmRefresh(false)}>
                  {t('versions.plan.refreshDialog.cancel')}
                </Button>
                <Button
                  onPress={() => {
                    setConfirmRefresh(false);
                    onRefresh();
                  }}
                >
                  {t('versions.plan.refreshDialog.confirm')}
                </Button>
              </div>
            </div>
          </Dialog>
        </section>
      ) : null}

      {plan.test === null ? null : (
        <section className="stack-sm" aria-labelledby="versions-test" data-testid="versions-test">
          <h3 id="versions-test" className="h4">
            {t('versions.plan.test.heading')}
          </h3>
          {plan.test.ok ? (
            <Notice tone="success">
              {t('versions.plan.test.ok', { rows: plan.test.rows, passes: plan.test.passes })}
            </Notice>
          ) : (
            <Notice tone="danger">
              {t('versions.plan.validationFailed', {
                reason: t(`versions.plan.test.${plan.test.errorCode ?? 'SCRIPT_FAILED'}`),
              })}
            </Notice>
          )}
          <p className="muted small">{t('versions.plan.test.client')}</p>
        </section>
      )}

      {plan.script === null ? null : (
        <details data-testid="versions-script">
          <summary>{t('versions.plan.script.show')}</summary>
          <pre
            className="diff-patch"
            // Région défilante : le clavier doit pouvoir la faire défiler (axe).
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            aria-label={t('versions.plan.script.region')}
          >
            {plan.script}
          </pre>
          <p className="muted small">
            {t('versions.plan.script.sha', { sha: plan.scriptSha256 ?? '' })}
          </p>
        </details>
      )}
    </>
  );
}
