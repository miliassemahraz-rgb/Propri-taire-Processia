'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  MockupDocumentDto,
  MockupScreenDto,
  MockupsOverviewDto,
  SubmissionKind,
} from '@processia/contracts';
import { t } from '@processia/i18n';
import {
  Button,
  DataTable,
  Dialog,
  Notice,
  ProgressMeter,
  StatusBadge,
  showToast,
} from '@processia/ui';
import { ApiRequestError } from '../../lib/api';
import { useCollab } from '../../lib/collab';
import { endpoints } from '../../lib/endpoints';
import { errorMessage } from '../../lib/errors';
import { activeRun } from '../../lib/guided';
import { useGuidedRuns } from '../../lib/guided-runs';
import { useMission } from '../mission-frame';
import { SubmitToValidator } from '../validation/submit-dialog';
import { MockupFrame } from './mockup-frame';

type Loaded =
  | { status: 'loading' }
  | { status: 'locked' }
  | { status: 'error'; message: string }
  | { status: 'ready'; overview: MockupsOverviewDto };

type Preview =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; document: MockupDocumentDto };

/** Même point de rupture que `.mockups-layout` (globals.css) : en dessous, l'aperçu est un dialogue. */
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

const DESIGN: SubmissionKind = 'app_design';
const WATCHED = ['app_mockup'] as const;

/**
 * Page « Maquettes » (WP-30) : état des maquettes par écran, génération (IA, fournisseur factice par
 * défaut), aperçu isolé et soumission de la conception au validateur. Le rendu HTML est produit
 * sans IA à partir du modèle ; l'IA n'écrit que les textes d'exemple.
 */
