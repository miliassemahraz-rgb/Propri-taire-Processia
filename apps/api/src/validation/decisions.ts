import { optimisationDecisions, validationSubmissions, type MissionTx } from '@processia/db';
import type { OptimisationDecision } from '@processia/model';
import { and, asc, eq } from 'drizzle-orm';

/** Décision relue en base, avec la manche et l'état de la soumission où elle a été prise. */
export interface StoredDecision extends OptimisationDecision {
  round: number;
  /** La validation du TO-BE est close (une soumission `to_be` est `closed`) : décision définitive. */
  locked: boolean;
}

/**
 * Toutes les décisions de la mission sur les optimisations (toutes manches), de la plus ancienne à
 * la plus récente. Les décisions en vigueur sont celles que `activeDecisions` retient : la
 * validation du TO-BE se poursuit d'une manche à l'autre, une nouvelle manche ne repart pas de zéro.
 */
export async function loadDecisions(tx: MissionTx): Promise<StoredDecision[]> {
  const rows = await tx
    .select({
      decision: optimisationDecisions,
      round: validationSubmissions.round,
    })
    .from(optimisationDecisions)
    .innerJoin(
      validationSubmissions,
      eq(validationSubmissions.id, optimisationDecisions.submissionId),
    )
    .orderBy(asc(optimisationDecisions.at), asc(optimisationDecisions.id));
  const [closed] = await tx
    .select({ id: validationSubmissions.id })
    .from(validationSubmissions)
    .where(and(eq(validationSubmissions.kind, 'to_be'), eq(validationSubmissions.status, 'closed')))
    .limit(1);
  return rows.map(({ decision: d, round }) => ({
    id: d.id,
    submissionId: d.submissionId,
    optimisationId: d.optimisationId,
    value: d.value as 'accepted' | 'rejected',
    cause: d.cause as 'direct' | 'cascade',
    ...(d.cascadeFrom === null ? {} : { cascadeFrom: d.cascadeFrom }),
    ...(d.comment === null ? {} : { comment: d.comment }),
    by: d.by,
    at: d.at.toISOString(),
    ...(d.supersededAt === null ? {} : { supersededAt: d.supersededAt.toISOString() }),
    round,
    locked: closed !== undefined,
  }));
}
