import { randomUUID } from 'node:crypto';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadEnv } from '@processia/config/env';
import {
  resetTestDatabase,
  resolveDbUrls,
  SEED_IDS,
  seedDevelopment,
  withMission,
  withoutMission,
  type Database,
} from '@processia/db';
import {
  AppModelSchema,
  buildAppBranding,
  buildAppEntity,
  buildAppRole,
  buildAppScreen,
  type AppChangeSet,
  type AppModel,
} from '@processia/model';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../app.module.js';
import { AuthError } from '../auth/errors.js';
import { RATE_LIMIT_OPTIONS } from '../auth/guards.js';
import { DB } from '../db/db.module.js';
import { ENV } from '../env.js';
import { Can, RequiresPhase } from '../policy/index.js';
import { TestClient } from '../testing/http-client.js';
import { AppModelService } from './app-model.service.js';

// Intégration WP-28 : exige `pnpm services:up`. Persistance versionnée du modèle de l'application,
// cloisonnement par mission (RLS) et verrou de phase `application`. Rôle `processia_app`.

const urls = resolveDbUrls(process.env, { test: true });
const MISSION = SEED_IDS.mission;
const OTHER = randomUUID();
const AUTHOR = { userId: SEED_IDS.consultantA, actor: 'consultant' as const };

/** Route d'essai : le verrou de phase s'évalue après le droit, comme sur les routes de WP-29. */
@Controller('missions/:missionId/wp28-probe')
class ProbeController {
  @Can('mission.read_workspace')
  @RequiresPhase('application')
  @Get()
  read(): { ok: true } {
    return { ok: true };
  }
}

let app: INestApplication;
let baseUrl: string;
let admin: pg.Pool;
let db: Database;
let service: AppModelService;
const client = () => new TestClient(() => baseUrl);

beforeAll(async () => {
  await resetTestDatabase(urls);
  await seedDevelopment(urls.admin);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  const env = loadEnv({ ...process.env, DATABASE_APP_URL: urls.app });
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
    controllers: [ProbeController],
  })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(RATE_LIMIT_OPTIONS)
    .useValue({ limit: 10_000, windowMs: 60_000 })
    .compile();
  app = moduleRef.createNestApplication();
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
  db = app.get<Database>(DB);
  service = app.get(AppModelService);
  const mission = await admin.query(`select client_id from missions where id = $1`, [MISSION]);
  await admin.query(`insert into missions (id, client_id, name) values ($1, $2, 'Autre mission')`, [
    OTHER,
    mission.rows[0].client_id,
  ]);
}, 60_000);

afterAll(async () => {
  await app.close();
  await admin.end();
});

const cs = (baseVersion: number, ops: AppChangeSet['ops'], summary = 'Test'): AppChangeSet => ({
  baseVersion,
  ops,
  cause: 'manual_edit',
  summary,
});

const first = (): AppChangeSet['ops'] => [
  {
    op: 'add',
    element: buildAppRole({ id: 'tmp:1', key: 'chef', label: 'Chef de mission', code: '~1' }),
  },
  {
    op: 'add',
    element: buildAppEntity({ id: 'tmp:2', key: 'dossier', label: 'Dossier', code: '~2' }),
  },
  { op: 'add', element: buildAppBranding({ id: 'tmp:3', code: '~3' }) },
  {
    op: 'add',
    element: buildAppScreen({
      id: 'tmp:4',
      key: 'dossiers',
      code: '~4',
      entityId: 'tmp:2',
      roleIds: ['tmp:1'],
    }),
  },
  { op: 'set_to_be_version', version: 3 },
];

const head = (missionId: string = MISSION): Promise<{ version: number; model: AppModel }> =>
  withMission(db, missionId, (tx) => service.getModel(tx, missionId));

const ids: Record<string, string> = {};