export function MockupsPage() {
  const mission = useMission();
  const missionId = mission.id;
  const { canEdit } = useCollab();
  const isValidator = mission.myRole === 'validator';
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview>({ status: 'idle' });
  const reloadRef = useRef<() => Promise<void>>(async () => {});
  const narrow = useNarrowScreen();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [focusPending, setFocusPending] = useState(false);

  const { runs, track } = useGuidedRuns(missionId, WATCHED, ({ run, mine }) => {
    void reloadRef.current();
    if (!mine) return;
    showToast(
      run.status === 'failed'
        ? { tone: 'error', title: t('mockups.failed') }
        : { tone: 'success', title: t('mockups.done') },
    );
  });

  const reload = useCallback(async () => {
    try {
      const overview = await endpoints.mockupsOverview(missionId);
      setLoaded({ status: 'ready', overview });
      const last = overview.lastRun;
      if (last !== null && (last.status === 'queued' || last.status === 'running')) {
        track(last.runId, 'app_mockup');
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

  const overview = loaded.status === 'ready' ? loaded.overview : null;
  const selected = overview?.screens.find((s) => s.screenId === selectedId) ?? null;
  const selectedState = selected?.state ?? null;

  // Un changement de largeur ne rouvre jamais le dialogue : il ne s'ouvre que sur un choix explicite.
  useEffect(() => {
    setDialogOpen(false);
  }, [narrow]);

  // Sur grand écran, le choix d'un écran (et lui seul) place le focus sur le titre de l'aperçu.
  useEffect(() => {
    if (!focusPending) return;
    setFocusPending(false);
    document.getElementById('mockups-preview')?.focus();
  }, [focusPending]);

  // L'aperçu se relit quand l'écran choisi change ou que sa maquette vient d'être régénérée.
  useEffect(() => {
    if (
      selectedId === null ||
      selectedState === null ||
      selectedState === 'missing' ||
      selectedState === 'error'
    ) {
      setPreview({ status: 'idle' });
      return;
    }
    let cancelled = false;
    setPreview({ status: 'loading' });
    endpoints.mockup(missionId, selectedId).then(
      (document) => {
        if (!cancelled) setPreview({ status: 'ready', document });
      },
      (error: unknown) => {
        if (!cancelled) setPreview({ status: 'error', message: errorMessage(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [missionId, selectedId, selectedState, overview?.headVersion]);

  async function start(): Promise<void> {
    try {
      const started = await endpoints.startMockups(missionId);
      track(started.runId, 'app_mockup');
      showToast({ tone: 'info', title: t('mockups.started') });
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    }
  }

  if (isValidator) {
    return (
      <div className="stack-lg">
        <h1>{t('mockups.heading')}</h1>
        <Notice tone="info">{t('mockups.validatorNotice')}</Notice>
      </div>
    );
  }
  if (loaded.status === 'locked') {
    return (
      <div className="stack-lg" data-testid="mockups-locked">
        <h1>{t('mockups.heading')}</h1>
        <p className="muted">{t('mockups.intro')}</p>
        <Notice tone="info" role="status">
          {t('mockups.locked')}
        </Notice>
      </div>
    );
  }

  const running = activeRun(runs, 'app_mockup');
  const ready = overview?.screens.filter((s) => s.state === 'ready').length ?? 0;
  const total = overview?.screens.length ?? 0;
  const submission = overview?.submission ?? null;
  const open = submission !== null && submission.status === 'submitted';

  return (
    <div className="stack-lg" data-testid="mockups-page">
      <div className="stack-sm">
        <h1>{t('mockups.heading')}</h1>
        <p className="muted">{t('mockups.intro')}</p>
      </div>

      {loaded.status === 'loading' ? <p role="status">{t('mockups.loading')}</p> : null}
      {loaded.status === 'error' ? (
        <Notice tone="danger" role="alert">
          {loaded.message}
        </Notice>
      ) : null}

      {overview !== null && overview.headVersion === 0 ? (
        <Notice tone="info" role="status">
          {t('mockups.noModel')}{' '}
          <Link href={`/missions/${missionId}/conception`}>{t('mockups.noModelLink')}</Link>
        </Notice>
      ) : null}

      {overview !== null && overview.headVersion > 0 ? (
        <>
          <section className="stack-sm" aria-labelledby="mockups-actions">
            <h2 id="mockups-actions" className="h4">
              {t('mockups.designHeading')}
            </h2>
            <p data-testid="mockups-summary" role="status">
              {t('mockups.summary', {
                ready,
                total,
                version: overview.headVersion,
              })}
            </p>
            <div className="row">
              {canEdit ? (
                <Button
                  isDisabled={running !== null || total === 0}
                  onPress={() => void start()}
                  data-testid="mockups-run"
                >
                  {t('mockups.run')}
                </Button>
              ) : null}
              {canEdit && !overview.validated && !open ? (
                <SubmitToValidator missionId={missionId} kind={DESIGN} />
              ) : null}
              <Link
                href={`/missions/${missionId}/validation`}
                className="pr-button pr-button--secondary"
              >
                {t('mockups.goValidation')}
              </Link>
              {overview.validated ? (
                <Link
                  href={`/missions/${missionId}/generation`}
                  className="pr-button pr-button--secondary"
                >
                  {t('mockups.goGeneration')}
                </Link>
              ) : null}
            </div>
            <p className="muted small">{t('mockups.runHelp')}</p>
            {running !== null ? (
              <ProgressMeter
                label={t('mockups.progress')}
                value={running.progress / 100}
                valueText={t('mockups.progressText', { percent: running.progress })}
              />
            ) : null}
            {overview.validated ? (
              <div data-testid="design-validated">
                <Notice tone="success">{t('mockups.designValidated')}</Notice>
              </div>
            ) : submission === null ? (
              <p className="muted small">{t('mockups.designNone')}</p>
            ) : (
              <p className="small" data-testid="design-status">
                {t('mockups.designStatus', {
                  round: submission.round,
                  status: t(`validation.status.${submission.status as 'submitted'}`),
                })}
              </p>
            )}
          </section>

          <div className="mockups-layout">
            <section className="stack-sm mockups-list" aria-labelledby="mockups-list">
              <h2 id="mockups-list" className="h4">
                {t('mockups.listLabel')}
              </h2>
              <DataTable caption={t('mockups.listLabel')}>
                <thead>
                  <tr>
                    <th scope="col">{t('mockups.columns.code')}</th>
                    <th scope="col">{t('mockups.columns.label')}</th>
                    <th scope="col" className="mockups-extra">
                      {t('mockups.columns.type')}
                    </th>
                    <th scope="col" className="mockups-extra">
                      {t('mockups.columns.roles')}
                    </th>
                    <th scope="col" className="mockups-extra">
                      {t('mockups.columns.origin')}
                    </th>
                    <th scope="col">{t('mockups.columns.state')}</th>
                    <th scope="col">{t('mockups.columns.action')}</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.screens.map((screen) => (
                    <ScreenRow
                      key={screen.screenId}
                      screen={screen}
                      selected={screen.screenId === selectedId}
                      onSelect={() => {
                        setSelectedId(screen.screenId);
                        if (narrow) setDialogOpen(true);
                        else setFocusPending(true);
                      }}
                    />
                  ))}
                </tbody>
              </DataTable>
            </section>

            {narrow ? (
              <Dialog
                title={
                  selected === null
                    ? ''
                    : t('mockups.previewHeading', { code: selected.code, label: selected.label })
                }
                isOpen={dialogOpen && selected !== null}
                onOpenChange={setDialogOpen}
              >
                {selected === null ? null : previewBody(selected, preview)}
              </Dialog>
            ) : (
              <section
                className="stack-sm mockups-preview"
                aria-labelledby="mockups-preview"
                data-testid="mockups-preview"
              >
                {selected === null ? (
                  <p className="muted">{t('mockups.selectScreen')}</p>
                ) : (
                  <>
                    <h2 id="mockups-preview" className="h4" tabIndex={-1}>
                      {t('mockups.previewHeading', { code: selected.code, label: selected.label })}
                    </h2>
                    {previewBody(selected, preview)}
                  </>
                )}
              </section>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

/** Contenu de l'aperçu (panneau ou dialogue) : les colonnes masquées sur téléphone y figurent. */
function previewBody(selected: MockupScreenDto, preview: Preview) {
  return (
    <div className="stack-sm">
      <dl className="mockups-meta small">
        <dt>{t('mockups.columns.type')}</dt>
        <dd>{t(`mockups.type.${selected.type as 'list'}`)}</dd>
        <dt>{t('mockups.columns.roles')}</dt>
        <dd>{selected.roles.join(', ')}</dd>
        <dt>{t('mockups.columns.origin')}</dt>
        <dd>{selected.fromCodes.join(', ')}</dd>
      </dl>
      {selected.state === 'missing' ? <p className="muted">{t('mockups.noPreview')}</p> : null}
      {selected.state === 'error' ? (
        <div data-testid="mockup-unsafe">
          <Notice tone="danger" role="alert">
            {t('mockups.unsafePreview')}
          </Notice>
        </div>
      ) : null}
      {selected.state === 'outdated' ? (
        <Notice tone="warning">{t('mockups.state.outdated')}</Notice>
      ) : null}
      {preview.status === 'loading' ? <p role="status">{t('mockups.previewLoading')}</p> : null}
      {preview.status === 'error' ? (
        <Notice tone="danger" role="alert">
          {preview.message}
        </Notice>
      ) : null}
      {preview.status === 'ready' ? (
        <>
          <p className="muted small">{t('mockups.previewHint')}</p>
          <MockupFrame
            html={preview.document.html}
            title={t('mockups.frameTitle', {
              code: preview.document.code,
              label: preview.document.label,
            })}
          />
        </>
      ) : null}
    </div>
  );
}

function ScreenRow({
  screen,
  selected,
  onSelect,
}: {
  screen: MockupScreenDto;
  selected: boolean;
  onSelect: () => void;
}) {
  const tone =
    screen.state === 'ready'
      ? 'success'
      : screen.state === 'outdated'
        ? 'warning'
        : screen.state === 'error'
          ? 'danger'
          : 'neutral';
  return (
    <tr
      data-testid="mockup-row"
      data-state={screen.state}
      aria-current={selected ? 'true' : undefined}
    >
      <th scope="row" className="mockups-code">
        {screen.code}
      </th>
      <td>{screen.label}</td>
      <td className="mockups-extra">{t(`mockups.type.${screen.type as 'list'}`)}</td>
      <td className="mockups-extra">{screen.roles.join(', ')}</td>
      <td className="mockups-extra">{screen.fromCodes.join(', ')}</td>
      <td>
        <StatusBadge tone={tone}>{t(`mockups.state.${screen.state}`)}</StatusBadge>
      </td>
      <td>
        <Button
          variant="secondary"
          isDisabled={screen.state === 'missing'}
          aria-label={t('mockups.viewLabel', { code: screen.code, label: screen.label })}
          onPress={onSelect}
        >
          {t('mockups.view')}
        </Button>
      </td>
    </tr>
  );
}
