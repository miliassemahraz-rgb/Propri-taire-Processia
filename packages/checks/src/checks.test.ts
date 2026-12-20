import { fileURLToPath } from 'node:url';
import { smallModel } from '@processia/model';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkAccessControl, scanControllers } from './access-control.js';
import { categoryOfStep } from './categories.js';
import { checkConformity, INVENTORY_KINDS, isLegacyProject } from './conformity.js';
import {
  CONTROL_FILES,
  computeEntries,
  parseManifest,
  totalOf,
  verifyControlFiles,
} from './control-files.js';
import { checkDependencies } from './dependencies.js';
import { loadReference, readDirectory, type CheckReference } from './reference.js';
import { runStaticChecks, STATIC_ORDER } from './run.js';
import { scanSecrets } from './secrets.js';
import { renderFindings, structureFindings } from './types.js';

const skeletonDir = fileURLToPath(new URL('../../../templates/app-skeleton', import.meta.url));

let skeleton: Map<string, string>;
let reference: CheckReference;

beforeAll(async () => {
  skeleton = await readDirectory(skeletonDir);
  reference = await loadReference(skeletonDir);
});

/** Copie du squelette avec des modifications : le « projet généré » dans lequel on injecte un défaut. */
const project = (changes: Record<string, string | null> = {}): Map<string, string> => {
  const files = new Map(skeleton);
  for (const [path, content] of Object.entries(changes)) {
    if (content === null) files.delete(path);
    else files.set(path, content);
  }
  return files;
};

const codesOf = (outcome: { findings: { code: string }[] }): string[] =>
  outcome.findings.map((f) => f.code);

