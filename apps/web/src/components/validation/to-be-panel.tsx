'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type {
  CascadePreviewDto,
  CommentDto,
  CommentTargetKind,
  SubmissionDto,
  ToBeOptimisationDto,
  ToBeReviewDto,
} from '@processia/contracts';
import { t } from '@processia/i18n';
import { Button, Dialog, Notice, StatusBadge, TextField, showToast } from '@processia/ui';
import { endpoints } from '../../lib/endpoints';
import { errorMessage } from '../../lib/errors';
import { formatDateTime, formatLongDate } from '../../lib/format';
import {
  blockerText,
  cascadeItemText,
  closeGuidance,
  closeGuidanceText,
  needsAlternative,
  rangeText,
  refList,
  rejectedDependencies,
  stateText,
  stateTone,
  type CloseGuidance,
} from '../../lib/tobe';
import { commentCount } from '../../lib/validation';
import { useMission } from '../mission-frame';
import { CommentThread } from './comment-thread';
import { DossierPanel, type PanelProps } from './dossier-panel';

const POLL_MS = 5000;
const OPTIMISATIONS_TAB = 'optimisations';
const HIDDEN_TABS: ('document' | 'elements')[] = ['document', 'elements'];
const CLOSE_HINT_ID = 'tobe-close-hint';
const OPTIMISATION: CommentTargetKind = 'optimisation';
const ACCEPTED = 'accepted';
const REJECTED = 'rejected';

type Loaded =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; review: ToBeReviewDto };

const ready = (review: ToBeReviewDto): Loaded => ({ status: 'ready', review });

/**
 * Panneau d'une soumission `to_be` (WP-23, maquette `Validation.dc.html`) : le validateur accepte
 * ou refuse chaque optimisation (avec un commentaire facultatif), voit les dépendances avant de
 * décider, lit l'aperçu de la cascade avant de confirmer un refus qui en entraîne d'autres, puis
 * clôt la validation (le TO-BE est recomposé). L'équipe lit la même vue, et propose une
 * alternative après un refus direct. Le reste (fichiers, discussion) est celui du dossier.
 */
export function ToBePanel(props: PanelProps) {
  const { missionId, submission } = props;
  const [loaded, setLoaded] = useState<Loaded>({ status: 'loading' });

  const reload = useCallback(async () => {
    try {
      const review = await endpoints.toBeReview(missionId, submission.id);
      setLoaded(ready(review));
    } catch (error) {
      setLoaded((previous) =>
        previous.status === 'ready' ? previous : { status: 'error', message: errorMessage(error) },
      );
    }
  }, [missionId, submission.id]);

  const showReview = useCallback((review: ToBeReviewDto): void => {
    setLoaded(ready(review));
  }, []);

  useEffect(() => {
    void reload();
    const timer = setInterval(() => void reload(), POLL_MS);
    return () => clearInterval(timer);
  }, [reload, submission.status]);

  return (
    <DossierPanel
      {...props}
      perElementDecision
      hiddenTabs={HIDDEN_TABS}
      leadingTabs={[
        {
          id: OPTIMISATIONS_TAB,
          label: t('validation.tabs.optimisations'),
          content: (
            <OptimisationsTab {...props} loaded={loaded} onReview={showReview} reload={reload} />
          ),
        },
      ]}
    />
  );
}

interface TabProps extends PanelProps {
  loaded: Loaded;
  onReview: (review: ToBeReviewDto) => void;
  reload: () => Promise<void>;
}

