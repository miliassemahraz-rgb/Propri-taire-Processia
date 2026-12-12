import type { Env } from '@processia/config/env';

type TimingEnv = Pick<
  Env,
  'APPGEN_CHECK_WAIT_SECONDS' | 'APPGEN_MAX_RUN_SECONDS' | 'APPGEN_STALE_SECONDS'
>;

/** Marge laissée à l'agent pour enregistrer son statut terminal après la dernière étape. */
const EXPIRY_MARGIN_SECONDS = 15 * 60;
/** Une étape de l'agent (appel IA, écriture) en plus d'une attente de contrôles. */
const STEP_SECONDS = 30 * 60;

/**
 * Expiration de la tâche pg-boss `appgen.generate` : l'agent s'arrête à `APPGEN_MAX_RUN_SECONDS`
 * (il n'entame plus d'étape), la dernière étape entamée peut durer au plus une attente de
 * contrôles plus une étape ; la tâche n'expire qu'après, avec une marge. Le moteur enregistre donc
 * toujours un statut terminal avant l'expiration.
 */
export function generationJobExpirySeconds(env: TimingEnv): number {
  return (
    env.APPGEN_MAX_RUN_SECONDS +
    env.APPGEN_CHECK_WAIT_SECONDS +
    STEP_SECONDS +
    EXPIRY_MARGIN_SECONDS
  );
}

/** Inactivité (`updated_at`) au-delà de laquelle une génération active est tenue pour abandonnée. */
export function generationStaleSeconds(env: TimingEnv): number {
  return env.APPGEN_STALE_SECONDS ?? env.APPGEN_CHECK_WAIT_SECONDS + STEP_SECONDS;
}