describe('WP-28 : persistance versionnée du modèle de l’application', () => {
  it('une mission sans modèle est à la version 0, modèle vide', async () => {
    const res = await head();
    expect(res.version).toBe(0);
    expect(res.model.elements).toEqual({});
  });

  it('crée la version 1 : instantané relisible, tête, version du TO-BE et différence', async () => {
    const res = await service.commit(MISSION, cs(0, first(), 'Première proposition'), AUTHOR);
    expect(res.version).toBe(1);
    expect(res.diff.added.map((e) => e.kind)).toEqual([
      'app_branding',
      'app_role',
      'app_entity',
      'app_screen',
    ]);
    expect(res.diff.toBeVersion).toEqual({ from: 0, to: 3 });
    expect(res.rebasedFrom).toBeNull();

    const rows = await admin.query(
      `select m.head_version, m.to_be_version, v.version, v.parent_version, v.cause, v.summary,
              v.author_id, jsonb_typeof(v.snapshot) as snapshot_type
         from app_models m join app_model_versions v using (mission_id) where m.mission_id = $1`,
      [MISSION],
    );
    expect(rows.rows).toEqual([
      {
        head_version: 1,
        to_be_version: 3,
        version: 1,
        parent_version: null,
        cause: 'manual_edit',
        summary: 'Première proposition',
        author_id: SEED_IDS.consultantA,
        snapshot_type: 'object',
      },
    ]);
    const { version, model } = await head();
    expect(version).toBe(1);
    expect(AppModelSchema.safeParse(model).success).toBe(true);
    expect(model.toBeVersion).toBe(3);
    // Identifiants temporaires résolus, codes attribués.
    const byKind = Object.fromEntries(Object.values(model.elements).map((e) => [e.kind, e]));
    expect(byKind.app_entity?.code).toBe('ENT-01');
    expect(byKind.app_screen?.kind === 'app_screen' && byKind.app_screen.entityId).toBe(
      byKind.app_entity?.id,
    );
    ids.role = byKind.app_role?.id as string;
    ids.entity = byKind.app_entity?.id as string;
    ids.screen = byKind.app_screen?.id as string;
  });

  it('crée la version 2 et liste l’historique, de la plus récente à la plus ancienne', async () => {
    const res = await service.commit(
      MISSION,
      cs(
        1,
        [{ op: 'update', id: ids.entity as string, set: { label: 'Dossier client' } }],
        'Renommage',
      ),
      AUTHOR,
    );
    expect(res.version).toBe(2);
    expect(res.diff.modified.map((m) => [m.id, m.fields])).toEqual([[ids.entity, ['label']]]);
    const versions = await withMission(db, MISSION, (tx) => service.listVersions(tx, MISSION));
    expect(versions.map((v) => [v.version, v.parentVersion, v.summary])).toEqual([
      [2, 1, 'Renommage'],
      [1, null, 'Première proposition'],
    ]);
    const diff = await withMission(db, MISSION, (tx) => service.diff(tx, MISSION, 1, 2));
    expect(diff.modified).toHaveLength(1);
    const again = await withMission(db, MISSION, (tx) => service.diff(tx, MISSION, 1, 2));
    expect(JSON.stringify(again)).toBe(JSON.stringify(diff));
    await expect(
      withMission(db, MISSION, (tx) => service.diff(tx, MISSION, 1, 9)),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('ramène sur la tête un ChangeSet en retard sur d’autres éléments, refuse un conflit', async () => {
    // Départ en version 1 : la version 2 a touché l'objet, pas le rôle.
    const ok = await service.commit(
      MISSION,
      cs(1, [{ op: 'update', id: ids.role as string, set: { label: 'Chef' } }]),
      AUTHOR,
    );
    expect(ok).toMatchObject({ version: 3, rebasedFrom: 1 });

    const stale = await service
      .commit(
        MISSION,
        cs(1, [{ op: 'update', id: ids.entity as string, set: { label: 'X' } }]),
        AUTHOR,
      )
      .catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(AuthError);
    expect((stale as AuthError).code).toBe('STALE');
    expect(JSON.stringify((stale as AuthError).getResponse())).toContain(ids.entity as string);
    expect((await head()).version).toBe(3);
  });

  it('refuse un ChangeSet invalide sans rien écrire', async () => {
    const bad = await service
      .commit(
        MISSION,
        cs(3, [{ op: 'update', id: ids.entity as string, set: { kind: 'app_role' } }]),
        AUTHOR,
      )
      .catch((e: unknown) => e);
    expect((bad as AuthError).code).toBe('CHANGESET_INVALID');
    expect((await head()).version).toBe(3);
    const rows = await admin.query(
      `select count(*)::int as n from app_model_versions where mission_id = $1`,
      [MISSION],
    );
    expect(rows.rows[0].n).toBe(3);
  });

  it('deux écritures simultanées sont sérialisées par le verrou : l’une rebase ou échoue', async () => {
    const edit = (label: string) =>
      service.commit(
        MISSION,
        cs(3, [{ op: 'update', id: ids.screen as string, set: { label } }]),
        AUTHOR,
      );
    const results = await Promise.allSettled([edit('A'), edit('B')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as AuthError).code).toBe('STALE');
    expect((await head()).version).toBe(4);
  });

  it('un retour arrière crée une nouvelle version avec le contenu de la cible', async () => {
    const res = await withMission(db, MISSION, (tx) => service.rollback(tx, MISSION, 1, AUTHOR));
    expect(res.version).toBe(5);
    const { model } = await head();
    const entity = model.elements[ids.entity as string];
    expect(entity?.label).toBe('Dossier');
    const versions = await withMission(db, MISSION, (tx) => service.listVersions(tx, MISSION));
    expect(versions[0]).toMatchObject({ version: 5, cause: 'rollback', parentVersion: 4 });
    expect(versions).toHaveLength(5);
    const refused = await withMission(db, MISSION, (tx) =>
      service.rollback(tx, MISSION, 5, AUTHOR),
    ).catch((e: unknown) => e);
    expect((refused as AuthError).code).toBe('VALIDATION_ERROR');
  });
});

describe('WP-28 : cloisonnement des modèles d’application par mission', () => {
  it('chaque mission a son modèle et ne voit jamais celui d’une autre', async () => {
    const other = await service.commit(
      OTHER,
      cs(
        0,
        [{ op: 'add', element: buildAppRole({ id: 'tmp:1', key: 'autre', code: '~1' }) }],
        'Autre',
      ),
      AUTHOR,
    );
    expect(other.version).toBe(1);
    expect((await head(OTHER)).model.elements).not.toEqual({});
    expect((await head(MISSION)).version).toBe(5);

    await withMission(db, MISSION, async (tx) => {
      const models = await tx.execute<{ mission_id: string }>(
        sql.raw(`select mission_id from app_models`),
      );
      expect(models.rows.map((r) => r.mission_id)).toEqual([MISSION]);
      const versions = await tx.execute<{ mission_id: string }>(
        sql.raw(`select distinct mission_id from app_model_versions`),
      );
      expect(versions.rows.map((r) => r.mission_id)).toEqual([MISSION]);
      // Lire la version d'une autre mission par son numéro ne renvoie rien d'elle.
      expect(await service.headVersion(tx, OTHER)).toBe(0);
    });
  });

  it('sans contexte de mission, aucune ligne ; écrire pour une autre mission est refusé', async () => {
    const rows = await withoutMission(db, async (tx) => {
      const a = await tx.execute(sql.raw(`select 1 from app_models`));
      const b = await tx.execute(sql.raw(`select 1 from app_model_versions`));
      return [a.rows.length, b.rows.length];
    });
    expect(rows).toEqual([0, 0]);
    await expect(
      withMission(db, MISSION, (tx) =>
        tx.execute(
          sql.raw(
            `insert into app_model_versions (mission_id, version, snapshot, cause) values ('${OTHER}', 99, '{}', 'rollback')`,
          ),
        ),
      ),
    ).rejects.toThrow();
    await expect(
      withMission(db, MISSION, (tx) =>
        tx.execute(
          sql.raw(`update app_models set head_version = 42 where mission_id = '${OTHER}'`),
        ),
      ),
    ).resolves.toMatchObject({ rowCount: 0 });
    const check = await admin.query(`select head_version from app_models where mission_id = $1`, [
      OTHER,
    ]);
    expect(check.rows[0].head_version).toBe(1);
  });

  it('la cause d’une version est contrainte par la base', async () => {
    await expect(
      admin.query(
        `insert into app_model_versions (mission_id, version, snapshot, cause) values ($1, 98, '{}', 'inconnue')`,
        [MISSION],
      ),
    ).rejects.toThrow(/app_model_versions_cause_chk/);
  });

  it('supprimer la mission supprime ses modèles (clé étrangère en cascade)', async () => {
    await admin.query(`delete from missions where id = $1`, [OTHER]);
    const left = await admin.query(
      `select count(*)::int as n from app_models where mission_id = $1`,
      [OTHER],
    );
    expect(left.rows[0].n).toBe(0);
  });
});

describe('WP-28 : phase `application`', () => {
  it('@RequiresPhase(application) verrouille une route jusqu’à la clôture du TO-BE', async () => {
    const consultant = await client().signIn('consultante1@processia.local');
    const path = `/missions/${MISSION}/wp28-probe`;
    await admin.query(`update missions set phase = 'transformation' where id = $1`, [MISSION]);
    const locked = await consultant.call('GET', path);
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('PHASE_LOCKED');
    await admin.query(`update missions set phase = 'application' where id = $1`, [MISSION]);
    expect((await consultant.call('GET', path)).status).toBe(200);
    // La phase suivante (génération) laisse la route accessible.
    await admin.query(`update missions set phase = 'generation' where id = $1`, [MISSION]);
    expect((await consultant.call('GET', path)).status).toBe(200);
  });
});