function OptimisationsTab(props: TabProps) {
  const { missionId, submission, comments, isValidator, canComment, onChanged, loaded } = props;
  if (loaded.status === 'loading') return <p role="status">{t('validation.toBe.loading')}</p>;
  if (loaded.status === 'error') {
    return (
      <Notice tone="danger" role="alert">
        {loaded.message}
      </Notice>
    );
  }
  const { review } = loaded;
  const closed = review.status === 'closed';
  const open = submission.status === 'submitted' && !closed;
  const refused = needsAlternative(review);

  return (
    <div className="stack" data-testid="tobe-panel" data-status={review.status}>
      <StatusBar {...props} review={review} open={open} />

      {closed && submission.decidedAt !== null ? (
        <div data-testid="tobe-closed-banner">
          <Notice tone="success">
            {review.compositionVersion === null
              ? t('validation.toBe.closedBannerNoVersion', {
                  date: formatLongDate(submission.decidedAt),
                  name: submission.decidedBy?.name ?? '',
                })
              : t('validation.toBe.closedBanner', {
                  date: formatLongDate(submission.decidedAt),
                  name: submission.decidedBy?.name ?? '',
                  version: review.compositionVersion,
                })}
            {submission.comment === null
              ? ''
              : ` ${t('validation.toBe.closedComment', { comment: submission.comment })}`}
          </Notice>
        </div>
      ) : null}
      {submission.status === 'superseded' ? (
        <Notice tone="warning">{t('validation.toBe.supersededRound')}</Notice>
      ) : null}
      {!isValidator && open && refused.length > 0 ? (
        <Notice tone="info">
          <span data-testid="tobe-next-round">{t('validation.toBe.team.nextRound')}</span>
        </Notice>
      ) : null}

      {review.optimisations.length === 0 ? (
        <p className="muted">{t('validation.toBe.empty')}</p>
      ) : (
        <ul className="plain stack tobe-list" aria-label={t('validation.toBe.caption')}>
          {review.optimisations.map((optimisation) => (
            <li key={optimisation.id}>
              <OptimisationCard
                missionId={missionId}
                submission={submission}
                review={review}
                optimisation={optimisation}
                comments={comments}
                isValidator={isValidator}
                canComment={canComment}
                open={open}
                onReview={props.onReview}
                onChanged={onChanged}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Compteurs de décisions et clôture (maquette : acceptées, refusées, à décider, « Clore »). */
function StatusBar({
  missionId,
  submission,
  review,
  isValidator,
  open,
  onReview,
  onChanged,
}: TabProps & { review: ToBeReviewDto; open: boolean }) {
  const [closing, setClosing] = useState(false);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [guidance, setGuidance] = useState<CloseGuidance | null>(null);
  const { counts } = review;
  const canClose = open && review.blockers.length === 0;

  async function close(): Promise<void> {
    setBusy(true);
    try {
      const result = await endpoints.closeToBe(missionId, submission.id, comment.trim());
      showToast({
        tone: 'success',
        title: t('validation.toBe.close.done', {
          version: result.version,
          accepted: result.acceptedCount,
          rejected: result.rejectedCount,
        }),
      });
      setClosing(false);
      onReview(await endpoints.toBeReview(missionId, submission.id));
      onChanged();
      setGuidance(null);
    } catch (error) {
      const found = closeGuidance(error);
      if (found === null) {
        showToast({ tone: 'error', title: errorMessage(error) });
      } else {
        // Clôture bloquée ou recomposition impossible : message guidé, et vue relue (blocages à jour).
        setClosing(false);
        setGuidance(found);
        try {
          onReview(await endpoints.toBeReview(missionId, submission.id));
        } catch {
          // La vue précédente reste affichée.
        }
      }
    } finally {
      setBusy(false);
    }
  }

  // Un blocage levé (tout est décidé) n'a plus de raison d'être annoncé ; une recomposition
  // impossible reste affichée jusqu'à la prochaine clôture.
  const guided =
    guidance === null || (guidance.kind === 'blocked' && canClose)
      ? null
      : closeGuidanceText(guidance);

  return (
    <section className="card-soft stack-sm" aria-label={t('validation.toBe.status')}>
      <div className="row tobe-status" role="status" data-testid="tobe-status">
        <span data-testid="tobe-count-accepted">
          {t('validation.toBe.counts.accepted', { count: counts.accepted })}
        </span>
        <span data-testid="tobe-count-reserved">
          {t('validation.toBe.counts.reserved', { count: counts.reserved })}
        </span>
        <span data-testid="tobe-count-rejected">
          {t('validation.toBe.counts.rejected', { count: counts.rejected })}
        </span>
        <span data-testid="tobe-count-undecided">
          {t('validation.toBe.counts.undecided', { count: counts.undecided })}
        </span>
        {isValidator && open ? (
          <Button
            isDisabled={!canClose || busy}
            onPress={() => setClosing(true)}
            data-testid="tobe-close"
            aria-describedby={canClose ? undefined : CLOSE_HINT_ID}
          >
            {t('validation.toBe.close.button')}
          </Button>
        ) : null}
      </div>
      {guided !== null ? (
        <div data-testid="tobe-close-guidance">
          <Notice tone="warning" role="alert">
            <p className="strong">{guided.title}</p>
            {guided.lines.length > 0 ? (
              <ul className="plain stack-sm">
                {guided.lines.map((line) => (
                  <li key={line} className="small">
                    {line}
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="small">{guided.next}</p>
          </Notice>
        </div>
      ) : null}
      {isValidator && open && !canClose ? (
        <div id={CLOSE_HINT_ID} className="stack-sm" data-testid="tobe-close-hint">
          <p className="muted small">{t('validation.toBe.close.blockedHint')}</p>
          <details>
            <summary className="small strong">{t('validation.toBe.close.blockersHeading')}</summary>
            <ul className="plain stack-sm">
              {review.blockers.map((blocker) => (
                <li key={`${blocker.code}-${blocker.optimisation.id}`} className="small">
                  {blockerText(blocker)}
                </li>
              ))}
            </ul>
          </details>
        </div>
      ) : null}
      <Dialog title={t('validation.toBe.close.title')} isOpen={closing} onOpenChange={setClosing}>
        <div className="stack" data-testid="tobe-close-dialog">
          <p>
            {t('validation.toBe.close.body', {
              accepted: counts.accepted,
              rejected: counts.rejected,
            })}
          </p>
          <TextField
            label={t('validation.toBe.close.comment')}
            multiline
            value={comment}
            onChange={setComment}
          />
          <div className="row end">
            <Button variant="secondary" onPress={() => setClosing(false)}>
              {t('ui.cancel')}
            </Button>
            <Button isDisabled={busy} onPress={() => void close()} data-testid="tobe-close-confirm">
              {t('validation.toBe.close.confirm')}
            </Button>
          </div>
        </div>
      </Dialog>
    </section>
  );
}

interface CardProps {
  missionId: string;
  submission: SubmissionDto;
  review: ToBeReviewDto;
  optimisation: ToBeOptimisationDto;
  comments: CommentDto[];
  isValidator: boolean;
  canComment: boolean;
  open: boolean;
  onReview: (review: ToBeReviewDto) => void;
  onChanged: () => void;
}

function OptimisationCard({
  missionId,
  submission,
  review,
  optimisation: o,
  comments,
  isValidator,
  canComment,
  open,
  onReview,
  onChanged,
}: CardProps) {
  const mission = useMission();
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [cascade, setCascade] = useState<CascadePreviewDto | null>(null);
  const [showThread, setShowThread] = useState(false);
  const headingId = `tobe-${o.id}`;
  const decision = o.decision;
  const locked = !open || (decision?.locked ?? false);
  const blockedDeps = rejectedDependencies(review, o);
  const cost = rangeText('validation.toBe.card.cost', o.gain.costEurPerYear);
  const time = rangeText('validation.toBe.card.time', o.gain.timeHoursPerYear);
  const canPropose =
    !isValidator &&
    (mission.myRole === 'manager' || mission.myRole === 'consultant') &&
    needsAlternative(review).some((x) => x.id === o.id);
  const count = commentCount(comments, submission.id, OPTIMISATION, o.id);

  async function send(value: 'accepted' | 'rejected', cascadeIds: string[]): Promise<void> {
    setBusy(true);
    try {
      const result = await endpoints.decideOptimisation(missionId, submission.id, o.id, {
        value,
        ...(comment.trim() === '' ? {} : { comment: comment.trim() }),
        ...(value === 'rejected' ? { cascadeIds } : {}),
      });
      showToast({
        tone: 'success',
        title:
          value === 'accepted'
            ? t('validation.toBe.decision.accepted', { code: o.code })
            : result.cascaded.length === 0
              ? t('validation.toBe.decision.refused', { code: o.code })
              : t('validation.toBe.decision.refusedCascade', {
                  code: o.code,
                  count: result.cascaded.length,
                }),
      });
      setCascade(null);
      setComment('');
      onReview(result.review);
      onChanged();
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  /** Refuser : la cascade est annoncée d'abord ; sans optimisation dépendante, le refus est direct. */
  async function refuse(): Promise<void> {
    setBusy(true);
    try {
      const preview = await endpoints.toBeCascade(missionId, submission.id, o.id);
      if (preview.affected.length === 0) {
        setBusy(false);
        await send(REJECTED, []);
      } else {
        setCascade(preview);
        setBusy(false);
      }
    } catch (error) {
      setBusy(false);
      showToast({
        tone: 'error',
        title: t('validation.toBe.cascade.loadFailed'),
        description: errorMessage(error),
      });
    }
  }

  function confirmCascade(): Promise<void> {
    return send(
      REJECTED,
      (cascade?.affected ?? []).map((a) => a.id),
    );
  }

  async function propose(): Promise<void> {
    setBusy(true);
    try {
      const result = await endpoints.proposeAlternative(missionId, o.id);
      showToast({
        tone: 'success',
        title: t('validation.toBe.team.alternativeDone', { code: result.alternative.code }),
      });
      onChanged();
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      className={`card-soft stack tobe-card tobe-card--${stateTone(o.state)}`}
      aria-labelledby={headingId}
      data-testid="tobe-card"
      data-code={o.code}
      data-state={o.state}
    >
      <div className="row row-between">
        <span className="small strong muted">
          <span className="mono">{o.code}</span>
          {o.alternativeOf === null
            ? ''
            : ` · ${t('validation.toBe.card.alternativeOf', { code: o.alternativeOf.code })}`}
        </span>
        {o.quickWin ? (
          <span data-testid="tobe-quick-win">
            <StatusBadge tone="success">{t('validation.toBe.card.quickWin')}</StatusBadge>
          </span>
        ) : null}
      </div>
      <h3 id={headingId} className="h4">
        {o.label}
      </h3>
      {o.description === null ? null : <p className="small">{o.description}</p>}
      <p className="small" data-testid="tobe-finding">
        {o.findings.length === 0
          ? t('validation.toBe.card.findingNone')
          : t('validation.toBe.card.finding', {
              label: o.findings.map((f) => f.label).join(' ; '),
            })}
      </p>
      <p className="small strong" data-testid="tobe-gain-effort">
        {t('validation.toBe.card.gainEffort', { gain: o.gain.score, effort: o.effort.score })}
      </p>
      {o.dependsOn.length === 0 ? null : (
        <p className="small tobe-note" data-testid="tobe-depends">
          {t('validation.toBe.card.dependsOn', { list: refList(o.dependsOn) })}
        </p>
      )}
      {o.dependents.length === 0 ? null : (
        <p className="small tobe-note" data-testid="tobe-dependents">
          {t('validation.toBe.card.dependents', { list: refList(o.dependents) })}
        </p>
      )}
      {o.alternatives.length === 0 ? null : (
        <p className="small strong" data-testid="tobe-alternatives">
          {t('validation.toBe.card.alternatives', { list: refList(o.alternatives) })}
        </p>
      )}
      <details className="opt-details">
        <summary className="small strong">{t('validation.toBe.card.details')}</summary>
        <ul className="plain stack-sm">
          {cost === null ? null : <li className="small">{cost}</li>}
          {time === null ? null : <li className="small">{time}</li>}
          <li className="small">
            {t('validation.toBe.card.formula', { formula: o.gain.formula })}
          </li>
          <li className="small">
            {t('validation.toBe.card.effortWhy', { why: o.effort.justification })}
          </li>
          {o.touched.length === 0 ? null : (
            <li className="small">
              {t('validation.toBe.card.touched', {
                list: o.touched.map((e) => e.label).join(' ; '),
              })}
            </li>
          )}
          {o.addedCount === 0 ? null : (
            <li className="small">{t('validation.toBe.card.added', { count: o.addedCount })}</li>
          )}
        </ul>
      </details>

      <div className="stack-sm">
        <p
          className={`small strong tobe-state tobe-state--${stateTone(o.state)}`}
          data-testid="tobe-state"
        >
          {stateText(review, o)}
        </p>
        {decision === null ? null : (
          <p className="small muted" data-testid="tobe-decision">
            {t('validation.toBe.decision.by', {
              name: decision.by.name,
              date: formatDateTime(decision.at),
              round: decision.round,
            })}
            {decision.comment === null
              ? ''
              : ` · ${t('validation.toBe.decision.withComment', { comment: decision.comment })}`}
            {decision.locked ? ` · ${t('validation.toBe.decision.locked')}` : ''}
          </p>
        )}
        {isValidator && !locked ? (
          <div className="stack-sm">
            <div className="row">
              <Button
                variant="secondary"
                aria-pressed={o.state === 'accepted' || o.state === 'accepted_with_reservation'}
                aria-label={t('validation.toBe.decision.acceptLabel', { code: o.code })}
                isDisabled={busy || blockedDeps.length > 0}
                onPress={() => void send(ACCEPTED, [])}
                data-testid="tobe-accept"
              >
                {t('validation.toBe.decision.accept')}
              </Button>
              <Button
                variant="danger"
                aria-pressed={o.state === 'rejected'}
                aria-label={t('validation.toBe.decision.refuseLabel', { code: o.code })}
                isDisabled={busy}
                onPress={() => void refuse()}
                data-testid="tobe-refuse"
              >
                {t('validation.toBe.decision.refuse')}
              </Button>
            </div>
            <TextField
              label={t('validation.toBe.decision.commentLabel', { code: o.code })}
              value={comment}
              onChange={setComment}
            />
          </div>
        ) : null}
        {canPropose ? (
          <div className="stack-sm" data-testid="tobe-alternative-zone">
            <p className="small">{t('validation.toBe.team.alternativeHelp', { code: o.code })}</p>
            <div className="row">
              <Button
                isDisabled={busy}
                aria-label={t('validation.toBe.team.alternativeLabel', { code: o.code })}
                onPress={() => void propose()}
                data-testid="tobe-alternative"
              >
                {busy
                  ? t('validation.toBe.team.alternativeBusy')
                  : t('validation.toBe.team.alternative')}
              </Button>
              <Link
                href={`/missions/${missionId}/to-be`}
                className="pr-button pr-button--secondary"
              >
                {t('validation.toBe.team.goToBe')}
              </Link>
            </div>
          </div>
        ) : null}
        <div>
          <Button
            variant="quiet"
            aria-expanded={showThread}
            aria-label={t('validation.comments.toggleLabel', { name: o.code, count })}
            onPress={() => setShowThread(!showThread)}
            data-testid="tobe-comments-toggle"
          >
            {t('validation.comments.toggle', { count })}
          </Button>
        </div>
        {showThread ? (
          <CommentThread
            missionId={missionId}
            submission={submission}
            targetKind={OPTIMISATION}
            targetId={o.id}
            title={t('validation.toBe.comments.forOptimisation', { code: o.code })}
            comments={comments}
            canComment={canComment}
            onChanged={onChanged}
          />
        ) : null}
      </div>

      <Dialog
        title={t('validation.toBe.cascade.title', { code: o.code })}
        isOpen={cascade !== null}
        onOpenChange={(next) => {
          if (!next) setCascade(null);
        }}
      >
        <div className="stack" data-testid="cascade-dialog">
          <p>{t('validation.toBe.cascade.body', { code: o.code })}</p>
          <ul className="stack-sm" data-testid="cascade-list">
            {(cascade?.affected ?? []).map((item) => (
              <li key={item.id} data-code={item.code}>
                {cascadeItemText(item)}
              </li>
            ))}
          </ul>
          <p className="muted small">{t('validation.toBe.cascade.note', { code: o.code })}</p>
          <div className="row end">
            <Button variant="secondary" onPress={() => setCascade(null)}>
              {t('ui.cancel')}
            </Button>
            <Button
              variant="danger"
              isDisabled={busy}
              onPress={() => void confirmCascade()}
              data-testid="cascade-confirm"
            >
              {t('validation.toBe.cascade.confirm', { count: (cascade?.affected.length ?? 0) + 1 })}
            </Button>
          </div>
        </div>
      </Dialog>
    </article>
  );
}
