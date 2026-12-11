'use client';

import { useEffect, useState } from 'react';
import type { AppCascadeDto, AppDesignDto } from '@processia/contracts';
import { t } from '@processia/i18n';
import type { AppElement } from '@processia/model';
import { Button, Dialog, Notice, TextField } from '@processia/ui';
import { endpoints } from '../../lib/endpoints';
import { errorMessage } from '../../lib/errors';
import { itemSummaries } from '../../lib/application';
import { ElementStatusBadge } from '../analysis/element-status';

interface Props {
  missionId: string;
  element: AppElement;
  design: AppDesignDto;
  canEdit: boolean;
  onChanged: (message: string) => void;
  onError: (message: string) => void;
}

/** Fenêtre de rejet : annonce la cascade, ou ce qui bloque le rejet, avant de confirmer. */
function RejectDialog({
  missionId,
  element,
  isOpen,
  onOpenChange,
  onDone,
  onError,
}: {
  missionId: string;
  element: AppElement;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: (rejected: number) => void;
  onError: (message: string) => void;
}) {
  const [cascade, setCascade] = useState<AppCascadeDto | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setCascade(null);
    endpoints
      .appCascade(missionId, element.id)
      .then((result) => {
        if (!cancelled) setCascade(result);
      })
      .catch((error: unknown) => {
        if (!cancelled) onError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, missionId, element.id, onError]);

  async function confirm(): Promise<void> {
    setBusy(true);
    try {
      const result = await endpoints.decideAppElement(missionId, element.id, {
        decision: 'reject',
        ...(reason.trim() === '' ? {} : { reason: reason.trim() }),
      });
      onOpenChange(false);
      onDone(result.rejectedIds.length);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const blocked = cascade !== null && cascade.blockedBy.length > 0;
  return (
    <Dialog
      title={t('application.reject.title', { code: element.code })}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
    >
      <div className="stack" data-testid="app-reject-dialog">
        <p>{t('application.reject.body')}</p>
        {cascade === null ? <p role="status">{t('application.reject.loading')}</p> : null}
        {blocked ? (
          <Notice tone="warning" role="alert">
            <p className="strong">{t('application.reject.blocked')}</p>
            <ul className="plain" data-testid="app-reject-blocked">
              {cascade.blockedBy.map((e) => (
                <li key={e.id}>
                  <span className="mono">{e.code}</span> {e.label}
                </li>
              ))}
            </ul>
          </Notice>
        ) : null}
        {cascade !== null && !blocked && cascade.cascade.length > 0 ? (
          <Notice tone="info" role="status">
            <p className="strong">
              {t('application.reject.cascade', { count: cascade.cascade.length })}
            </p>
            <ul className="plain" data-testid="app-reject-cascade">
              {cascade.cascade.map((e) => (
                <li key={e.id}>
                  <span className="mono">{e.code}</span> {e.label}
                </li>
              ))}
            </ul>
          </Notice>
        ) : null}
        <TextField
          label={t('application.reject.reason')}
          multiline
          value={reason}
          onChange={setReason}
        />
        <div className="row end">
          <Button variant="secondary" onPress={() => onOpenChange(false)}>
            {t('application.cancel')}
          </Button>
          <Button
            variant="danger"
            isDisabled={busy || cascade === null || blocked}
            onPress={() => void confirm()}
            data-testid="app-reject-confirm"
          >
            {t('application.reject.confirm')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Fenêtre de correction : le libellé et la description de l'élément. */
function CorrectDialog({
  missionId,
  element,
  isOpen,
  onOpenChange,
  onDone,
  onError,
}: {
  missionId: string;
  element: AppElement;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
  onError: (message: string) => void;
}) {
  const [label, setLabel] = useState(element.label);
  const [description, setDescription] = useState(element.description ?? '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setLabel(element.label);
    setDescription(element.description ?? '');
  }, [isOpen, element.label, element.description]);

  async function save(): Promise<void> {
    setBusy(true);
    try {
      await endpoints.decideAppElement(missionId, element.id, {
        decision: 'correct',
        correction: { label: label.trim(), description: description.trim() },
      });
      onOpenChange(false);
      onDone();
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title={t('application.correct.title', { code: element.code })}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
    >
      <div className="stack" data-testid="app-correct-dialog">
        <TextField label={t('application.correct.label')} value={label} onChange={setLabel} />
        <TextField
          label={t('application.correct.description')}
          multiline
          value={description}
          onChange={setDescription}
        />
        <div className="row end">
          <Button variant="secondary" onPress={() => onOpenChange(false)}>
            {t('application.cancel')}
          </Button>
          <Button
            isDisabled={busy || label.trim() === ''}
            onPress={() => void save()}
            data-testid="app-correct-save"
          >
            {t('application.correct.save')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Détail d'un élément : origine, liens vers le TO-BE, contenu, constats et décisions. */
export function ElementDetail({ missionId, element, design, canEdit, onChanged, onError }: Props) {
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const pending = element.status.value === 'hypothesis';
  const issues = design.issues.filter((i) => i.elementId === element.id);
  const summaries = itemSummaries(element);

  async function accept(): Promise<void> {
    setBusy(true);
    try {
      await endpoints.decideAppElement(missionId, element.id, { decision: 'accept' });
      onChanged(t('application.detail.confirmed', { code: element.code }));
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      className="card-soft stack"
      aria-labelledby="app-detail-heading"
      data-testid="app-element-detail"
      data-code={element.code}
      data-status={element.status.value}
    >
      <div className="row row-between">
        <span className="small strong muted">
          <span className="mono">{element.code}</span> · {t(`application.kinds.${element.kind}`)}
        </span>
        <ElementStatusBadge status={element.status.value} />
      </div>
      <h2 id="app-detail-heading" className="h3" tabIndex={-1}>
        {element.label}
      </h2>
      {element.description === undefined || element.description === '' ? null : (
        <p>{element.description}</p>
      )}

      <dl className="opt-dl">
        <dt className="muted small">{t('application.detail.origin')}</dt>
        <dd className="opt-dd" data-testid="app-detail-origin">
          <p className="small">
            {t(`analysis.origin.${element.provenance.origin}`)}
            {element.provenance.author.type === 'ai' ? ` · ${t('application.detail.byAi')}` : ''}
          </p>
          {element.provenance.rationale === undefined ? null : (
            <p className="small">{element.provenance.rationale}</p>
          )}
        </dd>
        <dt className="muted small">{t('application.detail.fromToBe')}</dt>
        <dd className="opt-dd">
          {element.fromIds.length === 0 ? (
            <span className="small muted">{t('application.detail.noToBe')}</span>
          ) : (
            <ul className="plain" data-testid="app-detail-tobe">
              {element.fromIds.map((id) => {
                const ref = design.toBeRefs[id];
                return (
                  <li key={id} className="small">
                    {ref === undefined ? (
                      id
                    ) : (
                      <>
                        <span className="mono">{ref.code}</span> {ref.label}
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </dd>
        {summaries.map((s) => (
          <div key={s.collection} className="app-dl-row">
            <dt className="muted small">
              {t('application.detail.collection', { name: s.collection, count: s.labels.length })}
            </dt>
            <dd className="opt-dd small">{s.labels.join(', ')}</dd>
          </div>
        ))}
      </dl>

      {issues.length > 0 ? (
        <Notice tone={issues.some((i) => i.severity === 'error') ? 'danger' : 'warning'}>
          <ul className="plain" data-testid="app-detail-issues">
            {issues.map((i) => (
              <li key={`${i.code}-${i.path ?? ''}-${i.message}`} className="small">
                {t(`application.issues.severity.${i.severity}`)} : {i.message}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}

      {canEdit && pending ? (
        <div className="row">
          <Button
            isDisabled={busy}
            aria-label={t('application.detail.confirmLabel', { code: element.code })}
            onPress={() => void accept()}
            data-testid="app-confirm"
          >
            {t('application.detail.confirm')}
          </Button>
          <Button
            variant="secondary"
            isDisabled={busy}
            aria-label={t('application.detail.correctLabel', { code: element.code })}
            onPress={() => setCorrecting(true)}
            data-testid="app-correct"
          >
            {t('application.detail.correct')}
          </Button>
          <Button
            variant="danger"
            isDisabled={busy}
            aria-label={t('application.detail.rejectLabel', { code: element.code })}
            onPress={() => setRejecting(true)}
            data-testid="app-reject"
          >
            {t('application.detail.reject')}
          </Button>
        </div>
      ) : null}

      <RejectDialog
        missionId={missionId}
        element={element}
        isOpen={rejecting}
        onOpenChange={setRejecting}
        onDone={(count) => onChanged(t('application.detail.rejected', { count }))}
        onError={onError}
      />
      <CorrectDialog
        missionId={missionId}
        element={element}
        isOpen={correcting}
        onOpenChange={setCorrecting}
        onDone={() => onChanged(t('application.detail.corrected', { code: element.code }))}
        onError={onError}
      />
    </article>
  );
}
