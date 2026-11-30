import type { z } from 'zod';
import { formatIssues, type ParseIssue } from '../parse.js';
import { AppModelSchema, CURRENT_APP_SCHEMA_VERSION, type AppModel } from './schema/app-model.js';

export type ParseAppModelResult =
  { ok: true; model: AppModel } | { ok: false; errors: ParseIssue[] };

/**
 * Valide un instantané JSON du modèle de l'application. Version 1 : aucune migration ; une
 * évolution du schéma ajoutera ici le cadre de `migrateToCurrent`. Ne lève jamais d'exception.
 */
export function parseAppModel(json: unknown): ParseAppModelResult {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { ok: false, errors: [{ path: '', message: 'Le modèle doit être un objet JSON' }] };
  }
  const declared = (json as { schemaVersion?: unknown }).schemaVersion;
  if (typeof declared !== 'number' || !Number.isInteger(declared)) {
    return {
      ok: false,
      errors: [{ path: 'schemaVersion', message: 'schemaVersion absent ou invalide' }],
    };
  }
  if (declared > CURRENT_APP_SCHEMA_VERSION) {
    return {
      ok: false,
      errors: [
        {
          path: 'schemaVersion',
          message: `schemaVersion ${declared} plus récent que la version prise en charge (${CURRENT_APP_SCHEMA_VERSION})`,
        },
      ],
    };
  }
  const result = AppModelSchema.safeParse(json);
  if (result.success) return { ok: true, model: result.data };
  return { ok: false, errors: formatIssues(result.error as z.ZodError) };
}

/** Version 0 : la mission n'a pas encore de modèle d'application (non stocké). */
export function emptyAppModel(missionId: string): AppModel {
  return {
    schemaVersion: CURRENT_APP_SCHEMA_VERSION,
    missionId,
    version: 0,
    toBeVersion: 0,
    elements: {},
    rejectedHypotheses: [],
  };
}
