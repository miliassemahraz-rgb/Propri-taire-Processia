import { smallModel } from '@processia/model';
import type pg from 'pg';

/**
 * Pose le petit modèle d'application cohérent (WP-28) comme version 1 d'une mission et place la
 * mission en phase `generation` : point de départ des tests de la génération (WP-33), sans passer
 * par la conception (WP-29).
 */
export async function seedAppModelForGeneration(admin: pg.Pool, missionId: string): Promise<void> {
  const { model } = smallModel();
  const snapshot = { ...structuredClone(model), missionId, version: 1 };
  await admin.query(`delete from app_models where mission_id = $1`, [missionId]);
  await admin.query(`insert into app_models (mission_id, head_version) values ($1, 1)`, [
    missionId,
  ]);
  await admin.query(
    `insert into app_model_versions (mission_id, version, parent_version, snapshot, cause, summary)
     values ($1, 1, 0, $2, 'manual_edit', 'Modèle de démonstration')`,
    [missionId, JSON.stringify(snapshot)],
  );
  await admin.query(`update missions set phase = 'generation' where id = $1`, [missionId]);
}
