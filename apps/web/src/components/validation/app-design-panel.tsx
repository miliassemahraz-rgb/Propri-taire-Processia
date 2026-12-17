'use client';

import { useState } from 'react';
import type { CommentTargetKind, SubmissionMockupDto } from '@processia/contracts';
import { t } from '@processia/i18n';
import { Button, Dialog, Notice, Select, Tabs, TextField, showToast } from '@processia/ui';
import { endpoints } from '../../lib/endpoints';
import { errorMessage } from '../../lib/errors';
import { formatDateTime, formatLongDate } from '../../lib/format';
import { MockupFrame } from '../mockups/mockup-frame';
import { CommentThread } from './comment-thread';
import { ElementsTab, Loading, TeamActions, useFrozen, type PanelProps } from './dossier-panel';

const ELEMENT: CommentTargetKind = 'element';
const SUBMISSION: CommentTargetKind = 'submission';
const TAB = { mockups: 'mockups', elements: 'elements', discussion: 'discussion' } as const;

function MockupsTab({
  missionId,
  submission,
  comments,
  canComment,
  onChanged,
}: Pick<PanelProps, 'missionId' | 'submission' | 'comments' | 'canComment' | 'onChanged'>) {
  const list = useFrozen(
    submission.id,
    () => endpoints.submissionMockups(missionId, submission.id),
    [missionId],
  );
  const [screenId, setScreenId] = useState<string | null>(null);
  return (
    <Loading state={list}>
      {(screens: SubmissionMockupDto[]) => {
        const current = screens.find((s) => s.screenId === screenId) ?? screens[0] ?? null;
        if (current === null) return <p className="muted">{t('validation.design.empty')}</p>;
        return (
          <div className="stack">
            <p className="muted">{t('validation.design.mockupsIntro')}</p>
            <Select
              label={t('validation.design.select')}
              value={current.screenId}
              onChange={setScreenId}
              placeholder={t('validation.design.select')}
              options={screens.map((s) => ({ id: s.screenId, label: `${s.code} ${s.label}` }))}
            />
            <p className="muted small">
              {t('validation.design.roles', { roles: current.roles.join(', ') })}
            </p>
            <FrozenMockup missionId={missionId} submissionId={submission.id} screen={current} />
            <CommentThread
              missionId={missionId}
              submission={submission}
              targetKind={ELEMENT}
              targetId={current.screenId}
              title={t('validation.comments.forElement', { code: current.code })}
              comments={comments}
              canComment={canComment}
              onChanged={onChanged}
            />
          </div>
        );
      }}
    </Loading>
  );
}

function FrozenMockup({
  missionId,
  submissionId,
  screen,
}: {
  missionId: string;
  submissionId: string;
  screen: SubmissionMockupDto;
}) {
  const doc = useFrozen(
    submissionId,
    () => endpoints.submissionMockup(missionId, submissionId, screen.screenId),
    [missionId, screen.screenId],
  );
  return (
    <Loading state={doc}>
      {(value) => (
        <MockupFrame
          html={value.html}
          title={t('validation.design.frameTitle', { code: value.code, label: value.label })}
        />
      )}
    </Loading>
  );
}

