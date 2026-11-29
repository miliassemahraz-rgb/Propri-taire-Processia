'use client';

import Link from 'next/link';
import { useState } from 'react';
import { t } from '@processia/i18n';
import { isQuickWin, type BusinessModel, type Optimisation } from '@processia/model';
import { Button, Dialog, StatusBadge, TextField } from '@processia/ui';
import {
  addedCount,
  formatAssumption,
  formatRange,
  relationsOf,
  touchedElements,
} from '../../lib/optimisations';
import { ElementStatusBadge } from '../analysis/element-status';
import { OptimisationBeforeAfter } from './before-after';

interface Props {
  optimisation: Optimisation;
  all: readonly Optimisation[];
  model: BusinessModel;
  missionId: string;
  canEdit: boolean;
  selected: boolean;
  /** Décision du validateur sur cette optimisation (WP-23), s'il y en a une. */
  validatorDecision: { value: 'accepted' | 'rejected'; cause: 'direct' | 'cascade' } | null;
  onConfirm: (optimisation: Optimisation) => Promise<void>;
  onReject: (optimisation: Optimisation, reason: string) => Promise<void>;
}

/** Une ligne « libellé : valeur » du détail d'une optimisation. */
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="muted small">{label}</dt>
      <dd className="opt-dd">{children}</dd>
    </>
  );
}

