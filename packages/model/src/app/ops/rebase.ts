import type { AppChangeSet } from '../schema/change-set.js';
import type { AppModelDiff } from './diff.js';

export type AppRebaseResult = { ok: true; cs: AppChangeSet } | { ok: false; conflicts: string[] };

/** Marque de conflit sur la version du TO-BE de référence (pas un identifiant d'élément). */
export const TO_BE_VERSION_CONFLICT = 'to_be_version';

/**
 * Ramène un ChangeSet parti d'une version ancienne sur la tête : accepté si aucun élément qu'il
 * modifie, retire ou décide n'a été touché par les versions intercalées (les opérations visent
 * des identifiants, elles s'appliquent donc telles quelles) ; sinon la liste des éléments en
 * conflit. Un ajout n'entre jamais en conflit ; une référence devenue pendante est refusée plus
 * tard par `applyAppChangeSet`. Fonction pure.
 */
export function rebaseAppChangeSet(
  cs: AppChangeSet,
  intervening: readonly AppModelDiff[],
  headVersion: number,
): AppRebaseResult {
  const changed = new Set<string>();
  let toBeChanged = false;
  for (const d of intervening) {
    for (const e of d.added) changed.add(e.id);
    for (const e of d.removed) changed.add(e.id);
    for (const e of d.modified) changed.add(e.id);
    if (d.toBeVersion !== null) toBeChanged = true;
  }
  const conflicts = new Set<string>();
  for (const op of cs.ops) {
    if (op.op === 'add') continue;
    if (op.op === 'set_to_be_version') {
      if (toBeChanged) conflicts.add(TO_BE_VERSION_CONFLICT);
      continue;
    }
    if (changed.has(op.id)) conflicts.add(op.id);
  }
  if (conflicts.size > 0) return { ok: false, conflicts: [...conflicts].sort() };
  return { ok: true, cs: { ...cs, baseVersion: headVersion } };
}
