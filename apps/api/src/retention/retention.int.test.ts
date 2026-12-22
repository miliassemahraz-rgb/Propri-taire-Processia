import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import type { PurgeReport, RetentionItem } from '@processia/contracts';
import {
  MISSION_SCOPED_TABLES,
  resetTestDatabase,
  resolveDbUrls,
  SEED_IDS,
  seedDevelopment,
} from '@processia/db';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { purgeCaptures } from '../app-docs/captures.js';
import { AppModule } from '../app.module.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { ENV } from '../env.js';
import { StorageService } from '../storage/storage.service.js';
import { TestClient } from '../testing/http-client.js';
import { PURGE_ORDER } from './retention.service.js';

// Intégration WP-25 (critère 2) : exige `pnpm services:up` (PostgreSQL, MinIO). La purge d'une
// mission ne laisse aucune ligne cloisonnée ni aucun objet S3 sous son préfixe, ne touche pas une
// autre mission, et ne laisse qu'une trace minimale dans `audit_log`.

// Le vrai comportement, sauf panne demandée par un test.
vi.mock('../app-docs/captures.js', async (original) => {
  const real = await original<typeof import('../app-docs/captures.js')>();
  return { ...real, purgeCaptures: vi.fn(real.purgeCaptures) };
});

const urls = resolveDbUrls(process.env, { test: true });
// Identifiants propres au test : MinIO est partagé entre sessions, jamais le préfixe de la mission du seed.
const MISSION = randomUUID();
const OTHER = randomUUID();

let app: INestApplication;
let capturesDir = '';
let baseUrl: string;
let pool: pg.Pool;
let storage: StorageService;
let adminClient: TestClient;
let manager: TestClient;
let consultant: TestClient;
const client = () => new TestClient(() => baseUrl);

