import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totpCode } from './auth/totp.js';
import { loadEnv } from './config/env.js';
import { DbService } from './db/db.service.js';
import { EmailService } from './notifications/email.service.js';
import { PURGE_EXEMPT, PURGE_ORDER, RetentionService } from './retention/retention.service.js';
import { StorageService } from './documents/storage.service.js';
import { Client, startHarness, type Harness } from './testing/harness.js';

const ADMIN_EMAIL = 'admin@application.local';
const ADMIN_PASSWORD = 'Motdepasse-de-dev-2026';
const PASSWORD = 'Un-mot-de-passe-solide-2026';

let harness: Harness;
let admin: Client;
let adminSecret = '';
const ids: Record<string, string> = {};

interface UserBody {
  id: string;
}

beforeAll(async () => {
  harness = await startHarness();
  admin = new Client(harness.baseUrl);
  adminSecret = await admin.loginInternal(ADMIN_EMAIL, ADMIN_PASSWORD);
}, 60_000);

afterAll(async () => {
  await harness.close();
});

async function createUser(body: {
  email: string;
  displayName: string;
  kind: 'internal' | 'external';
  roles: string[];
}): Promise<string> {
  const response = await admin.post<UserBody>('/users', { ...body, password: PASSWORD });
  expect(response.status).toBe(201);
  return response.body.id;
}