function DecisionActions({
  missionId,
  submission,
  onChanged,
}: Pick<PanelProps, 'missionId' | 'submission' | 'onChanged'>) {
  const [validateOpen, setValidateOpen] = useState(false);
  const [refuseOpen, setRefuseOpen] = useState(false);
  const [comment, setComment] = useState('');
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);

  async function validate(): Promise<void> {
    setBusy(true);
    try {
      const result = await endpoints.validateSubmission(missionId, submission.id, comment.trim());
      showToast({
        tone: 'success',
        title: t('validation.design.validateDone', { count: result.validatedCount }),
      });
      setValidateOpen(false);
      onChanged();
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  async function refuse(): Promise<void> {
    if (comment.trim() === '') {
      setMissing(true);
      return;
    }
    setBusy(true);
    try {
      await endpoints.refuseSubmission(missionId, submission.id, comment.trim());
      showToast({ tone: 'success', title: t('validation.design.refuse.done') });
      setRefuseOpen(false);
      onChanged();
    } catch (error) {
      showToast({ tone: 'error', title: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="row">
      <Button
        onPress={() => {
          setComment('');
          setValidateOpen(true);
        }}
        data-testid="design-validate"
      >
        {t('validation.validate.button')}
      </Button>
      <Button
        variant="secondary"
        onPress={() => {
          setComment('');
          setMissing(false);
          setRefuseOpen(true);
        }}
        data-testid="design-refuse"
      >
        {t('validation.design.refuse.button')}
      </Button>
      <Dialog
        title={t('validation.design.validateTitle')}
        isOpen={validateOpen}
        onOpenChange={setValidateOpen}
      >
        <div className="stack" data-testid="validate-dialog">
          <p>{t('validation.design.validateBody', { version: submission.modelVersion })}</p>
          <TextField
            label={t('validation.validate.comment')}
            multiline
            value={comment}
            onChange={setComment}
          />
          <div className="row end">
            <Button variant="secondary" onPress={() => setValidateOpen(false)}>
              {t('ui.cancel')}
            </Button>
            <Button isDisabled={busy} onPress={() => void validate()}>
              {t('validation.validate.confirm')}
            </Button>
          </div>
        </div>
      </Dialog>
      <Dialog
        title={t('validation.design.refuse.title')}
        isOpen={refuseOpen}
        onOpenChange={setRefuseOpen}
      >
        <div className="stack" data-testid="refuse-dialog">
          <p>{t('validation.design.refuse.body')}</p>
          <TextField
            label={t('validation.design.refuse.comment')}
            multiline
            value={comment}
            onChange={(value) => {
              setComment(value);
              setMissing(false);
            }}
            isInvalid={missing}
            errorMessage={missing ? t('validation.design.refuse.required') : undefined}
          />
          <div className="row end">
            <Button variant="secondary" onPress={() => setRefuseOpen(false)}>
              {t('ui.cancel')}
            </Button>
            <Button isDisabled={busy} onPress={() => void refuse()}>
              {t('validation.design.refuse.confirm')}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

/**
 * Soumission de la conception de l'application (WP-30, ADR 0049) : maquettes de la version figée
 * (cadre isolé, commentaires par écran), éléments du modèle, discussion, et la décision du
 * validateur : valider ou refuser avec un commentaire obligatoire.
 */
export function AppDesignPanel(props: PanelProps) {
  const {
    missionId,
    submission,
    comments,
    isValidator,
    canComment,
    onChanged,
    latestId,
    onSelect,
  } = props;
  const decided = submission.decidedAt !== null;
  return (
    <div className="stack-lg" data-testid="design-panel" data-status={submission.status}>
      <section className="stack-sm" aria-labelledby="submission-title">
        <h2 id="submission-title" className="h3" data-testid="submission-title">
          {t('validation.submissions.round', { round: submission.round })}
        </h2>
        <p className="muted" data-testid="submission-summary">
          {t('validation.submissions.summary', {
            version: submission.modelVersion,
            date: formatDateTime(submission.submittedAt),
            name: submission.submittedBy.name,
          })}
        </p>
        <div data-testid="frozen-notice">
          <Notice tone="info">
            {t('validation.frozenNotice', { version: submission.modelVersion })}
          </Notice>
        </div>
        {submission.status === 'validated' && decided ? (
          <div data-testid="validated-banner">
            <Notice tone="success">
              {t('validation.design.validatedBanner', {
                date: formatLongDate(submission.decidedAt ?? submission.submittedAt),
                name: submission.decidedBy?.name ?? '',
              })}
            </Notice>
          </div>
        ) : null}
        {submission.status === 'refused' && decided ? (
          <div data-testid="refused-banner">
            <Notice tone="warning">
              {t('validation.design.refusedBanner', {
                date: formatLongDate(submission.decidedAt ?? submission.submittedAt),
                name: submission.decidedBy?.name ?? '',
                comment: submission.refusalReason ?? '',
              })}
            </Notice>
          </div>
        ) : null}
        {submission.status === 'superseded' ? (
          <Notice tone="warning">
            {t('validation.supersededBanner')}{' '}
            {latestId !== null && latestId !== submission.id ? (
              <Button variant="quiet" onPress={() => onSelect(latestId)}>
                {t('validation.supersededLink')}
              </Button>
            ) : null}
          </Notice>
        ) : null}
        {isValidator && submission.status === 'submitted' ? (
          <DecisionActions missionId={missionId} submission={submission} onChanged={onChanged} />
        ) : null}
        {!isValidator ? (
          <TeamActions
            missionId={missionId}
            submission={submission}
            onChanged={onChanged}
            perElementDecision={false}
            goTo={{
              href: `/missions/${missionId}/maquettes`,
              label: t('validation.design.teamGo'),
            }}
          />
        ) : null}
      </section>

      <Tabs
        label={t('validation.tabs.label')}
        items={[
          {
            id: TAB.mockups,
            label: t('validation.tabs.mockups'),
            content: (
              <MockupsTab
                missionId={missionId}
                submission={submission}
                comments={comments}
                canComment={canComment}
                onChanged={onChanged}
              />
            ),
          },
          {
            id: TAB.elements,
            label: t('validation.tabs.elements'),
            content: (
              <ElementsTab
                missionId={missionId}
                submission={submission}
                comments={comments}
                canComment={canComment}
                onChanged={onChanged}
              />
            ),
          },
          {
            id: TAB.discussion,
            label: t('validation.tabs.discussion'),
            content: (
              <CommentThread
                missionId={missionId}
                submission={submission}
                targetKind={SUBMISSION}
                targetId={submission.id}
                title={t('validation.comments.forSubmission')}
                comments={comments}
                canComment={canComment}
                onChanged={onChanged}
              />
            ),
          },
        ]}
      />
    </div>
  );
}
