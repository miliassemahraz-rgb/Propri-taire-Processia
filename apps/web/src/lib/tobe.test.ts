import { describe, expect, it } from 'vitest';
import type { ToBeOptimisationDto, ToBeReviewDto, ToBeState } from '@processia/contracts';
import { ApiRequestError } from './api';
import {
  blockerText,
  cascadeItemText,
  closeGuidance,
  closeGuidanceText,
  type CloseGuidance,
  needsAlternative,
  pendingDependencies,
  rangeText,
  refList,
  rejectedDependencies,
  stateText,
  stateTone,
} from './tobe';

const ref = (code: string) => ({ id: code, code, label: `Optimisation ${code}` });

function item(
  code: string,
  state: ToBeState,
  extra: Partial<ToBeOptimisationDto> = {},
): ToBeOptimisationDto {
  return {
    ...ref(code),
    description: null,
    findings: [],
    gain: { score: 3, costEurPerYear: null, timeHoursPerYear: null, formula: 'x' },
    effort: { score: 2, justification: 'y' },
    quickWin: false,
    dependsOn: [],
    dependents: [],
    touched: [],
    addedCount: 0,
    alternativeOf: null,
    alternatives: [],
    alternativeProposed: false,
    state,
    decision: null,
    ...extra,
  };
}

const decision = (cause: 'direct' | 'cascade', from?: string) => ({
  value: 'rejected' as const,
  cause,
  cascadeFrom: from === undefined ? null : ref(from),
  comment: null,
  refusalReason: null,
  by: { id: 'u', name: 'Validateur' },
  at: '2026-11-29T10:00:00.000Z',
  round: 1,
  locked: false,
});

const review = (optimisations: ToBeOptimisationDto[]): ToBeReviewDto => ({
  submissionId: 's',
  round: 1,
  status: 'submitted',
  modelVersion: 3,
  optimisations,
  counts: { accepted: 0, reserved: 0, rejected: 0, undecided: 0 },
  blockers: [],
  compositionVersion: null,
});

describe('stateText', () => {
  const a = item('OPT-01', 'accepted');
  const b = item('OPT-02', 'undecided', { dependsOn: [ref('OPT-01')] });
  const c = item('OPT-03', 'accepted_with_reservation', {
    dependsOn: [ref('OPT-01'), ref('OPT-02')],
  });
  const r = review([a, b, c]);

  it('décrit chaque état en français, sans dépendre de la couleur', () => {
    expect(stateText(r, a)).toBe('Acceptée');
    expect(stateText(r, b)).toBe('À décider');
    expect(stateText(r, c)).toBe('Acceptée sous réserve de OPT-02');
    expect(stateText(r, item('OPT-04', 'rejected', { decision: decision('direct') }))).toBe(
      'Refusée',
    );
    expect(
      stateText(r, item('OPT-05', 'rejected', { decision: decision('cascade', 'OPT-01') })),
    ).toBe('Refusée en cascade (dépend de OPT-01)');
  });

  it('liste les dépendances non acceptées, puis les dépendances refusées', () => {
    expect(refList(pendingDependencies(r, c))).toBe('OPT-02');
    const withRejected = review([a, item('OPT-02', 'rejected'), c]);
    expect(refList(rejectedDependencies(withRejected, c))).toBe('OPT-02');
    expect(rejectedDependencies(r, c)).toEqual([]);
  });

  it('associe un ton à chaque état', () => {
    expect(stateTone('accepted')).toBe('success');
    expect(stateTone('accepted_with_reservation')).toBe('warning');
    expect(stateTone('rejected')).toBe('danger');
    expect(stateTone('undecided')).toBe('neutral');
  });
});

describe('cascade et clôture', () => {
  it('annonce chaque optimisation touchée avec son état actuel', () => {
    expect(cascadeItemText({ ...ref('OPT-02'), state: 'accepted_with_reservation' })).toBe(
      'OPT-02 Optimisation OPT-02 (actuellement : Acceptée sous réserve)',
    );
    expect(cascadeItemText({ ...ref('OPT-03'), state: 'undecided' })).toContain('À décider');
  });

  it('dit ce qui empêche la clôture', () => {
    expect(blockerText({ code: 'UNDECIDED', optimisation: ref('OPT-02'), dependencies: [] })).toBe(
      'OPT-02 reste à décider.',
    );
    expect(
      blockerText({
        code: 'DEPENDENCY_NOT_ACCEPTED',
        optimisation: ref('OPT-03'),
        dependencies: [ref('OPT-02')],
      }),
    ).toBe('OPT-03 est acceptée alors que OPT-02 ne le sont pas encore.');
  });

  it('formate les fourchettes de gain', () => {
    expect(
      rangeText('validation.toBe.card.cost', { low: 720, high: 4320, unit: '€/an' }),
    ).toContain('€/an');
    expect(rangeText('validation.toBe.card.time', null)).toBeNull();
  });
});