export function OptimisationCard({
  optimisation: o,
  all,
  model,
  missionId,
  canEdit,
  selected,
  validatorDecision,
  onConfirm,
  onReject,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const [showPreview, setShowPreview] = useState(false);
  const relations = relationsOf(all, o);
  const touched = touchedElements(model, missionId, o);
  const added = addedCount(o);
  const findings = o.findingIds.flatMap((id) => {
    const f = model.elements[id];
    return f === undefined ? [] : [f];
  });
  const quick = isQuickWin(o.gain.score, o.effort.score);
  const pending = o.status.value === 'hypothesis';
  const headingId = `opt-${o.id}`;
  const time = formatRange(o.gain.timeHoursPerYear);
  const cost = formatRange(o.gain.costEurPerYear);
  const errors = formatRange(o.gain.errorsAvoidedPerYear);

  const indicatorCode = (ref: string): string => model.elements[ref]?.code ?? ref;

  async function confirm(): Promise<void> {
    setBusy(true);
    try {
      await onConfirm(o);
    } finally {
      setBusy(false);
    }
  }
  async function reject(): Promise<void> {
    setBusy(true);
    try {
      await onReject(o, reason.trim());
      setRejecting(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      className={`card-soft stack${selected ? ' is-selected' : ''}`}
      aria-labelledby={headingId}
      data-testid="optimisation-card"
      data-code={o.code}
      data-status={o.status.value}
      data-gain={o.gain.score}
      data-effort={o.effort.score}
    >
      <div className="row row-between">
        <span className="small strong muted">
          <span className="mono">{o.code}</span>
          {o.automationType === undefined
            ? ''
            : ` · ${t(`optimisations.automation.${o.automationType}`)}`}
        </span>
        <span className="row">
          {quick ? (
            <span data-testid="quick-win-badge">
              <StatusBadge tone="success">{t('optimisations.card.quickWin')}</StatusBadge>
            </span>
          ) : null}
          <ElementStatusBadge status={o.status.value} />
        </span>
      </div>
      <h3 id={headingId} tabIndex={-1} className="h4">
        {o.label}
      </h3>
      {validatorDecision === null ? null : (
        <p className="small strong" data-testid="optimisation-validator-decision">
          <StatusBadge tone={validatorDecision.value === 'accepted' ? 'success' : 'danger'}>
            {validatorDecision.value === 'accepted'
              ? t('optimisations.card.validator.accepted')
              : validatorDecision.cause === 'cascade'
                ? t('optimisations.card.validator.cascade')
                : t('optimisations.card.validator.rejected')}
          </StatusBadge>
        </p>
      )}
      {o.alternativeOf === undefined ? null : (
        <p className="small strong" data-testid="optimisation-alternative-of">
          {t('optimisations.card.alternativeOf', {
            code: model.elements[o.alternativeOf]?.code ?? '',
          })}
        </p>
      )}
      {o.description === undefined ? null : <p className="small">{o.description}</p>}

      <dl className="opt-dl">
        <Row
          label={
            findings.length > 1 ? t('optimisations.card.findings') : t('optimisations.card.finding')
          }
        >
          <ul className="plain stack-sm" data-testid="optimisation-findings">
            {findings.map((f) => (
              <li key={f.id} className="small">
                <span className="mono">{f.code}</span> {f.label}
              </li>
            ))}
          </ul>
        </Row>
        <Row label={t('optimisations.card.gain')}>
          <ul className="plain stack-sm" data-testid="optimisation-gain">
            <li className="small strong">
              {t('optimisations.card.gainScore', { score: o.gain.score })}
            </li>
            {time === null ? null : (
              <li className="small">
                {t('optimisations.card.hours')} : {time}
              </li>
            )}
            {cost === null ? null : (
              <li className="small">
                {t('optimisations.card.cost')} : {cost}
              </li>
            )}
            {errors === null ? null : (
              <li className="small">
                {t('optimisations.card.errors')} : {errors}
              </li>
            )}
          </ul>
          <details className="opt-details" data-testid="optimisation-assumptions">
            <summary className="small strong">{t('optimisations.card.assumptions')}</summary>
            <ul className="plain stack-sm">
              {o.gain.assumptions.map((a) => (
                <li key={`${a.label}-${a.value}`} className="small" data-origin={a.origin}>
                  <span className="strong">{a.label}</span> : {formatAssumption(a)} ·{' '}
                  {t(`optimisations.origin.${a.origin}`)}
                  {a.ref === undefined
                    ? ''
                    : ` (${a.origin === 'model_indicator' ? indicatorCode(a.ref) : a.ref})`}
                </li>
              ))}
            </ul>
            <p className="small muted">
              <span className="strong">{t('optimisations.card.formula')} : </span>
              {o.gain.formula}
            </p>
          </details>
        </Row>
        <Row label={t('optimisations.card.effort')}>
          <p className="small strong">
            {t('optimisations.card.effortScore', { score: o.effort.score })}
          </p>
          <p className="small" data-testid="optimisation-effort">
            {o.effort.justification}
          </p>
          <p className="small muted">
            {t('optimisations.card.drivers')} :{' '}
            {o.effort.drivers.map((d) => t(`optimisations.drivers.${d}`)).join(', ')}
          </p>
        </Row>
        <Row label={t('optimisations.card.dependsOn')}>
          <span data-testid="optimisation-depends">
            {relations.dependsOn.length === 0
              ? t('optimisations.card.none')
              : relations.dependsOn.join(', ')}
          </span>
        </Row>
        <Row label={t('optimisations.card.requiredBy')}>
          <span data-testid="optimisation-required-by">
            {relations.requiredBy.length === 0
              ? t('optimisations.card.none')
              : relations.requiredBy.join(', ')}
          </span>
        </Row>
        <Row label={t('optimisations.card.touched')}>
          <ul className="plain stack-sm" data-testid="optimisation-touched">
            {touched.length === 0 ? (
              <li className="small muted">{t('optimisations.card.touchedNone')}</li>
            ) : (
              touched.map((e) => (
                <li key={e.id} className="small">
                  {e.href === null ? (
                    <span>
                      <span className="mono">{e.code}</span> {e.label}
                    </span>
                  ) : (
                    <Link href={e.href}>
                      <span className="mono">{e.code}</span> {e.label}
                    </Link>
                  )}
                </li>
              ))
            )}
            {added > 0 ? (
              <li className="small muted">{t('optimisations.card.added', { count: added })}</li>
            ) : null}
          </ul>
        </Row>
        {o.provenance.rationale === undefined ? null : (
          <Row label={t('optimisations.card.rationale')}>
            <span className="small">{o.provenance.rationale}</span>
          </Row>
        )}
      </dl>

      <div className="row">
        <Button
          variant="secondary"
          aria-expanded={showPreview}
          onPress={() => setShowPreview(!showPreview)}
          data-testid="before-after-toggle"
        >
          {showPreview
            ? t('optimisations.card.hideBeforeAfter')
            : t('optimisations.card.beforeAfter')}
        </Button>
        {canEdit && pending ? (
          <>
            <Button
              isDisabled={busy}
              aria-label={t('optimisations.card.confirmLabel', { code: o.code })}
              onPress={() => void confirm()}
              data-testid="optimisation-confirm"
            >
              {t('optimisations.card.confirm')}
            </Button>
            <Button
              variant="danger"
              isDisabled={busy}
              aria-label={t('optimisations.card.rejectLabel', { code: o.code })}
              onPress={() => setRejecting(true)}
              data-testid="optimisation-reject"
            >
              {t('optimisations.card.reject')}
            </Button>
          </>
        ) : null}
      </div>
      {showPreview ? <OptimisationBeforeAfter model={model} optimisation={o} /> : null}
      <Dialog
        title={t('optimisations.card.rejectTitle', { code: o.code })}
        isOpen={rejecting}
        onOpenChange={setRejecting}
      >
        <div className="stack">
          <p>{t('optimisations.card.rejectBody')}</p>
          <TextField
            label={t('optimisations.card.rejectReason')}
            multiline
            value={reason}
            onChange={setReason}
          />
          <div className="row end">
            <Button variant="secondary" onPress={() => setRejecting(false)}>
              {t('optimisations.card.cancel')}
            </Button>
            <Button variant="danger" isDisabled={busy} onPress={() => void reject()}>
              {t('optimisations.card.rejectConfirm')}
            </Button>
          </div>
        </div>
      </Dialog>
    </article>
  );
}