beforeAll(async () => {
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  pool = new pg.Pool({ connectionString: urls.admin, max: 2 });
  await pool.query(
    `insert into missions (id, client_id, name, phase) values ($1, $2, 'Mission à purger', 'analysis')`,
    [MISSION, SEED_IDS.client],
  );
  await pool.query(
    `insert into mission_members (mission_id, user_id, mission_role) values ($1, $2, 'consultant')`,
    [MISSION, SEED_IDS.consultantA],
  );
  capturesDir = await mkdtemp(join(tmpdir(), 'wp40-purge-'));
  const env = loadEnv({
    ...process.env,
    APP_DOCS_CAPTURES_DIR: capturesDir,
    DATABASE_APP_URL: urls.app,
    DATABASE_OWNER_URL: urls.owner,
    AI_PROVIDER_OVERRIDE: 'fake',
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(RATE_LIMIT_OPTIONS)
    .useValue({ limit: 10_000, windowMs: 60_000 })
    .compile();
  app = moduleRef.createNestApplication();
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
  storage = app.get(StorageService);
  adminClient = await client().signIn('admin@processia.local');
  manager = await client().signIn('responsable@processia.local');
  consultant = await client().signIn('consultante1@processia.local');
}, 60_000);

afterAll(async () => {
  await storage.deleteMissionObjects(OTHER);
  await app.close();
  await rm(capturesDir, { recursive: true, force: true });
  await pool.end();
});

/** Une ligne dans chaque table cloisonnée, pour la mission, plus ce qui la référence ailleurs. */
async function populate(missionId: string, suffix: string): Promise<void> {
  const q = (text: string, values: unknown[] = []) => pool.query(text, values);
  const sourceKey = `missions/${missionId}/sources/s-${suffix}/note.txt`;
  const artifactKey = `missions/${missionId}/exports/a-${suffix}/rapport.docx`;
  await storage.putSource(sourceKey, Buffer.from('contenu confidentiel'), 'text/plain');
  await storage.putArtifact(artifactKey, Buffer.from('rapport'), 'text/plain');
  // Objet orphelin : aucune ligne ne le référence, il doit partir aussi.
  await storage.putArtifact(
    `missions/${missionId}/exports/orphan-${suffix}/x.bin`,
    Buffer.from('x'),
    'text/plain',
  );
  // Espace de travail de génération et rapports du runner (WP-33, PO-363) : purgés avec la mission.
  await storage.putArtifact(`workspaces/${missionId}/repo.bundle`, Buffer.from('b'), 'text/plain');
  await storage.putArtifact(
    `runner/${missionId}/t-${suffix}/report.json`,
    Buffer.from('{}'),
    'text/plain',
  );
  const id = (n: number) => `00000000-0000-7000-8000-${suffix}${String(n).padStart(10, '0')}`;

  await q(
    `insert into sources (id, mission_id, kind, title, storage_key, text_status) values ($1, $2, 'document', 'Note', $3, 'ready')`,
    [id(1), missionId, sourceKey],
  );
  await q(
    `insert into source_chunks (mission_id, source_id, ordinal, text) values ($1, $2, 0, 'extrait')`,
    [missionId, id(1)],
  );
  await q(
    `insert into questions (mission_id, concept, text, answer_source_id) values ($1, 'process', 'Question ?', $2)`,
    [missionId, id(1)],
  );
  await q(
    `insert into ai_calls (id, mission_id, client_id, pipeline, pipeline_version, provider, model, input_hash, status)
     values ($1, $2, $3, 'extraction.chunk', '1', 'fake', 'fake', 'h', 'ok')`,
    [id(2), missionId, SEED_IDS.client],
  );
  await q(
    `insert into model_versions (mission_id, version, snapshot, cause, ai_call_id) values ($1, 9001, '{}', 'test', $2)`,
    [missionId, id(2)],
  );
  await q(`insert into app_models (mission_id, head_version) values ($1, 1)`, [missionId]);
  await q(
    `insert into app_model_versions (mission_id, version, snapshot, cause, ai_call_id) values ($1, 1, '{}', 'proposal', $2)`,
    [missionId, id(2)],
  );
  await q(
    `insert into app_generations (id, mission_id, model_version, cap_eur, branch) values ($1, $2, 1, 20, 'gen/v1')`,
    [id(5), missionId],
  );
  await q(
    `insert into app_generation_tasks (mission_id, generation_id, seq, key, kind, title, ai_call_id) values ($1, $2, 1, 'T01', 'write', 'Tâche', $3)`,
    [missionId, id(5), id(2)],
  );
  await q(
    `insert into app_generation_checks (mission_id, generation_id, round, status, revision, report) values ($1, $2, 1, 'passed', 'abc', '{}')`,
    [missionId, id(5)],
  );
  await q(
    `insert into app_generation_reviews (mission_id, generation_id, revision, verdict, summary, ai_call_id) values ($1, $2, 'abc', 'ok', 'Relecture', $3)`,
    [missionId, id(5), id(2)],
  );
  await q(
    `insert into app_generation_approvals (mission_id, generation_id, revision, decision) values ($1, $2, 'abc', 'approved')`,
    [missionId, id(5)],
  );
  await q(
    `insert into app_recettes (id, mission_id, generation_id, version, revision, model_version, env_status, testdata_call_id) values ($1, $2, $3, 1, 'abc', 1, 'simulated', $4)`,
    [id(7), missionId, id(5), id(2)],
  );
  await q(
    `insert into app_packages (id, mission_id, generation_id, version, model_version, revision, status) values ($3, $1, $2, '1.1.0', 1, 'abc', 'failed')`,
    [missionId, id(5), id(9)],
  );
  await q(
    `insert into app_version_plans (mission_id, from_package_id, to_model_version, map) values ($1, $2, 2, '{}')`,
    [missionId, id(9)],
  );
  await q(
    `insert into app_recette_scenarios (id, mission_id, recette_id, seq, scenario_id, kind, definition) values ($1, $2, $3, 1, 'cycle:a', 'path', '{}')`,
    [id(8), missionId, id(7)],
  );
  await q(
    `insert into app_recette_corrections (mission_id, recette_id, scenario_row_id, message) values ($1, $2, $3, 'Écart')`,
    [missionId, id(7), id(8)],
  );
  await q(
    `insert into model_version_elements (mission_id, version, element_id, change) values ($1, 9001, 'E1', 'added')`,
    [missionId],
  );
  await q(
    `insert into change_proposals (id, mission_id, base_version, instruction, change_set, ai_call_id) values ($1, $2, 9001, 'faire', '{}', $3)`,
    [id(3), missionId, id(2)],
  );
  await q(
    `insert into dialogue_messages (mission_id, thread, role, content, proposal_id) values ($1, 'mapping', 'user', 'Texte libre', $2)`,
    [missionId, id(3)],
  );
  await q(
    `insert into app_proposals (id, mission_id, base_version, instruction, change_set, ai_call_id) values ($1, $2, 1, 'faire', '{}', $3)`,
    [id(4), missionId, id(2)],
  );
  await q(
    `insert into app_mockups (mission_id, model_version, screen_id, screen_code, digest, content, html, ai_call_id) values ($1, 1, 'screen-1', 'SCR-01', 'd', '{}', '<p>x</p>', $2)`,
    [missionId, id(2)],
  );
  await q(
    `insert into app_dialogue_messages (mission_id, role, content, proposal_id) values ($1, 'user', 'Texte libre', $2)`,
    [missionId, id(4)],
  );
  await q(
    `insert into analysis_runs (mission_id, kind, status) values ($1, 'extraction', 'succeeded')`,
    [missionId],
  );
  await q(
    `insert into validation_submissions (id, mission_id, kind, model_version, submitted_by) values ($1, $2, 'to_be', 9001, $3)`,
    [id(4), missionId, SEED_IDS.consultantA],
  );
  await q(
    `insert into optimisation_decisions (mission_id, submission_id, optimisation_id, value, by) values ($1, $2, 'OPT-01', 'accepted', $3)`,
    [missionId, id(4), SEED_IDS.validator],
  );
  await q(
    `insert into post_validation_notices (mission_id, submission_id, element_id, version, summary) values ($1, $2, 'E1', 9001, 'Résumé')`,
    [missionId, id(4)],
  );
  await q(
    `insert into comments (mission_id, target_kind, target_id, author_id, body, submission_id) values ($1, 'element', 'E1', $2, 'Commentaire', $3)`,
    [missionId, SEED_IDS.consultantA, id(4)],
  );
  await q(
    `insert into artifacts (mission_id, kind, purpose, storage_key, sha256) values ($1, 'docx', 'report', $2, 'abc')`,
    [missionId, artifactKey],
  );
  await q(`insert into yjs_documents (name, mission_id, state) values ($1, $2, $3)`, [
    `mission:${missionId}:workspace`,
    missionId,
    Buffer.from([1, 2, 3]),
  ]);
  await q(
    `insert into notifications (user_id, mission_id, kind) values ($1, $2, 'submission.created')`,
    [SEED_IDS.consultantA, missionId],
  );
  await q(
    `insert into invitations (token_hash, email, global_role, mission_id, mission_role, expires_at)
     values ($1, $2, 'consultant', $3, 'consultant', now() + interval '1 day')`,
    [`hash-${suffix}`, `invite-${suffix}@exemple.fr`, missionId],
  );
}

describe('conservation et purge (WP-25)', () => {
  it('l’ordre de purge couvre exactement les tables cloisonnées', () => {
    expect([...PURGE_ORDER].sort()).toEqual([...MISSION_SCOPED_TABLES].sort());
  });

  it('liste les échéances, que seul l’administrateur voit', async () => {
    await pool.query(
      `update missions set retention_until = now() - interval '1 day' where id = $1`,
      [MISSION],
    );
    const list = await adminClient.call('GET', '/admin/retention');
    expect(list.status).toBe(200);
    const row = (list.body as RetentionItem[]).find((item) => item.id === MISSION);
    expect(row?.expired).toBe(true);
    expect((await manager.call('GET', '/admin/retention')).status).toBe(403);
    expect((await consultant.call('GET', '/admin/retention')).status).toBe(403);
    expect(
      (await manager.call('POST', `/missions/${MISSION}/purge`, { confirmName: 'x' })).status,
    ).toBe(403);
    expect(
      (await consultant.call('POST', `/missions/${MISSION}/purge`, { confirmName: 'x' })).status,
    ).toBe(403);
  });

  it('modifie l’échéance et la journalise', async () => {
    const res = await adminClient.call('PUT', `/missions/${MISSION}/retention`, {
      retentionUntil: '2030-01-31T00:00:00.000Z',
    });
    expect(res.status).toBe(200);
    expect((res.body as RetentionItem).expired).toBe(false);
    expect((res.body as RetentionItem).retentionUntil).toBe('2030-01-31T00:00:00.000Z');
    expect(
      (await consultant.call('PUT', `/missions/${MISSION}/retention`, { retentionUntil: null }))
        .status,
    ).toBe(403);
    const audit = await pool.query(
      `select count(*)::int as n from audit_log where action = 'mission.retention_changed'`,
    );
    expect(audit.rows[0].n).toBe(1);
  });

  it('purge la mission et rien d’autre', async () => {
    await pool.query(
      `insert into missions (id, client_id, name, phase) values ($1, $2, 'Autre mission', 'analysis')`,
      [OTHER, SEED_IDS.client],
    );
    await populate(MISSION, '0a');
    await populate(OTHER, '0b');
    expect(await storage.countMissionObjects(MISSION)).toBe(5);
    // Captures d'écran déposées pour la documentation (WP-40) : hors base et hors S3.
    for (const mission of [MISSION, OTHER]) {
      await mkdir(join(capturesDir, mission, 'abcdef012345', 'chef'), { recursive: true });
      await writeFile(join(capturesDir, mission, 'abcdef012345', 'chef', 'SCR-01.png'), 'image');
    }

    // Mauvaise confirmation : rien n'est supprimé.
    const wrong = await adminClient.call('POST', `/missions/${MISSION}/purge`, {
      confirmName: 'Autre nom',
    });
    expect(wrong.status).toBe(400);
    expect(await storage.countMissionObjects(MISSION)).toBe(5);

    // Exécution en cours : purge refusée.
    await pool.query(
      `insert into analysis_runs (mission_id, kind, status) values ($1, 'extraction', 'running')`,
      [MISSION],
    );
    const [{ name }] = (await pool.query(`select name from missions where id = $1`, [MISSION]))
      .rows as [{ name: string }];
    const busy = await adminClient.call('POST', `/missions/${MISSION}/purge`, {
      confirmName: name,
    });
    expect(busy.status).toBe(409);
    expect(busy.body.details.reason).toBe('RUNS_IN_PROGRESS');
    await pool.query(`update analysis_runs set status = 'failed' where mission_id = $1`, [MISSION]);

    const res = await adminClient.call('POST', `/missions/${MISSION}/purge`, { confirmName: name });
    expect(res.status).toBe(200);
    const report = res.body as PurgeReport;
    expect(report.objects).toBe(5);
    for (const table of MISSION_SCOPED_TABLES) expect(report.rows[table], table).toBeGreaterThan(0);

    // Critère 2 : aucune ligne cloisonnée, aucun objet S3 sous le préfixe.
    for (const table of MISSION_SCOPED_TABLES) {
      const left = await pool.query(
        `select count(*)::int as n from ${table} where mission_id = $1`,
        [MISSION],
      );
      expect(left.rows[0].n, table).toBe(0);
    }
    for (const table of ['notifications', 'invitations', 'mission_members']) {
      const left = await pool.query(
        `select count(*)::int as n from ${table} where mission_id = $1`,
        [MISSION],
      );
      expect(left.rows[0].n, table).toBe(0);
    }
    expect((await pool.query(`select 1 from missions where id = $1`, [MISSION])).rowCount).toBe(0);
    expect(await storage.countMissionObjects(MISSION)).toBe(0);

    // L'autre mission est intacte, lignes et objets.
    for (const table of MISSION_SCOPED_TABLES) {
      const left = await pool.query(
        `select count(*)::int as n from ${table} where mission_id = $1`,
        [OTHER],
      );
      expect(left.rows[0].n, table).toBeGreaterThan(0);
    }
    expect(await storage.countMissionObjects(OTHER)).toBe(5);
    expect(await readdir(capturesDir)).toEqual([OTHER]);

    // Trace minimale : identifiants et compteurs, ni le nom ni un contenu.
    const trace = await pool.query(
      `select action, actor_id, payload::text as payload from audit_log where mission_id = $1 and action = 'mission.purged'`,
      [MISSION],
    );
    expect(trace.rowCount).toBe(1);
    expect(trace.rows[0].actor_id).toBe(SEED_IDS.admin);
    expect(trace.rows[0].payload).not.toContain(name);
    expect(trace.rows[0].payload).not.toContain('confidentiel');

    // Purge répétée : la mission n'existe plus.
    expect(
      (await adminClient.call('POST', `/missions/${MISSION}/purge`, { confirmName: name })).status,
    ).toBe(404);
  });

  it('des captures impossibles à supprimer n’empêchent pas la purge, et la trace le dit', async () => {
    const mission = randomUUID();
    await pool.query(
      `insert into missions (id, client_id, name, phase) values ($1, $2, 'Mission verrouillée', 'analysis')`,
      [mission, SEED_IDS.client],
    );
    vi.mocked(purgeCaptures).mockRejectedValueOnce(
      Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' }),
    );
    const res = await adminClient.call('POST', `/missions/${mission}/purge`, {
      confirmName: 'Mission verrouillée',
    });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect((await pool.query(`select 1 from missions where id = $1`, [mission])).rowCount).toBe(0);
    const trace = await pool.query(
      `select payload from audit_log where mission_id = $1 and action = 'mission.purged'`,
      [mission],
    );
    expect(trace.rows[0].payload).toMatchObject({ capturesPurged: false, captures: null });
  });

  it('une purge dont la base a échoué se rejoue sans objet restant', async () => {
    // Les objets d'une mission déjà vidée sont supprimés sans erreur (idempotence).
    expect(await storage.deleteMissionObjects(MISSION)).toBe(0);
  });
});
