import { describe, expect, it } from 'vitest';
import { isApproved, recetteGate } from './generation.service.js';

type Gate = Parameters<typeof recetteGate>;
const row = (status: string) => ({ status }) as unknown as Gate[0];
const review = (revision: string) => ({ revision }) as unknown as Gate[1][number];
const decision = (kind: 'approved' | 'correction_requested', revision: string) =>
  ({ decision: kind, revision }) as unknown as Gate[2][number];

describe('barrière de la recette', () => {
  it('une approbation de la révision relue ouvre la recette', () => {
    const gate = recetteGate(
      row('completed'),
      [review('abcdef0123456789')],
      [decision('approved', 'abcdef0123456789')],
    );
    expect(gate).toEqual({ allowed: true, reason: null, revision: 'abcdef012345' });
  });

  it('une demande de correction sur la même révision annule l’approbation donnée avant elle (correction sans effet)', () => {
    // Même révision : la correction n'a rien changé, mais le consultant avait demandé qu'on la change.
    const approvals = [decision('approved', 'r1'), decision('correction_requested', 'r1')];
    expect(isApproved(approvals, 'r1')).toBe(false);
    expect(recetteGate(row('completed'), [review('r1')], approvals)).toEqual({
      allowed: false,
      reason: 'NOT_APPROVED',
      revision: null,
    });
  });

  it('une approbation postérieure à la demande de correction vaut de nouveau', () => {
    const approvals = [
      decision('approved', 'r1'),
      decision('correction_requested', 'r1'),
      decision('approved', 'r1'),
    ];
    expect(isApproved(approvals, 'r1')).toBe(true);
  });

  it('une demande de correction sur une autre révision ne concerne pas celle-ci', () => {
    const approvals = [decision('correction_requested', 'r0'), decision('approved', 'r1')];
    expect(isApproved(approvals, 'r1')).toBe(true);
  });

  it('exige un code terminé et relu', () => {
    expect(recetteGate(row('fixing'), [review('r1')], []).reason).toBe('NOT_COMPLETED');
    expect(recetteGate(row('completed'), [], []).reason).toBe('NOT_REVIEWED');
  });
});