describe('le squelette de départ est conforme à tous les contrôles de Processia', () => {
  it('aucun constat sur le squelette', () => {
    const { outcomes } = runStaticChecks(skeleton, { reference });
    expect(outcomes.map((o) => [o.id, o.findings.map((f) => f.message)])).toEqual(
      STATIC_ORDER.filter((id) => id !== 'conformity').map((id) => [id, []]),
    );
    expect(outcomes.every((o) => o.status === 'passed')).toBe(true);
  });

  it('l’empreinte recalculée par Processia est celle du manifeste du squelette (fingerprint.mjs)', () => {
    const manifest = parseManifest(skeleton.get('checks/MANIFEST.sha256') ?? '');
    const entries = computeEntries(skeleton);
    expect(entries).toEqual(manifest.entries);
    expect(totalOf(entries)).toBe(manifest.total);
  });

  it('les fichiers de contrôle sont ceux de fingerprint.mjs', () => {
    const text = skeleton.get('checks/fingerprint.mjs') ?? '';
    const block = /export const CONTROL_FILES = \[([\s\S]*?)\];/.exec(text)?.[1] ?? '';
    const listed = [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect([...CONTROL_FILES].sort()).toEqual([...listed].sort());
  });
});

describe('défaut injecté : fichier de configuration des contrôles modifié par l’IA', () => {
  it('une règle ESLint désactivée, un test axe affaibli, un fichier retiré ou ajouté sont refusés', () => {
    const modified = project({
      'checks/axe.ts': `${skeleton.get('checks/axe.ts') ?? ''}\n// const BLOCKING = [];`,
      'eslint.config.mjs': `${skeleton.get('eslint.config.mjs') ?? ''}\nexport const off = true;`,
      'checks/scan-secrets.mjs': null,
      'checks/extra.mjs': 'export {}',
    });
    const result = verifyControlFiles(modified, reference.controlEntries);
    expect(result.status).toBe('failed');
    expect(result.findings.map((f) => `${f.code} ${f.path}`).sort()).toEqual([
      'CONTROL_FILE_ADDED checks/extra.mjs',
      'CONTROL_FILE_MODIFIED checks/axe.ts',
      'CONTROL_FILE_MODIFIED eslint.config.mjs',
      'CONTROL_FILE_REMOVED checks/scan-secrets.mjs',
    ]);
    expect(result.findings.every((f) => f.severity === 'critical')).toBe(true);
  });

  it('un manifeste réécrit dans le projet ne trompe pas la vérification (la référence est celle de Processia)', () => {
    const files = project({ 'checks/axe.ts': 'export {}' });
    const entries = computeEntries(files);
    const forged = `${entries.map((e) => `${e.hash}  ${e.path}`).join('\n')}\nTOTAL  ${totalOf(entries)}\n`;
    files.set('checks/MANIFEST.sha256', forged);
    expect(verifyControlFiles(files, reference.controlEntries).status).toBe('failed');
  });

  it('la vérification est refusée dans l’ensemble des contrôles', () => {
    const { outcomes } = runStaticChecks(project({ 'vitest.config.ts': 'export default {}' }), {
      reference,
    });
    expect(outcomes.find((o) => o.id === 'control_files')?.status).toBe('failed');
  });
});

describe('défaut injecté : secret', () => {
  it('une clé d’accès, un fichier .env et un jeton sont détectés, sans citer la valeur', () => {
    const key = `AKIA${'ABCDEFGHIJKLMNOP'}`;
    const files = project({
      'apps/api/src/cases/storage.ts': `export const accessKey = '${key}';\n`,
      'apps/api/.env': 'X=1\n',
      'apps/api/src/cases/token.ts': `const apiToken = 'abcdefghijklmnop1234567890';\n`,
    });
    const result = scanSecrets(files, reference.secrets);
    expect(result.status).toBe('failed');
    expect(codesOf(result)).toContain('SECRET_DETECTED');
    expect(codesOf(result)).toContain('SENSITIVE_FILE');
    expect(result.findings.length).toBe(3);
    expect(renderFindings(result.findings)).not.toContain(key);
    expect(renderFindings(result.findings)).not.toContain('abcdefghijklmnop1234567890');
  });

  it('les identifiants factices d’un test et la ligne marquée ne sont pas des secrets', () => {
    const files = project({
      'apps/api/src/x.test.ts': `const password = 'abcdefghijklmnop1234567890';\n`,
      'apps/api/src/y.ts': `const k = 'AKIAABCDEFGHIJKLMNOP'; // secret-scan:allow\n`,
    });
    expect(scanSecrets(files, reference.secrets).findings).toEqual([]);
  });
});

describe('défaut injecté : dépendance hors liste blanche', () => {
  const withDependency = (extra: Record<string, string>) => {
    const manifest = JSON.parse(skeleton.get('apps/api/package.json') ?? '{}') as {
      dependencies: Record<string, string>;
    };
    manifest.dependencies = { ...manifest.dependencies, ...extra };
    return project({ 'apps/api/package.json': JSON.stringify(manifest) });
  };

  it('un paquet hors liste est refusé et signalé', () => {
    const report = checkDependencies(withDependency({ lodash: '4.17.21' }), reference.allowlist);
    expect(report.outcome.status).toBe('failed');
    expect(codesOf(report.outcome)).toEqual(['DEPENDENCY_NOT_ALLOWED']);
    expect(report.missing).toEqual({ lodash: '4.17.21' });
  });

  it('les constats sont structurés (code, emplacement, paramètres) : la page en construit le texte', () => {
    const report = checkDependencies(withDependency({ lodash: '4.17.21' }), reference.allowlist);
    expect(structureFindings(report.outcome.findings)).toEqual([
      {
        severity: 'high',
        code: 'DEPENDENCY_NOT_ALLOWED',
        path: 'apps/api/package.json',
        params: { name: 'lodash', version: '4.17.21' },
      },
    ]);
  });

  it('un paquet @processia/*, une version non exacte ou différente sont refusés', () => {
    const report = checkDependencies(
      withDependency({ '@processia/model': '1.0.0', zod: '^4.0.0', pg: '1.0.0' }),
      reference.allowlist,
    );
    expect(codesOf(report.outcome).sort()).toEqual([
      'DEPENDENCY_FORBIDDEN',
      'DEPENDENCY_VERSION_DIFFERS',
      'DEPENDENCY_VERSION_NOT_EXACT',
    ]);
  });

  it('une décision tracée du consultant autorise le paquet pour ce projet', () => {
    const files = withDependency({ lodash: '4.17.21' });
    expect(checkDependencies(files, reference.allowlist, ['lodash']).outcome.status).toBe('passed');
  });

  it('overrides est refusé', () => {
    const files = project({
      'package.json': JSON.stringify({
        ...JSON.parse(skeleton.get('package.json') ?? '{}'),
        overrides: { a: '1.0.0' },
      }),
    });
    expect(codesOf(checkDependencies(files, reference.allowlist).outcome)).toContain(
      'DEPENDENCY_OVERRIDE',
    );
  });
});

describe('défaut injecté : contrôle d’accès manquant', () => {
  const controller = (body: string, head = "@Controller('devis')") => `
import { Body, Controller, Get, Inject, Post, Req } from '@nestjs/common';
import { Can, Public } from '../policy/decorators.js';

${head}
export class DevisController {
  constructor(@Inject(Service) private readonly service: Service) {}
${body}
}
`;

  it('une route sans politique est détectée (méthode et classe)', () => {
    const files = project({
      'apps/api/src/devis/devis.controller.ts': controller(`
  @Get()
  async list() {
    return { devis: await this.service.list() };
  }

  @Post()
  @Can('case.create')
  create(@Req() request: unknown, @Body() body: unknown): Promise<{ id: string }> {
    return this.service.create(request, body);
  }
`),
    });
    const result = checkAccessControl(files);
    expect(result.status).toBe('failed');
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      code: 'ROUTE_WITHOUT_POLICY',
      path: 'apps/api/src/devis/devis.controller.ts',
    });
    expect(result.findings[0]?.message).toContain('GET /devis');
    expect(result.findings[0]?.params).toMatchObject({ route: 'GET /devis', handler: 'list' });
  });

  it('une politique au niveau de la classe couvre ses routes', () => {
    const files = project({
      'apps/api/src/devis/devis.controller.ts': controller(
        `
  @Get()
  list() {
    return [];
  }
`,
        "@Can('case.read')\n@Controller({ path: 'devis' })",
      ),
    });
    expect(checkAccessControl(files).findings).toEqual([]);
  });

  it('une route publique hors liste et une action inconnue sont refusées', () => {
    const files = project({
      'apps/api/src/devis/devis.controller.ts': controller(`
  @Get('ouvert')
  @Public()
  open() {
    return 1;
  }

  @Get('ferme')
  @Can('devis.delete_everything')
  closed() {
    return 1;
  }
`),
    });
    expect(codesOf(checkAccessControl(files)).sort()).toEqual([
      'PUBLIC_ROUTE_UNLISTED',
      'UNKNOWN_ACTION',
    ]);
  });

  it('la suppression de routes.test.ts ne désarme pas le contrôle', () => {
    const files = project({
      'apps/api/src/policy/routes.test.ts': null,
      'apps/api/src/devis/devis.controller.ts': controller(`
  @Post('x')
  create() {
    return 1;
  }
`),
    });
    expect(checkAccessControl(files).status).toBe('failed');
  });

  it('énumère toutes les routes du squelette, chacune avec sa politique', () => {
    const routes = [...skeleton]
      .filter(([path]) => path.endsWith('.controller.ts'))
      .flatMap(([, source]) => scanControllers(source));
    expect(routes.length).toBeGreaterThan(30);
    expect(routes.filter((r) => r.policy === null)).toEqual([]);
    expect(routes.map((r) => r.id)).toContain('POST /auth/login');
  });
});

