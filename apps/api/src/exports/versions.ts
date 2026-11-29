import { modelVersions, validationSubmissions, type MissionTx } from '@processia/db';
import { and, desc, eq, inArray } from 'drizzle-orm';

/** Versions du modèle que le rapport de mission et l'export BPMN projettent (WP-24). */
export interface ReportVersions {
  /** Version figée de l'AS-IS validé par le client ; `null` tant qu'il ne l'est pas. */
  asIs: number | null;
  /** Version recomposée à la clôture de la validation du TO-BE ; `null` tant qu'elle n'est pas close. */
  toBe: number | null;
}

/**
 * L'AS-IS est la version de la soumission `as_is` validée (la plus récente manche validée) ; le TO-BE
 * est la dernière version de cause `to_be_composition` (WP-23). Lecture seule, sous RLS.
 */
export async function reportVersions(tx: MissionTx, missionId: string): Promise<ReportVersions> {
  const [asIs] = await tx
    .select({ version: validationSubmissions.modelVersion })
    .from(validationSubmissions)
    .where(
      and(
        eq(validationSubmissions.missionId, missionId),
        eq(validationSubmissions.kind, 'as_is'),
        inArray(validationSubmissions.status, ['validated', 'closed']),
      ),
    )
    .orderBy(desc(validationSubmissions.round))
    .limit(1);
  const [composition] = await tx
    .select({ version: modelVersions.version })
    .from(modelVersions)
    .where(
      and(eq(modelVersions.missionId, missionId), eq(modelVersions.cause, 'to_be_composition')),
    )
    .orderBy(desc(modelVersions.version))
    .limit(1);
  return { asIs: asIs?.version ?? null, toBe: composition?.version ?? null };
}
