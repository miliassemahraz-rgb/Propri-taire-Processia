import { z } from 'zod';
import { ISODateTimeSchema, PersistentElementIdSchema, UserIdSchema } from '../../schema/ids.js';
import { AppElementSchema } from './element.js';

/** Version du schéma du document du modèle de l'application. */
export const CURRENT_APP_SCHEMA_VERSION = 1 as const;

export const RejectedAppHypothesisSchema = z.strictObject({
  element: AppElementSchema,
  by: UserIdSchema,
  at: ISODateTimeSchema,
  reason: z.string().optional(),
});
export type RejectedAppHypothesis = z.infer<typeof RejectedAppHypothesisSchema>;

/**
 * Le modèle de l'application d'une mission : un document JSON versionné, comme le modèle métier.
 * `toBeVersion` est la version du modèle métier (TO-BE recomposé) à laquelle les `fromIds` se
 * rapportent.
 */
export const AppModelSchema = z
  .strictObject({
    schemaVersion: z.literal(CURRENT_APP_SCHEMA_VERSION),
    missionId: z.string().min(1),
    version: z.number().int().positive(),
    toBeVersion: z.number().int().nonnegative(),
    elements: z.record(PersistentElementIdSchema, AppElementSchema),
    rejectedHypotheses: z.array(RejectedAppHypothesisSchema),
  })
  .superRefine((model, ctx) => {
    for (const [key, element] of Object.entries(model.elements)) {
      if (element.id !== key) {
        ctx.addIssue({
          code: 'custom',
          path: ['elements', key, 'id'],
          message: `L'id de l'élément (${element.id}) diffère de sa clé (${key})`,
        });
      }
    }
  })
  .meta({ id: 'AppModel' });
export type AppModel = z.infer<typeof AppModelSchema>;
