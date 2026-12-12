import { describe, expect, it } from 'vitest';
import { generationJobExpirySeconds, generationStaleSeconds } from './timing.js';

const env = {
  APPGEN_CHECK_WAIT_SECONDS: 3300,
  APPGEN_MAX_RUN_SECONDS: 21_600,
  APPGEN_STALE_SECONDS: undefined,
};

describe('délais de la génération', () => {
  it('la tâche expire après le pire cas de l’agent (échéance + contrôles + étape + marge)', () => {
    const expiry = generationJobExpirySeconds(env);
    expect(expiry).toBeGreaterThan(env.APPGEN_MAX_RUN_SECONDS + env.APPGEN_CHECK_WAIT_SECONDS);
    // Plus long que l'ancienne valeur fixe de 4 h qui coupait le pire cas.
    expect(expiry).toBeGreaterThan(4 * 3600);
    expect(generationJobExpirySeconds({ ...env, APPGEN_MAX_RUN_SECONDS: 600 })).toBeLessThan(
      expiry,
    );
  });

  it('le seuil d’abandon dépasse une attente de contrôles et se configure', () => {
    expect(generationStaleSeconds(env)).toBeGreaterThan(env.APPGEN_CHECK_WAIT_SECONDS);
    expect(generationStaleSeconds({ ...env, APPGEN_STALE_SECONDS: 120 })).toBe(120);
  });
});
