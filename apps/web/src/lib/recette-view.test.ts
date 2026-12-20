import type { RecetteScenarioDef, RecetteStep } from '@processia/model';
import { describe, expect, it } from 'vitest';
import { buildRecetteScenarios, smallModel } from '@processia/model';
import { pathRoute, scenarioHeading, stepText } from './recette-view';

describe('texte lisible des scénarios de recette', () => {
  const scenarios = buildRecetteScenarios(smallModel().model);
  const path = scenarios[0];

  it('écrit chaque étape en français, sans clé ni paramètre brut', () => {
    expect(path).toBeDefined();
    for (const step of path?.steps ?? []) {
      const text = stepText(step, 'Dossier');
      expect(text.length).toBeGreaterThan(10);
      expect(text).not.toMatch(/[{}]|recette\./);
    }
  });

  it('donne le chemin parcouru en titre', () => {
    expect(path).toBeDefined();
    if (path === undefined) return;
    expect(pathRoute(path)).toEqual(['Ouvert', 'Clos']);
    expect(scenarioHeading(path)).toBe('Cycle du dossier, chemin : Ouvert → Clos');
  });

  it('écrit une exception avec son circuit', () => {
    const def: RecetteScenarioDef = {
      scenarioId: 'exception:x',
      kind: 'exception',
      workflowCode: 'WFL-01',
      workflowLabel: 'Cycle',
      entityLabel: 'Dossier',
      exceptionLabel: 'Blocage',
      roles: ['Chef'],
      steps: [
        {
          kind: 'trigger',
          action: 'state_overdue',
          stateLabel: 'Ouvert',
          days: 5,
          roles: [],
        },
        { kind: 'exception_step', label: 'Prévenir', action: 'notify', roles: ['Chef'] },
        { kind: 'resume', stateLabel: 'Ouvert', roles: [] },
      ],
    };
    expect(scenarioHeading(def)).toBe('Cycle, exception : Blocage');
    expect(stepText(def.steps[0] as RecetteStep, 'Dossier')).toContain('dépasser 5 jours');
    expect(stepText(def.steps[1] as RecetteStep, 'Dossier')).toBe(
      'Chef : « Prévenir » (notifier).',
    );
  });
});
