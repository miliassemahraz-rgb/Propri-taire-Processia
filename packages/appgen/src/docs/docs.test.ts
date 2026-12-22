import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { FakeProvider, docsPipeline, runPipeline, type FakeScenario } from '@processia/ai';
import { appElementsOfKind, type AppModel, type BusinessModel } from '@processia/model';
import { PILOT_DOCS_SCENARIOS, buildPilotAppModel } from '@processia/test-fixtures';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DocumentationError,
  buildCapturePlan,
  generateDocumentation,
  readAppSurface,
  verifyDocumentation,
  type Documentation,
  type DocumentationInput,
} from './index.js';

/**
 * Critère d'acceptation de WP-40, sur le pilote : l'arbre généré de `pilot-functions` et
 * `pilot-documents` (rejoué) et le modèle d'application du pilote. Chaque rôle a son guide, chaque
 * écran cité existe dans le code, la documentation technique couvre objets, circuits, règles et API.
 */
const script = (await import(
  new URL('../../../test-fixtures/scripts/recording.mjs', import.meta.url).href
)) as { replay(profile: string, dest: string): void };

const model: AppModel = buildPilotAppModel(
  { missionId: 'm', version: 1, elements: {} } as unknown as BusinessModel,
  { lenient: true },
);

const files = new Map<string, string>();
let base = '';

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'wp40-docs-'));
  const tree = join(base, 'tree');
  script.replay('pilot-documents', tree);
  for (const entry of readdirSync(tree, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const full = join(entry.parentPath, entry.name);
    files.set(relative(tree, full).split(sep).join('/'), readFileSync(full, 'utf8'));
  }
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const provider = new FakeProvider({
  scenarios: PILOT_DOCS_SCENARIOS as Record<string, FakeScenario>,
});

const input = (extra: Partial<DocumentationInput> = {}): DocumentationInput => ({
  model,
  appName: 'Cabinet',
  version: '1.0.0',
  revision: 'abcdef0123456789',
  files,
  writeProse: (roleInput) =>
    runPipeline(docsPipeline, roleInput, { clientId: 'c', missionId: 'm' }, { provider }),
  ...extra,
});

const textOf = (documentation: Documentation, path: string): string =>
  documentation.files.find((f) => f.path === path)?.data.toString('utf8') ?? '';

describe('documentation du pilote', () => {
  let documentation: Documentation;

  beforeAll(async () => {
    documentation = await generateDocumentation(input());
  });

  it('écrit un guide par rôle, avec la prose enregistrée', () => {
    const roles = appElementsOfKind(model, 'app_role');
    expect(roles).toHaveLength(6);
    for (const role of roles) {
      const guide = textOf(documentation, `guides/${role.key}.md`);
      expect(guide, role.key).toContain(`# Guide : ${role.label}`);
      expect(guide).not.toContain('Ce guide présente les écrans que vous utilisez');
    }
    expect(documentation.summary.guides).toBe(6);
  });

  it('cite les 26 écrans du modèle, tous réalisés par une page du code', () => {
    expect(documentation.summary.screens).toBe(26);
    expect(documentation.summary.screensMissing).toEqual([]);
    const surface = readAppSurface(files, model);
    expect(surface.screens.get('dossier_fiche')).toBe('/dossiers-clients/[id]');
    expect(surface.screens.get('dossier_liste')).toBe('/dossiers-clients');
    const guide = textOf(documentation, 'guides/client.md');
    expect(guide).toContain('Adresse : `/dossiers-clients`');
    // Le client ne reçoit que ses écrans.
    expect(guide).not.toContain('SCR-19');
  });

  it('documente objets, circuits, règles et toutes les routes de l’API', () => {
    const data = textOf(documentation, 'technique/modele-de-donnees.md');
    for (const e of appElementsOfKind(model, 'app_entity')) expect(data).toContain(e.code);
    const flux = textOf(documentation, 'technique/flux.md');
    for (const w of appElementsOfKind(model, 'app_workflow')) expect(flux).toContain(w.code);
    const rules = textOf(documentation, 'technique/regles.md');
    for (const r of appElementsOfKind(model, 'app_rule')) expect(rules).toContain(r.code);
    const api = textOf(documentation, 'technique/api.md');
    const surface = readAppSurface(files, model);
    expect(surface.routes.length).toBeGreaterThan(50);
    for (const route of surface.routes) expect(api).toContain(`\`${route.id}\``);
    expect(api).toContain('`GET /pieces`');
    expect(api).toContain('droit `piece.read`');
  });

  it('est déterministe et inclut les captures fournies', async () => {
    const again = await generateDocumentation(input());
    expect(again.files).toEqual(documentation.files);
    const png = Buffer.from('89504e470d0a1a0a00', 'hex');
    const captured = await generateDocumentation(
      input({
        captures: new Map([
          ['client/SCR-01', png],
          ['client/SCR-19', png],
          ['client/SCR-99', png],
        ]),
      }),
    );
    // SCR-19 n'est pas un écran du client, SCR-99 n'existe pas : écartées.
    expect(captured.summary.captures).toBe(1);
    expect(captured.files.map((f) => f.path).filter((p) => p.startsWith('captures/'))).toEqual([
      'captures/client/SCR-01.png',
    ]);
    expect(textOf(captured, 'guides/client.md')).toContain('](../captures/client/SCR-01.png)');
    expect(textOf(captured, 'guides/chef_de_mission.md')).not.toContain('](../captures/');
  });

  it('planifie les captures par rôle : une fiche s’ouvre depuis sa liste', () => {
    const plan = buildCapturePlan(model, readAppSurface(files, model));
    expect(plan.find((s) => s.code === 'SCR-05' && s.role === 'chef_de_mission')).toMatchObject({
      route: '/dossiers-clients/[id]',
    });
    // Les pages fixes voisines d'un identifiant ne sont pas des enregistrements.
    const withNew = new Map(files);
    withNew.set('apps/web/src/app/(app)/dossiers-clients/importer/page.tsx', '');
    const fiche = buildCapturePlan(model, readAppSurface(withNew, model)).find(
      (s) => s.code === 'SCR-05',
    );
    expect(fiche?.reserved).toEqual(expect.arrayContaining(['importer', 'nouveau']));
    expect(new Set(plan.map((s) => s.code)).size).toBe(26);
    // Un écran de saisie est marqué : sa capture montre le formulaire.
    expect(plan.find((s) => s.code === 'SCR-03')?.form).toBe(true);
    expect(plan.find((s) => s.code === 'SCR-01')?.form).toBeUndefined();
    expect(plan.some((s) => s.role === 'client' && s.code === 'SCR-19')).toBe(false);
  });

  it('un écran non réalisé n’est pas cité, il est signalé', async () => {
    const without = new Map(files);
    without.delete('apps/web/src/app/(app)/indicateurs/cabinet/page.tsx');
    const result = await generateDocumentation(input({ files: without }));
    expect(result.summary.screensMissing).toEqual(['SCR-25']);
    for (const file of result.files.filter((f) => f.path.endsWith('.md'))) {
      expect(file.data.toString('utf8'), file.path).not.toMatch(/SCR-25\b/);
    }
  });

  it('une prose qui cite un écran inexistant ou une adresse est refusée', async () => {
    const lying = (text: string): DocumentationInput =>
      input({
        writeProse: (roleInput) =>
          Promise.resolve({
            introduction: text,
            screens: roleInput.screens.map((s) => ({ code: s.code, usage: 'Usage.' })),
          }),
      });
    await expect(generateDocumentation(lying('Voir SCR-99.'))).rejects.toBeInstanceOf(
      DocumentationError,
    );
    // Le pipeline refuse aussi ces réponses avant l'écriture du guide.
    const roleInput = {
      appName: 'a',
      role: { key: 'r', label: 'R', external: false, administrator: false },
      screens: [],
      tasks: [],
      transitions: [],
      notifications: [],
    };
    for (const introduction of ['Voir SCR-99.', 'Ouvrez /dossiers-secrets.']) {
      expect(
        docsPipeline.semanticCheck?.({ introduction, screens: [] }, roleInput, { clientId: 'c' }),
      ).not.toEqual([]);
    }
    expect(
      docsPipeline.semanticCheck?.(
        { introduction: 'Suivi et/ou contrôle.', screens: [{ code: 'SCR-1', usage: 'x' }] },
        roleInput,
        { clientId: 'c' },
      ),
    ).toEqual([{ path: 'screens.0.code', message: 'Écran inconnu de ce rôle : SCR-1.' }]);
  });

  it('neutralise le balisage venu de la prose', async () => {
    const result = await generateDocumentation(
      input({
        writeProse: (roleInput) =>
          Promise.resolve({
            introduction: '<script>x</script> ![i](http://example.test/p.png)\n## Titre',
            screens: roleInput.screens.map((s) => ({ code: s.code, usage: 'a | b' })),
          }),
      }),
    );
    const guide = textOf(result, 'guides/client.md');
    expect(guide).not.toContain('<script>');
    expect(guide).not.toContain('![i]');
    expect(guide).not.toMatch(/^## Titre/m);
  });

  it('un code d’écran ou une image cités dans un texte du modèle ne font pas échouer', async () => {
    const written = structuredClone(model);
    const rule = appElementsOfKind(written, 'app_rule')[0];
    const entity = appElementsOfKind(written, 'app_entity')[0];
    if (rule === undefined || entity === undefined) throw new Error('pilote incomplet');
    rule.description = 'Voir SCR-99 et SCR-19 ; ![Écran SCR-19](../captures/x.png)';
    entity.label = 'Objet (voir SCR-07)';
    const result = await generateDocumentation(input({ model: written }));
    expect(textOf(result, 'technique/regles.md')).toContain('SCR-99');
  });

  it('une prose qui imite une image ne devient ni image ni lien', async () => {
    const result = await generateDocumentation(
      input({
        writeProse: (roleInput) =>
          Promise.resolve({
            introduction: 'Voir ](../captures/client/ecran.png) (ici).',
            screens: roleInput.screens.map((s) => ({ code: s.code, usage: 'Usage.' })),
          }),
      }),
    );
    expect(textOf(result, 'guides/client.md')).toContain('\\]\\(../captures');
  });

  it('le pipeline refuse liens et chemins relatifs, et ne met que du texte fixe hors des données', () => {
    const roleInput = {
      appName: 'Nom à part',
      role: { key: 'r', label: 'Libellé à part', external: false, administrator: false },
      screens: [],
      tasks: [],
      transitions: [],
      notifications: [],
    };
    for (const introduction of ['Voir [ici](x).', 'Voir ../captures.']) {
      expect(
        docsPipeline.semanticCheck?.({ introduction, screens: [] }, roleInput, { clientId: 'c' }),
        introduction,
      ).not.toEqual([]);
    }
    const request = docsPipeline.buildRequest(roleInput, { clientId: 'c' });
    expect(request.context).not.toContain('à part');
    expect(request.messages[0]?.content).toContain('Libellé à part');
  });

  it('la vérification relit les fichiers : guide manquant, adresse, capture et couverture', () => {
    const surface = readAppSurface(files, model);
    const out = new Map(documentation.files.map((f) => [f.path, f.data]));
    out.delete('guides/client.md');
    out.set('technique/api.md', Buffer.from('# Routes de l’API\n'));
    out.set(
      'guides/administrateur.md',
      Buffer.from(
        '### SCR-19 : x\nAdresse : `/inconnue`\n![Écran SCR-19](../captures/SCR-19.png)\n',
      ),
    );
    const codes = new Set(verifyDocumentation(out, model, surface).map((i) => i.code));
    expect([...codes].sort()).toEqual([
      'ADDRESS_UNKNOWN',
      'CAPTURE_MISSING',
      'ROLE_GUIDE_MISSING',
      'SCREEN_NOT_FOR_ROLE',
      'TECHNICAL_INCOMPLETE',
    ]);
  });
});
