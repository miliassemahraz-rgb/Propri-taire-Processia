import { z } from 'zod';
import {
  CodeSchema,
  ElementIdSchema,
  LabelSchema,
  PersistentElementIdSchema,
} from '../../schema/ids.js';
import { ProvenanceSchema, StatusInfoSchema } from '../../schema/provenance.js';


/**
 * Identifiant technique stable d'un sous-élément (champ, état, transition, entrée de règle...) :
 * il sert de clé de correspondance entre deux versions du modèle (`diffAppModel`) et de nom dans
 * le code généré. Minuscules, chiffres et soulignés.
 */
export const KeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/, 'Clé technique attendue : minuscules, chiffres et soulignés');

/** Référence vers un autre élément du modèle de l'application (l'id peut être temporaire). */
export const AppRefSchema = ElementIdSchema;

/** Référence vers un élément du modèle métier (le TO-BE) : toujours un identifiant persistant. */
export const FromIdsSchema = z.array(PersistentElementIdSchema);

/**
 * Champs communs à tous les éléments du modèle de l'application, sans `kind` (spécification
 * increment-2, section 2) : mêmes provenance et statut que le modèle métier, et `fromIds`, les
 * éléments du TO-BE dont l'élément découle.
 */
export const appBaseShape = {
  id: ElementIdSchema,
  code: CodeSchema,
  label: LabelSchema,
  description: z.string().optional(),
  fromIds: FromIdsSchema,
  provenance: ProvenanceSchema,
  fieldProvenance: z.record(z.string(), ProvenanceSchema).optional(),
  status: StatusInfoSchema,
  tags: z.array(z.string()).optional(),
  meta: z.strictObject({
    createdInVersion: z.number().int().nonnegative(),
    updatedInVersion: z.number().int().nonnegative(),
  }),
} as const;
