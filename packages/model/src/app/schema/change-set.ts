import { z } from 'zod';
import { ElementIdSchema } from '../../schema/ids.js';
import { ElementStatusSchema } from '../../schema/provenance.js';
import { AppElementSchema } from './element.js';

/** Les seules manières de changer un modèle d'application (miroir de `ModelOp`). */
export const AppModelOpSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), element: AppElementSchema }),
  z.strictObject({
    op: z.literal('update'),
    id: ElementIdSchema,
    set: z.record(z.string(), z.unknown()),
    unset: z.array(z.string()).optional(),
  }),
  z.strictObject({ op: z.literal('remove'), id: ElementIdSchema }),
  z.strictObject({
    op: z.literal('set_status'),
    id: ElementIdSchema,
    status: ElementStatusSchema,
    correction: z.unknown().optional(),
  }),
  z.strictObject({
    op: z.literal('reject_hypothesis'),
    id: ElementIdSchema,
    reason: z.string().optional(),
  }),
  /** Le TO-BE auquel le modèle se rapporte a changé : nouvelle version de référence. */
  z.strictObject({ op: z.literal('set_to_be_version'), version: z.number().int().nonnegative() }),
]);
export type AppModelOp = z.infer<typeof AppModelOpSchema>;

export const APP_CHANGE_CAUSES = [
  'proposal',
  'hypothesis_decision',
  'dialogue_edit',
  'manual_edit',
  'to_be_sync',
  'validation',
  'rollback',
] as const;
export const AppChangeCauseSchema = z.enum(APP_CHANGE_CAUSES);
export type AppChangeCause = z.infer<typeof AppChangeCauseSchema>;

export const AppChangeSetSchema = z
  .strictObject({
    baseVersion: z.number().int().nonnegative(),
    ops: z.array(AppModelOpSchema),
    cause: AppChangeCauseSchema,
    summary: z.string().min(1),
  })
  .meta({ id: 'AppChangeSet' });
export type AppChangeSet = z.infer<typeof AppChangeSetSchema>;