describe('conformité au modèle', () => {
  const { model } = smallModel();
  const expected = Object.values(model.elements)
    .filter((e) => INVENTORY_KINDS.includes(e.kind as (typeof INVENTORY_KINDS)[number]))
    .map((e) => e.code);

  const markers = [
    '// @model app_entity:dossier',
    '// @model app_screen:dossiers',
    '// @model app_role:chef',
    '// @model app_role:client',
    '// @model app_permission:prm_01',
    '// @model app_permission:prm_02',
    "// @model app_workflow:cycle\nexport const STATES = ['ouvert', 'clos'];\nexport const TRANSITIONS = ['clore'];",
  ].join('\n');

  it('un élément du plan sans marqueur dans le code est détecté', () => {
    const result = checkConformity(project(), model, { codes: new Set(expected) });
    expect(result.status).toBe('failed');
    expect(codesOf(result).every((code) => code === 'ELEMENT_MISSING')).toBe(true);
    expect(result.findings).toHaveLength(expected.length);
  });

  it('tous les marqueurs et tous les états présents : conforme', () => {
    const files = project({ 'apps/api/src/model.ts': markers });
    expect(checkConformity(files, model).status).toBe('passed');
  });

  it('un état de circuit absent est détecté ; un test ne réalise rien', () => {
    const files = project({
      'apps/api/src/model.ts': markers.replace("'clos'", "'autre'"),
      'apps/api/src/model.test.ts': markers,
    });
    const result = checkConformity(files, model);
    expect(codesOf(result)).toEqual(['STATE_MISSING']);
    const onlyTests = project({ 'apps/api/src/model.test.ts': markers });
    expect(checkConformity(onlyTests, model).findings.length).toBe(expected.length);
  });

  it('une transition de circuit absente est détectée', () => {
    const files = project({ 'apps/api/src/model.ts': markers.replace("'clore'", "'autre'") });
    expect(codesOf(checkConformity(files, model))).toEqual(['TRANSITION_MISSING']);
  });

  describe('scénarios de bout en bout', () => {
    const scenario = 'cycle:clore';
    const spec = (text: string) => ({ 'e2e/tests/cycle.spec.ts': text });

    it('un chemin de circuit sans test portant @scenario est détecté', () => {
      const files = project({ 'apps/api/src/model.ts': markers });
      const result = checkConformity(files, model, { scenarios: true });
      expect(codesOf(result)).toEqual(['SCENARIO_MISSING']);
      expect(result.findings[0]?.params).toEqual({ scenario });
    });

    it('le test qui porte le marqueur couvre le chemin ; sans option, rien n’est exigé', () => {
      const files = project({
        'apps/api/src/model.ts': markers,
        ...spec(`// @scenario ${scenario}\ntest('chemin', () => undefined);`),
      });
      expect(checkConformity(files, model, { scenarios: true }).status).toBe('passed');
      const without = project({ 'apps/api/src/model.ts': markers });
      expect(checkConformity(without, model).status).toBe('passed');
    });

    it('un marqueur hors e2e/tests ne couvre rien', () => {
      const files = project({
        'apps/api/src/model.ts': markers,
        'apps/api/src/cycle.ts': `// @scenario ${scenario}`,
      });
      expect(codesOf(checkConformity(files, model, { scenarios: true }))).toEqual([
        'SCENARIO_MISSING',
      ]);
    });
  });

  describe('projet antérieur à WP-35', () => {
    const legacyMarkers = [
      '// @model app_entity:dossier',
      '// @model app_screen:dossiers',
      '// @model app_role:chef',
      '// @model app_role:client',
      "// @model app_workflow:cycle\nexport const STATES = ['ouvert', 'clos'];",
    ].join('\n');
    const files = () => project({ 'apps/api/src/model.ts': legacyMarkers });

    it('détecté : aucune famille nouvelle au plan, aucun marqueur WP-35', () => {
      expect(isLegacyProject(files(), model, new Set(expected))).toBe(false);
      const old = Object.values(model.elements)
        .filter((e) => ['app_entity', 'app_screen', 'app_role', 'app_workflow'].includes(e.kind))
        .map((e) => e.code);
      expect(isLegacyProject(files(), model, new Set(old))).toBe(true);
      const withMarker = project({
        'apps/api/src/model.ts': `${legacyMarkers}\n// @model app_permission:prm_01`,
      });
      expect(isLegacyProject(withMarker, model, new Set(old))).toBe(false);
    });

    it('une correction qui ne touche pas les nouveaux éléments n’échoue pas', () => {
      const strict = checkConformity(files(), model, { scenarios: true });
      expect(strict.status).toBe('failed');
      const legacy = checkConformity(files(), model, { scenarios: true, legacy: true });
      expect(legacy.status).toBe('passed');
    });

    it('un état de circuit absent reste détecté en mode antérieur', () => {
      const broken = project({
        'apps/api/src/model.ts': legacyMarkers.replace("'clos'", "'autre'"),
      });
      expect(codesOf(checkConformity(broken, model, { legacy: true }))).toEqual(['STATE_MISSING']);
    });
  });

  describe('types de documents (WP-36)', () => {
    const doc = {
      ...Object.values(model.elements)[0],
      id: 'doc-test-id',
      code: 'DOC-99',
      kind: 'app_document_type',
      key: 'piece_test',
      acceptedMimes: ['image/svg+xml', 'text/x-c++', 'application/(x'],
    };
    const withDoc = { ...model, elements: { ...model.elements, [doc.id]: doc } } as typeof model;
    const docMarker = '// @model app_document_type:piece_test';
    const quotedMimes = (mimes: string[]) =>
      `export const MIMES = [${mimes.map((m) => `'${m}'`).join(', ')}];`;

    it('les métacaractères des formats MIME sont échappés (+, *, parenthèse)', () => {
      const files = project({
        'apps/api/src/model.ts': markers,
        'apps/api/src/doc.ts': `${docMarker}\n${quotedMimes(doc.acceptedMimes)}`,
      });
      expect(checkConformity(files, withDoc).status).toBe('passed');
      const missing = project({
        'apps/api/src/model.ts': markers,
        'apps/api/src/doc.ts': `${docMarker}\n${quotedMimes(['image/svg+xml', 'text/x-c++'])}`,
      });
      expect(codesOf(checkConformity(missing, withDoc))).toEqual(['DOCUMENT_MIME_MISSING']);
    });

    it('un projet de WP-35 n’est pas jugé sur les types de WP-36 en portée complète', () => {
      const files = project({ 'apps/api/src/model.ts': markers });
      expect(checkConformity(files, withDoc).status).toBe('passed');
      // Le plan qui les couvre les exige.
      const planned = checkConformity(files, withDoc, { codes: new Set(['DOC-99']) });
      expect(codesOf(planned)).toEqual(['ELEMENT_MISSING']);
    });
  });

  it('le périmètre des scénarios peut être limité à ceux du plan', () => {
    const files = project({ 'apps/api/src/model.ts': markers });
    const result = checkConformity(files, model, { scenarios: true, scenarioCodes: new Set() });
    expect(result.status).toBe('passed');
  });

  it('le périmètre est celui du plan : un élément non couvert n’est pas exigé', () => {
    const entity = Object.values(model.elements).find((e) => e.kind === 'app_entity');
    const files = project({ 'apps/api/src/model.ts': '// @model app_entity:dossier' });
    const result = checkConformity(files, model, { codes: new Set([entity?.code ?? '']) });
    expect(result.status).toBe('passed');
  });
});

describe('classement des contrôles du runner', () => {
  it('test en échec, axe, analyse statique, build', () => {
    expect(categoryOfStep({ command: 'test', status: 'failed' })).toBe('tests');
    expect(categoryOfStep({ command: 'build' })).toBe('build');
    expect(categoryOfStep({ command: 'script', script: 'check:sast' })).toBe('security');
    expect(
      categoryOfStep({
        command: 'script',
        script: 'e2e',
        status: 'failed',
        output: "Violations d'accessibilité sur « connexion » : color-contrast (serious)",
      }),
    ).toBe('accessibility');
    expect(
      categoryOfStep({ command: 'script', script: 'e2e', status: 'failed', output: 'x' }),
    ).toBe('e2e');
    expect(categoryOfStep({ command: 'secrets' })).toBe('secrets');
  });
});