describe('connexion [PO-314]', () => {
  it('un collaborateur passe par le mot de passe puis le TOTP, avec une nouvelle session à chaque étape', async () => {
    const client = new Client(harness.baseUrl);
    const first = await client.post<{ stage: string }>('/auth/login', {
      email: ADMIN_EMAIL,
      password: ADMIN_PASSWORD,
    });
    expect(first.body.stage).toBe('totp_verify');
    // Session partielle : aucune route métier.
    expect((await client.get('/cases')).status).toBe(403);
    const bad = await client.post('/auth/totp/verify', { code: '000000' });
    expect(bad.status).toBe(401);

    const second = new Client(harness.baseUrl);
    await second.post('/auth/login', { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    const ok = await second.post<{ stage: string }>('/auth/totp/verify', {
      code: totpCode(adminSecret, Date.now()),
    });
    expect(ok.body.stage).toBe('full');
    const me = await second.get<{ roles: string[]; permissions: string[] }>('/auth/me');
    expect(me.body.roles).toContain('admin');
    expect(me.body.permissions).toContain('user.manage');
  });

  it('un client externe se connecte par le mot de passe seul', async () => {
    ids['ext'] = await createUser({
      email: 'client@exemple.fr',
      displayName: 'Cléo Cliente',
      kind: 'external',
      roles: ['client'],
    });
    const client = new Client(harness.baseUrl);
    const login = await client.post<{ stage: string }>('/auth/login', {
      email: 'client@exemple.fr',
      password: PASSWORD,
    });
    expect(login.body.stage).toBe('full');
    expect((await client.get<{ permissions: string[] }>('/auth/me')).body.permissions).toEqual([
      'case.read',
      'document.read',
      'document.upload',
    ]);
  });

  it('refuse un mauvais mot de passe sans révéler si le compte existe, puis verrouille après 5 échecs', async () => {
    const client = new Client(harness.baseUrl);
    const unknown = await client.post<{ code: string }>('/auth/login', {
      email: 'inconnu@exemple.fr',
      password: PASSWORD,
    });
    const wrong = await client.post<{ code: string }>('/auth/login', {
      email: 'client@exemple.fr',
      password: 'faux-faux-faux-1',
    });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe(unknown.body.code);
    for (let i = 0; i < 4; i += 1) {
      await client.post('/auth/login', {
        email: 'client@exemple.fr',
        password: 'faux-faux-faux-1',
      });
    }
    const locked = await client.post<{ code: string }>('/auth/login', {
      email: 'client@exemple.fr',
      password: PASSWORD,
    });
    expect(locked.status).toBe(403);
    expect(locked.body.code).toBe('ACCOUNT_LOCKED');
    await harness.pool.query(
      'UPDATE users SET locked_until = NULL, failed_logins = 0 WHERE lower(email) = $1',
      ['client@exemple.fr'],
    );
  });

  it('exige le jeton CSRF sur les écritures', async () => {
    const client = new Client(harness.baseUrl);
    await client.loginInternal(ADMIN_EMAIL, ADMIN_PASSWORD, adminSecret);
    client.csrf = 'faux';
    const response = await client.post<{ code: string }>('/cases', { title: 'Sans CSRF' });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('CSRF_INVALID');
  });

  it('refuse toute route sans session', async () => {
    const client = new Client(harness.baseUrl);
    expect((await client.get('/cases')).status).toBe(401);
    expect((await client.get('/users')).status).toBe(401);
    expect((await client.get('/health')).status).toBe(200);
  });
});

describe('administration des utilisateurs', () => {
  it('crée, modifie, désactive et réinitialise ; protège le dernier administrateur', async () => {
    ids['col'] = await createUser({
      email: 'collab@exemple.fr',
      displayName: 'Colin Collaborateur',
      kind: 'internal',
      roles: ['collaborator'],
    });
    const updated = await admin.patch<{ roles: string[] }>(`/users/${ids['col']}`, {
      roles: ['collaborator', 'manager'],
    });
    expect(updated.body.roles).toEqual(['collaborator', 'manager']);
    await admin.patch(`/users/${ids['col']}`, { roles: ['collaborator'] });

    // Un client externe ne peut avoir que le rôle client ; un collaborateur pas le rôle client.
    expect((await admin.patch(`/users/${ids['ext']}`, { roles: ['manager'] })).status).toBe(400);
    expect(
      (
        await admin.post('/users', {
          email: 'x@exemple.fr',
          displayName: 'X',
          kind: 'internal',
          roles: ['client'],
          password: PASSWORD,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await admin.post('/users', {
          email: 'collab@exemple.fr',
          displayName: 'Doublon',
          kind: 'internal',
          roles: ['manager'],
          password: PASSWORD,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await admin.post('/users', {
          email: 'faible@exemple.fr',
          displayName: 'Faible',
          kind: 'internal',
          roles: ['manager'],
          password: 'court',
        })
      ).status,
    ).toBe(400);

    const me = await admin.get<{ id: string }>('/auth/me');
    expect((await admin.patch(`/users/${me.body.id}`, { active: false })).status).toBe(409);

    const reset = await admin.post(`/users/${ids['col']}/totp-reset`);
    expect(reset.status).toBe(204);
    expect((await admin.post(`/users/${ids['ext']}/totp-reset`)).status).toBe(400);
  });

  it('refuse les routes d’administration aux autres rôles', async () => {
    const collab = new Client(harness.baseUrl);
    await collab.loginInternal('collab@exemple.fr', PASSWORD);
    expect((await collab.get('/users')).status).toBe(403);
    expect((await collab.get('/audit')).status).toBe(403);
    expect((await collab.get('/retention')).status).toBe(403);
    const external = new Client(harness.baseUrl);
    await external.loginExternal('client@exemple.fr', PASSWORD);
    expect((await external.get('/users')).status).toBe(403);
    expect((await external.get('/users/directory')).status).toBe(403);
  });
});

describe('dossiers, affectations et registre', () => {
  it('un client externe ne voit que ses dossiers ; le registre porte la version de l’application', async () => {
    const a = await admin.post<{ id: string; reference: string; app_version: string }>('/cases', {
      title: 'Dossier A',
    });
    const b = await admin.post<{ id: string }>('/cases', { title: 'Dossier B' });
    expect(a.status).toBe(201);
    expect(a.body.reference).toMatch(/^DOS-\d{4}$/);
    expect(a.body.app_version).toBe(loadEnv().APP_VERSION);
    ids['caseA'] = a.body.id;
    ids['caseB'] = b.body.id;

    expect(
      (await admin.post(`/cases/${ids['caseA']}/assignments`, { userId: ids['ext'] })).status,
    ).toBe(204);

    const external = new Client(harness.baseUrl);
    await external.loginExternal('client@exemple.fr', PASSWORD);
    const list = await external.get<{ cases: { id: string }[] }>('/cases');
    expect(list.body.cases.map((row) => row.id)).toEqual([ids['caseA']]);
    // 404 (et non 403) : l'existence d'un autre dossier n'est pas révélée.
    expect((await external.get(`/cases/${ids['caseB']}`)).status).toBe(404);
    expect((await external.get(`/cases/${ids['caseB']}/documents`)).status).toBe(404);
    expect((await external.post(`/cases/${ids['caseA']}/close`)).status).toBe(403);
    expect((await external.get('/cases/registry')).status).toBe(403);

    const registry = await admin.get<{ versions: { app_version: string; count: number }[] }>(
      '/cases/registry',
    );
    expect(registry.body.versions[0]?.app_version).toBe(loadEnv().APP_VERSION);
  });

  it('un collaborateur ne voit que les dossiers qu’il a créés ou qui lui sont affectés', async () => {
    const collab = new Client(harness.baseUrl);
    await collab.loginInternal('collab@exemple.fr', PASSWORD);
    expect((await collab.get<{ cases: unknown[] }>('/cases')).body.cases).toHaveLength(0);
    const own = await collab.post<{ id: string }>('/cases', { title: 'Dossier du collaborateur' });
    expect(own.status).toBe(201);
    expect((await collab.get<{ cases: unknown[] }>('/cases')).body.cases).toHaveLength(1);
    expect((await collab.get(`/cases/${ids['caseA']}`)).status).toBe(404);
  });
});

describe('délégation temporaire', () => {
  it('donne les droits du rôle délégué pendant la fenêtre, puis les retire à la révocation', async () => {
    const manager = await createUser({
      email: 'resp@exemple.fr',
      displayName: 'Rita Responsable',
      kind: 'internal',
      roles: ['manager'],
    });
    const managerClient = new Client(harness.baseUrl);
    await managerClient.loginInternal('resp@exemple.fr', PASSWORD);
    const collab = new Client(harness.baseUrl);
    await collab.loginInternal('collab@exemple.fr', PASSWORD);

    expect((await collab.get(`/cases/${ids['caseA']}`)).status).toBe(404);
    const now = Date.now();
    const created = await managerClient.post<{ id: string }>('/delegations', {
      delegateId: ids['col'],
      roleKey: 'manager',
      startsAt: new Date(now - 60_000).toISOString(),
      endsAt: new Date(now + 3_600_000).toISOString(),
    });
    expect(created.status).toBe(201);
    // Le collaborateur voit maintenant tous les dossiers.
    expect((await collab.get(`/cases/${ids['caseA']}`)).status).toBe(200);
    expect((await collab.get<{ roles: string[] }>('/auth/me')).body.roles).toEqual([
      'collaborator',
      'manager',
    ]);

    expect((await managerClient.delete(`/delegations/${created.body.id}`)).status).toBe(204);
    expect((await collab.get(`/cases/${ids['caseA']}`)).status).toBe(404);

    // Une délégation échue n'agit pas ; l'administrateur et le client ne se délèguent pas.
    const expired = await managerClient.post('/delegations', {
      delegateId: ids['col'],
      roleKey: 'manager',
      startsAt: new Date(now - 7_200_000).toISOString(),
      endsAt: new Date(now - 3_600_000).toISOString(),
    });
    expect(expired.status).toBe(201);
    expect((await collab.get(`/cases/${ids['caseA']}`)).status).toBe(404);
    expect(
      (
        await admin.post('/delegations', {
          delegateId: manager,
          roleKey: 'admin',
          startsAt: new Date(now).toISOString(),
          endsAt: new Date(now + 1000).toISOString(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await managerClient.post('/delegations', {
          delegateId: ids['col'],
          roleKey: 'collaborator',
          startsAt: new Date(now).toISOString(),
          endsAt: new Date(now + 1000).toISOString(),
        })
      ).status,
    ).toBe(403);
  });
});

describe('documents, notifications et courriels', () => {
  it('le client dépose un document ; l’équipe est notifiée et reçoit un courriel dans Mailpit', async () => {
    // Le collaborateur est affecté au dossier A pour recevoir les notifications.
    await admin.post(`/cases/${ids['caseA']}/assignments`, { userId: ids['col'] });
    const external = new Client(harness.baseUrl);
    await external.loginExternal('client@exemple.fr', PASSWORD);

    const form = new FormData();
    form.append(
      'file',
      new Blob(['%PDF-1.4 contenu de test'], { type: 'application/pdf' }),
      'bilan.pdf',
    );
    const uploaded = await external.post<{ id: string; version: number }>(
      `/cases/${ids['caseA']}/documents`,
      form,
    );
    expect(uploaded.status).toBe(201);
    expect(uploaded.body.version).toBe(1);
    const again = new FormData();
    again.append(
      'file',
      new Blob(['%PDF-1.4 version 2'], { type: 'application/pdf' }),
      'bilan.pdf',
    );
    expect(
      (await external.post<{ version: number }>(`/cases/${ids['caseA']}/documents`, again)).body
        .version,
    ).toBe(2);

    const html = new FormData();
    html.append('file', new Blob(['<script>1</script>'], { type: 'text/html' }), 'x.html');
    expect((await external.post(`/cases/${ids['caseA']}/documents`, html)).status).toBe(400);
    expect((await external.post(`/cases/${ids['caseB']}/documents`, form)).status).toBe(404);

    const download = await external.request<string>(
      'GET',
      `/documents/${uploaded.body.id}/download`,
    );
    expect(download.status).toBe(200);
    expect(download.body).toContain('contenu de test');
    expect(download.headers.get('content-disposition')).toContain('attachment');

    // Le collaborateur voit la notification ; un courriel part par le worker (ici : envoi direct).
    const collab = new Client(harness.baseUrl);
    await collab.loginInternal('collab@exemple.fr', PASSWORD);
    const notifications = await collab.get<{
      items: { id: string; kind: string }[];
      unread: number;
    }>('/notifications');
    expect(notifications.body.items.map((item) => item.kind)).toContain('document_uploaded');
    expect(notifications.body.unread).toBeGreaterThan(0);
    const first = notifications.body.items[0];
    expect((await collab.post(`/notifications/${first?.id}/read`)).status).toBe(204);
    expect((await collab.post('/notifications/read-all')).status).toBe(204);
    expect((await collab.get<{ unread: number }>('/notifications')).body.unread).toBe(0);
    // Les notifications sont personnelles.
    expect((await external.post(`/notifications/${first?.id}/read`)).status).toBe(404);

    const email = harness.pool;
    const pending = await email.query('SELECT 1 FROM email_outbox WHERE sent_at IS NULL');
    expect(pending.rowCount).toBeGreaterThan(0);
  });

  it('le worker envoie les courriels, les reprend après un échec et abandonne au cinquième', async () => {
    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('./app.module.js');
    const context = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const email = context.get(EmailService);
    const db = context.get(DbService);

    const sent = await email.dispatchPending();
    expect(sent).toBeGreaterThan(0);
    const mailpit = await fetch(
      `http://localhost:${process.env['MAILPIT_UI_PORT'] ?? '58025'}/api/v1/messages`,
    );
    const messages = (await mailpit.json()) as { messages: { Subject: string }[] };
    expect(messages.messages.some((message) => message.Subject.includes('nouveau document'))).toBe(
      true,
    );

    // Échec : SMTP injoignable -> reprise différée, puis abandon.
    await db.query(
      `INSERT INTO email_outbox (to_email, template, params) VALUES ('x@exemple.fr', 'inconnu', '{}')`,
    );
    let now = new Date(Date.now() + 5000);
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await email.dispatchPending(now);
      now = new Date(now.getTime() + 10 * 60_000);
    }
    const row = await db.one<{ attempts: number; abandoned_at: Date | null }>(
      `SELECT attempts, abandoned_at FROM email_outbox WHERE template = 'inconnu'`,
    );
    expect(row?.attempts).toBe(5);
    expect(row?.abandoned_at).not.toBeNull();
    await context.close();
  });
});

describe('journal de traçabilité en ajout seul', () => {
  it('enregistre les actions et refuse toute modification ou suppression', async () => {
    const entries = await admin.get<{ entries: { action: string }[] }>('/audit?limit=200');
    const actions = entries.body.entries.map((entry) => entry.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'auth.login',
        'user.created',
        'case.created',
        'case.assigned',
        'document.uploaded',
      ]),
    );
    await expect(harness.pool.query(`UPDATE audit_log SET action = 'x'`)).rejects.toThrow(
      /ajout seul/,
    );
    await expect(harness.pool.query('DELETE FROM audit_log')).rejects.toThrow(/ajout seul/);
    await expect(harness.pool.query('TRUNCATE audit_log')).rejects.toThrow(/ajout seul/);
    const serialized = JSON.stringify(entries.body);
    expect(serialized).not.toContain(PASSWORD);
    expect(serialized).not.toContain('client@exemple.fr');
  });
});

describe('conservation et purge', () => {
  it('PURGE_ORDER couvre toute table portant un case_id (hors exceptions justifiées)', async () => {
    const rows = await harness.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = 'public' AND column_name = 'case_id' ORDER BY table_name`,
    );
    const tables = rows.rows.map((row) => row.table_name);
    const covered = new Set<string>([...PURGE_ORDER, ...Object.keys(PURGE_EXEMPT)]);
    expect(tables.filter((table) => !covered.has(table))).toEqual([]);
    expect(Object.values(PURGE_EXEMPT).every((why) => why.length > 10)).toBe(true);
  });

  it('la purge d’un dossier supprime lignes et objets S3, garde une trace minimale et exige la référence', async () => {
    const created = await admin.post<{ id: string; reference: string }>('/cases', {
      title: 'Dossier à purger',
    });
    const caseId = created.body.id;
    await admin.post(`/cases/${caseId}/assignments`, { userId: ids['ext'] });
    const form = new FormData();
    form.append('file', new Blob(['contenu'], { type: 'text/plain' }), 'note.txt');
    expect((await admin.post(`/cases/${caseId}/documents`, form)).status).toBe(201);

    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('./app.module.js');
    const context = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const storage = context.get(StorageService);
    expect(await storage.countPrefix(`cases/${caseId}/`)).toBe(1);

    expect(
      (await admin.post(`/retention/cases/${caseId}/purge`, { reference: 'DOS-FAUX' })).status,
    ).toBe(400);
    const purged = await admin.post<{ objectsDeleted: number }>(
      `/retention/cases/${caseId}/purge`,
      { reference: created.body.reference },
    );
    expect(purged.status).toBe(200);
    expect(purged.body.objectsDeleted).toBe(1);
    expect(await storage.countPrefix(`cases/${caseId}/`)).toBe(0);
    for (const table of [...PURGE_ORDER, 'cases']) {
      const column = table === 'cases' ? 'id' : 'case_id';
      const left = await harness.pool.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [
        caseId,
      ]);
      expect(left.rowCount, table).toBe(0);
    }
    const trace = await harness.pool.query(
      `SELECT details FROM audit_log WHERE action = 'case.purged' AND case_id = $1`,
      [caseId],
    );
    expect(trace.rowCount).toBe(1);
    expect(JSON.stringify(trace.rows[0])).not.toContain('Dossier à purger');
    expect((await admin.get(`/cases/${caseId}`)).status).toBe(404);
    await context.close();
  });

  it('la passe planifiée purge les dossiers clos échus et les lignes de journal échues', async () => {
    const created = await admin.post<{ id: string }>('/cases', { title: 'Dossier échu' });
    await admin.post(`/cases/${created.body.id}/close`);
    await harness.pool.query(
      `UPDATE cases SET retention_until = now() - interval '1 day' WHERE id = $1`,
      [created.body.id],
    );

    const { NestFactory } = await import('@nestjs/core');
    const { AppModule } = await import('./app.module.js');
    const context = await NestFactory.createApplicationContext(AppModule, { logger: false });
    const retention = context.get(RetentionService);
    // Une ligne de journal très ancienne : insérée directement, supprimée par la passe.
    await harness.pool.query(
      `INSERT INTO audit_log (at, action) VALUES (now() - interval '100 years', 'test.ancien')`,
    );
    const summary = await retention.runScheduled();
    expect(summary.cases).toBe(1);
    expect(summary.auditRows).toBeGreaterThanOrEqual(1);
    expect(
      (await harness.pool.query(`SELECT 1 FROM audit_log WHERE action = 'test.ancien'`)).rowCount,
    ).toBe(0);
    expect(
      (await harness.pool.query('SELECT 1 FROM cases WHERE id = $1', [created.body.id])).rowCount,
    ).toBe(0);
    await context.close();
  });
});
