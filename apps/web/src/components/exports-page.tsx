'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { BpmnZipScope, ExportsOverviewDto } from '@processia/contracts';
import { t } from '@processia/i18n';
import { Button, Notice, showToast } from '@processia/ui';
import { useMissionModel } from '../lib/collab';
import { endpoints } from '../lib/endpoints';
import { errorMessage } from '../lib/errors';
import {
  bpmnBlock,
  bpmnVersion,
  filenameFromDisposition,
  reportBlock,
  type ExportBlock,
} from '../lib/exports';
import { ExportPanel } from './deliverables/export-panel';
import { useMission } from './mission-frame';

const SCOPES: readonly BpmnZipScope[] = ['as_is', 'to_be'];
const REPORT_KIND = 'report';

const BLOCK_KEYS = {
  locked: 'exportsPage.blocked.locked',
  asIsNotValidated: 'exportsPage.blocked.asIsNotValidated',
  toBeNotClosed: 'exportsPage.blocked.toBeNotClosed',
} as const;

/** Télécharge un contenu en mémoire sous le nom donné. */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function BpmnPanel({
  missionId,
  phase,
  overview,
}: {
  missionId: string;
  phase: string;
  overview: ExportsOverviewDto | null;
}) {
  const [busy, setBusy] = useState<BpmnZipScope | null>(null);

  async function download(scope: BpmnZipScope): Promise<void> {
    setBusy(scope);
    try {
      const { blob, disposition } = await endpoints.downloadBpmnZip(missionId, scope);
      saveBlob(blob, filenameFromDisposition(disposition, `bpmn-${scope}.zip`));
      showToast({ tone: 'success', title: t(`exportsPage.bpmn.done.${scope}`) });
    } catch (error) {
      showToast({
        tone: 'error',
        title: t(`exportsPage.bpmn.failed.${scope}`),
        description: errorMessage(error),
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section aria-labelledby="bpmn-export" className="card stack" data-testid="export-panel-bpmn">
      <div className="stack-sm">
        <h2 id="bpmn-export" className="h3">
          {t('exportsPage.bpmn.heading')}
        </h2>
        <p className="muted small">{t('exportsPage.bpmn.help')}</p>
      </div>
      <ul className="stack plain">
        {SCOPES.map((scope) => {
          const block: ExportBlock = bpmnBlock(scope, phase, overview);
          const version = bpmnVersion(scope, overview);
          return (
            <li key={scope} className="stack-sm" data-testid={`bpmn-${scope}`}>
              <div className="row">
                <Button
                  variant="secondary"
                  isDisabled={block !== null || overview === null || busy !== null}
                  onPress={() => void download(scope)}
                >
                  {t(`exportsPage.bpmn.button.${scope}`)}
                </Button>
                <span className="muted small">
                  {block === null && version !== null
                    ? t('exportsPage.bpmn.version', { version })
                    : block === null
                      ? ''
                      : t(BLOCK_KEYS[block])}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="muted small">{t('exportsPage.bpmn.interop')}</p>
    </section>
  );
}

/**
 * Page « Exports » (WP-24) : le rapport de mission (Word, PDF, Excel) et les ZIP BPMN de l'AS-IS
 * validé et du TO-BE recomposé. La page dit quelles versions du modèle les exports projettent, et
 * pourquoi un export n'est pas encore possible.
 */
export function ExportsPage() {
  const mission = useMission();
  const missionId = mission.id;
  const model = useMissionModel();
  const headVersion = model?.version ?? null;
  const [overview, setOverview] = useState<ExportsOverviewDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isValidator = mission.myRole === 'validator';

  const refresh = useCallback(async () => {
    try {
      setOverview(await endpoints.exportsOverview(missionId));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [missionId]);

  useEffect(() => {
    if (isValidator) return;
    void refresh();
  }, [refresh, headVersion, isValidator]);

  if (isValidator) {
    return (
      <div className="stack-lg">
        <h1>{t('exportsPage.heading')}</h1>
        <Notice tone="info">{t('exportsPage.validatorNotice')}</Notice>
      </div>
    );
  }

  const block = reportBlock(mission.phase, overview);
  const toBeVersion = overview?.toBeVersion ?? null;

  return (
    <div className="stack-lg exports-page">
      <div className="page-head">
        <div className="stack-sm">
          <h1>{t('exportsPage.heading')}</h1>
          <p className="muted">{t('exportsPage.intro')}</p>
        </div>
        <Link href={`/missions/${missionId}/livrables`} className="pr-button pr-button--secondary">
          {t('exportsPage.toDeliverables')}
        </Link>
      </div>

      {error !== null ? (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      ) : null}

      {block !== null ? (
        <div data-testid="exports-blocked">
          <Notice tone="info" role="status">
            {t(BLOCK_KEYS[block])}
          </Notice>
        </div>
      ) : null}

      {overview !== null && block === null ? (
        <section aria-labelledby="exports-content" className="stack-sm" data-testid="report-scope">
          <h2 id="exports-content" className="h4">
            {t('exportsPage.content.heading')}
          </h2>
          <ul className="stack-sm muted small">
            <li>{t('exportsPage.content.asIs', { version: overview.asIsVersion ?? 0 })}</li>
            <li>
              {toBeVersion === null
                ? t('exportsPage.content.toBeOpen', { version: overview.headVersion })
                : t('exportsPage.content.toBeClosed', { version: toBeVersion })}
            </li>
            <li>
              {t('exportsPage.content.counts', {
                findings: overview.findingCount,
                optimisations: overview.optimisationCount,
              })}
            </li>
          </ul>
        </section>
      ) : null}

      <ExportPanel
        missionId={missionId}
        version={overview === null ? null : (toBeVersion ?? overview.headVersion)}
        kind={REPORT_KIND}
        blocked={block !== null}
      />

      <BpmnPanel missionId={missionId} phase={mission.phase} overview={overview} />
    </div>
  );
}