describe('needsAlternative', () => {
  const refused = item('OPT-01', 'rejected', { decision: decision('direct') });
  const cascaded = item('OPT-02', 'rejected', { decision: decision('cascade', 'OPT-01') });
  const replaced = item('OPT-04', 'rejected', {
    decision: decision('direct'),
    alternatives: [ref('OPT-09')],
  });

  it('propose une alternative aux seuls refus directs sans alternative', () => {
    const r = review([refused, cascaded, replaced, item('OPT-05', 'accepted')]);
    expect(needsAlternative(r).map((o) => o.code)).toEqual(['OPT-01']);
  });

  it('pas de seconde alternative tant que la première attend sa soumission', () => {
    const waiting = item('OPT-01', 'rejected', {
      decision: decision('direct'),
      alternativeProposed: true,
    });
    expect(needsAlternative(review([waiting]))).toEqual([]);
  });

  it('plus rien à proposer une fois la validation close', () => {
    expect(needsAlternative({ ...review([refused]), status: 'closed' })).toEqual([]);
    expect(needsAlternative({ ...review([refused]), compositionVersion: 7 })).toEqual([]);
  });
});

describe('closeGuidance (clôture bloquée, WP-27)', () => {
  const conflict = (details: unknown) => new ApiRequestError('CONFLICT', 409, details);

  it('clôture bloquée : optimisations à décider et dépendances non acceptées, par code', () => {
    const guidance = closeGuidance(
      conflict({
        reason: 'CLOSURE_BLOCKED',
        blockers: [
          { code: 'UNDECIDED', optimisation: 'OPT-02' },
          { code: 'DEPENDENCY_NOT_ACCEPTED', optimisation: 'OPT-03', dependencies: ['OPT-01'] },
        ],
      }),
    );
    expect(guidance).toEqual({
      kind: 'blocked',
      blockers: [
        { code: 'UNDECIDED', optimisation: 'OPT-02', dependencies: [] },
        { code: 'DEPENDENCY_NOT_ACCEPTED', optimisation: 'OPT-03', dependencies: ['OPT-01'] },
      ],
    });
    const text = closeGuidanceText(guidance as CloseGuidance);
    expect(text.title).toBe('La clôture est bloquée');
    expect(text.lines).toEqual([
      'OPT-02 reste à décider.',
      'OPT-03 est acceptée alors que OPT-01 ne le sont pas encore.',
    ]);
    expect(text.next).toContain('vos décisions sont conservées');
  });

  it('recomposition impossible : la cause et l’optimisation en cause sont nommées', () => {
    const guidance = closeGuidance(
      conflict({ reason: 'COMPOSITION_FAILED', detail: 'APPLY_FAILED', optimisation: 'OPT-04' }),
    );
    expect(guidance).toEqual({
      kind: 'composition',
      cause: 'APPLY_FAILED',
      optimisation: 'OPT-04',
    });
    const text = closeGuidanceText(guidance as CloseGuidance);
    expect(text.title).toBe('Le TO-BE n’a pas pu être recomposé');
    expect(text.lines[0]).toContain('OPT-04');
    expect(text.next).toContain('Prévenez le consultant');
    expect(text.next).toContain('OPT-04');
  });

  it('une cause inconnue reste guidée ; une autre erreur n’est pas une clôture bloquée', () => {
    expect(closeGuidance(conflict({ reason: 'COMPOSITION_FAILED', detail: 'AUTRE' }))).toEqual({
      kind: 'composition',
      cause: 'OTHER',
      optimisation: null,
    });
    expect(closeGuidance(conflict({ reason: 'NOT_SUBMITTED' }))).toBeNull();
    expect(closeGuidance(new Error('réseau'))).toBeNull();
    expect(closeGuidance(new ApiRequestError('FORBIDDEN', 403))).toBeNull();
  });
});
