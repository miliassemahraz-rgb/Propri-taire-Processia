'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AppDialogueDto, AppProposalDto } from '@processia/contracts';
import { t } from '@processia/i18n';
import { Button, Notice, StatusBadge, TextField } from '@processia/ui';
import { diffLines } from '../../lib/application';
import { endpoints } from '../../lib/endpoints';
import { errorMessage } from '../../lib/errors';

interface Props {
  missionId: string;
  canEdit: boolean;
  /** Recharge le modèle après l'application d'une proposition. */
  onApplied: (version: number) => void;
  /** Change à chaque modification du modèle : l'aperçu des propositions en attente est relu. */
  refreshKey: number;
}

const GLYPH = { added: '+', modified: '~', removed: '−' } as const;

/** Avant/après d'une proposition : ce qui est ajouté, modifié, supprimé, en texte (pas la couleur seule). */
function ProposalPreview({ proposal }: { proposal: AppProposalDto }) {
  const lines = diffLines(proposal.diff);
  return (
    <div className="stack-sm">
      <p className="small strong">{t('application.dialogue.preview')}</p>
      {lines.length === 0 ? (
        <p className="small muted">{t('application.dialogue.noChange')}</p>
      ) : (
        <ul className="plain stack-sm" data-testid="app-proposal-diff">
          {lines.map((line) => (
            <li key={`${line.change}-${line.code}`} className="small" data-change={line.change}>
              <span aria-hidden="true" className="mono">
                {GLYPH[line.change]}{' '}
              </span>
              <span className="strong">{t(`application.dialogue.change.${line.change}`)}</span> :{' '}
              <span className="mono">{line.code}</span> {line.label}
              {line.fields.length > 0 ? (
                <span className="muted"> ({line.fields.join(', ')})</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {proposal.warnings.length > 0 ? (
        <Notice tone="warning" role="status">
          <p className="strong">{t('application.dialogue.warnings')}</p>
          <ul className="plain" data-testid="app-proposal-warnings">
            {proposal.warnings.map((w) => (
              <li key={`${w.code}-${w.elementId}-${w.message}`} className="small">
                {w.message}
              </li>
            ))}
          </ul>
        </Notice>
      ) : null}
    </div>
  );
}

function ProposalCard({
  proposal,
  canEdit,
  busy,
  onApply,
  onDiscard,
  onRegenerate,
}: {
  proposal: AppProposalDto;
  canEdit: boolean;
  busy: boolean;
  onApply: (p: AppProposalDto) => void;
  onDiscard: (p: AppProposalDto) => void;
  onRegenerate: (p: AppProposalDto) => void;
}) {
  const pending = proposal.status === 'pending';
  return (
    <section
      className="card-soft stack-sm"
      aria-label={t('application.dialogue.proposal')}
      data-testid="app-proposal"
      data-status={proposal.status}
    >
      <div className="row row-between">
        <span className="small strong">{t('application.dialogue.proposal')}</span>
        <StatusBadge tone={proposal.status === 'applied' ? 'success' : 'info'}>
          {t(`application.dialogue.status.${proposal.status}`)}
        </StatusBadge>
      </div>
      {proposal.explanation === null ? null : <p className="small">{proposal.explanation}</p>}
      {pending || proposal.status === 'applied' ? <ProposalPreview proposal={proposal} /> : null}
      {proposal.adaptedToVersion === null || !pending ? null : (
        <p className="small muted">
          {t('application.dialogue.adapted', { version: proposal.adaptedToVersion })}
        </p>
      )}
      {proposal.status === 'applied' && proposal.appliedVersion !== null ? (
        <p className="small" data-testid="app-proposal-applied">
          {t('application.dialogue.appliedVersion', { version: proposal.appliedVersion })}
        </p>
      ) : null}
      {proposal.status === 'stale' ? (
        <Notice tone="warning" role="status">
          {t('application.dialogue.stale')}
        </Notice>
      ) : null}
      {canEdit && pending ? (
        <div className="row">
          <Button isDisabled={busy} onPress={() => onApply(proposal)} data-testid="app-apply">
            {t('application.dialogue.apply')}
          </Button>
          <Button
            variant="secondary"
            isDisabled={busy}
            onPress={() => onDiscard(proposal)}
            data-testid="app-discard"
          >
            {t('application.dialogue.discard')}
          </Button>
        </div>
      ) : null}
      {canEdit && proposal.status === 'stale' ? (
        <div className="row">
          <Button
            isDisabled={busy}
            onPress={() => onRegenerate(proposal)}
            data-testid="app-regenerate"
          >
            {t('application.dialogue.regenerate')}
          </Button>
          <Button variant="secondary" isDisabled={busy} onPress={() => onDiscard(proposal)}>
            {t('application.dialogue.discard')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * Dialogue de modification du modèle : une consigne en français produit une proposition, avec
 * l'avant/après ; rien n'est appliqué sans « Appliquer ».
 */
export function AppDialoguePanel({ missionId, canEdit, onApplied, refreshKey }: Props) {
  const [dialogue, setDialogue] = useState<AppDialogueDto | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const load = useCallback(async () => {
    try {
      setDialogue(await endpoints.appDialogue(missionId));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [missionId]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const send = (): Promise<void> =>
    run(async () => {
      const result = await endpoints.sendAppMessage(missionId, text.trim());
      setText('');
      setAnnouncement(
        result.proposal === null
          ? t('application.dialogue.answered')
          : t('application.dialogue.proposed'),
      );
    });

  const apply = (p: AppProposalDto): Promise<void> =>
    run(async () => {
      const result = await endpoints.applyAppProposal(missionId, p.id);
      setAnnouncement(t('application.dialogue.applied', { version: result.version }));
      onApplied(result.version);
    });

  const discard = (p: AppProposalDto): Promise<void> =>
    run(async () => {
      await endpoints.discardAppProposal(missionId, p.id);
      setAnnouncement(t('application.dialogue.discarded'));
    });

  const regenerate = (p: AppProposalDto): Promise<void> =>
    run(async () => {
      await endpoints.regenerateAppProposal(missionId, p.id);
      setAnnouncement(t('application.dialogue.proposed'));
    });

  const proposals = new Map((dialogue?.proposals ?? []).map((p) => [p.id, p] as const));

  return (
    <section
      aria-labelledby="app-dialogue-heading"
      className="stack"
      data-testid="app-dialogue-panel"
    >
      <h2 id="app-dialogue-heading" tabIndex={-1} className="h3">
        {t('application.dialogue.heading')}
      </h2>
      <p className="muted small">{t('application.dialogue.help')}</p>
      <p role="status" className="small pr-visually-hidden" data-testid="app-dialogue-announcement">
        {announcement}
      </p>
      {error === null ? null : (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      )}
      <ul className="plain stack" data-testid="app-dialogue-messages">
        {(dialogue?.messages ?? []).map((m) => {
          const proposal = m.proposalId === null ? undefined : proposals.get(m.proposalId);
          return (
            <li key={m.id} className="stack-sm" data-role={m.role}>
              <p className="small">
                <span className="strong">{t(`application.dialogue.role.${m.role}`)}</span> :{' '}
                {m.content}
              </p>
              {proposal === undefined ? null : (
                <ProposalCard
                  proposal={proposal}
                  canEdit={canEdit}
                  busy={busy}
                  onApply={(p) => void apply(p)}
                  onDiscard={(p) => void discard(p)}
                  onRegenerate={(p) => void regenerate(p)}
                />
              )}
            </li>
          );
        })}
      </ul>
      {canEdit ? (
        <div className="stack-sm">
          <TextField
            label={t('application.dialogue.composer')}
            description={t('application.dialogue.composerHelp')}
            multiline
            value={text}
            onChange={setText}
          />
          <div className="row">
            <Button
              isDisabled={busy || text.trim() === ''}
              onPress={() => void send()}
              data-testid="app-dialogue-send"
            >
              {t('application.dialogue.send')}
            </Button>
          </div>
        </div>
      ) : (
        <Notice tone="info">{t('application.dialogue.readOnly')}</Notice>
      )}
    </section>
  );
}
