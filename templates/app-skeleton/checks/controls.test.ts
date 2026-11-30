// Tests des contrôles eux-mêmes : chaque contrôle de la spécification 3.2 détecte un défaut injecté.
// Ils protègent contre une configuration affaiblie par erreur (ou par l'IA).
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ESLint } from 'eslint';
import { afterEach, describe, expect, it } from 'vitest';

const root = process.cwd();
const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'skeleton-check-'));
  temporary.push(dir);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

function node(script: string, ...args: string[]) {
  return spawnSync('node', [join(root, 'checks', script), ...args], { encoding: 'utf8' });
}

/** Lint d'un texte avec la configuration d'un contrôle (la configuration est lue telle quelle). */
async function lint(config: string, code: string, filePath: string) {
  const module = (await import(join(root, 'checks', config))) as {
    createConfig?: () => unknown[];
    default?: unknown[];
  };
  const baseConfig = (module.createConfig ? module.createConfig() : module.default) as never;
  const eslint = new ESLint({ overrideConfigFile: true, baseConfig, cwd: root });
  const [result] = await eslint.lintText(code, { filePath: join(root, filePath) });
  return (result?.messages ?? []).map((message) => message.ruleId ?? message.message);
}

describe('lint (ESLint)', () => {
  it('refuse un texte d’interface en dur', async () => {
    const rules = await lint(
      'eslint.base.mjs',
      'export const A = () => <p>Bonjour tout le monde</p>;\n',
      'apps/web/src/exemple.tsx',
    );
    expect(rules).toContain('no-restricted-syntax');
  });

  it('refuse une dépendance à @processia/*, un any et un console.log', async () => {
    const rules = await lint(
      'eslint.base.mjs',
      "import { x } from '@processia/model';\nconst y: any = x;\nconsole.log(y);\n",
      'apps/api/src/exemple.ts',
    );
    expect(rules).toEqual(
      expect.arrayContaining([
        'no-restricted-imports',
        '@typescript-eslint/no-explicit-any',
        'no-console',
      ]),
    );
  });

  it('refuse un label absent (accessibilité) dans le code web', async () => {
    const rules = await lint(
      'eslint.base.mjs',
      'export const A = () => <img src="/a.png" />;\n',
      'apps/web/src/exemple.tsx',
    );
    expect(rules).toContain('jsx-a11y/alt-text');
  });
});

describe('analyse statique (OWASP)', () => {
  it.each([
    ['eval dynamique', 'export const f = (s: string) => eval(s);\n', 'no-eval'],
    [
      'HTML brut dans React',
      'export const A = ({ h }: { h: string }) => <div dangerouslySetInnerHTML={{ __html: h }} />;\n',
      'no-restricted-syntax',
    ],
    [
      'processus enfant',
      "import { exec } from 'child_process';\nexec('ls');\n",
      'no-restricted-imports',
    ],
    [
      'hasard non cryptographique',
      'export const token = () => Math.random().toString(36);\n',
      'no-restricted-properties',
    ],
    [
      'expression régulière non sûre',
      'export const re = /(a+)+$/;\nexport const ok = (s: string) => re.test(s);\n',
      'security/detect-unsafe-regex',
    ],
  ])('détecte : %s', async (_name, code, rule) => {
    const rules = await lint('eslint.security.mjs', code, 'apps/web/src/exemple.tsx');
    expect(rules).toContain(rule);
  });

  it('laisse passer un code sain', async () => {
    const rules = await lint(
      'eslint.security.mjs',
      'export const add = (a: number, b: number) => a + b;\n',
      'apps/api/src/sain.ts',
    );
    expect(rules).toEqual([]);
  });
});

describe('recherche de secrets', () => {
  const fakeAwsKey = ['AKI', 'AIOSFODNN7EXAMPLE'].join('');

  it('détecte une clé, une clé privée et un fichier .env', () => {
    const dir = makeProject({
      'apps/api/src/a.ts': `const key = '${fakeAwsKey}';\n`,
      'apps/api/src/b.ts': `const k = '-----BEGIN ${'RSA'} PRIVATE KEY-----';\n`,
      '.env': 'X=1\n',
    });
    const result = node('scan-secrets.mjs', '--root', dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('apps/api/src/a.ts:1');
    expect(result.stderr).toContain('apps/api/src/b.ts:1');
    expect(result.stderr).toContain('.env');
    // Jamais la valeur du secret dans la sortie.
    expect(result.stderr).not.toContain(fakeAwsKey);
  });

  it('détecte un mot de passe affecté en clair dans le code, pas dans .env.example', () => {
    const bad = makeProject({
      'apps/api/src/c.ts': "export const password = 'aZ9xQ2mP7vL4nB8wK3tY';\n",
    });
    expect(node('scan-secrets.mjs', '--root', bad).status).toBe(1);
    const ok = makeProject({
      '.env.example': 'SESSION_SECRET=dev-only-0000000000000000000000000\n',
    });
    expect(node('scan-secrets.mjs', '--root', ok).status).toBe(0);
  });
});

describe('liste blanche des dépendances', () => {
  function project(deps: Record<string, string>): string {
    return makeProject({
      'allowlist/dependencies.json': JSON.stringify({ packages: { zod: '4.6.7' } }),
      'package.json': JSON.stringify({ name: 'x', dependencies: deps }),
    });
  }

  it('accepte une dépendance de la liste en version exacte', () => {
    expect(node('check-allowlist.mjs', '--root', project({ zod: '4.6.7' })).status).toBe(0);
  });

  it.each([
    ['hors liste', { 'left-pad': '1.3.0' }],
    ['version non exacte', { zod: '^4.6.7' }],
    ['version différente', { zod: '4.6.6' }],
    ['paquet de Processia', { '@processia/model': '1.0.0' }],
  ])('refuse : %s', (_name, deps) => {
    expect(node('check-allowlist.mjs', '--root', project(deps)).status).toBe(1);
  });
});

describe('empreinte des fichiers de contrôle', () => {
  it('détecte la modification d’une configuration de contrôle', () => {
    const dir = mkdtempSync(join(tmpdir(), 'skeleton-fp-'));
    temporary.push(dir);
    cpSync(join(root, 'checks'), join(dir, 'checks'), { recursive: true });
    for (const file of [
      'package.json',
      'eslint.config.mjs',
      'vitest.config.ts',
      'allowlist/dependencies.json',
    ]) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      cpSync(join(root, file), join(dir, file));
    }
    expect(node('fingerprint.mjs', '--write', '--root', dir).status).toBe(0);
    expect(node('fingerprint.mjs', '--verify', '--root', dir).status).toBe(0);

    // Affaiblissement d'une règle : l'empreinte change.
    writeFileSync(join(dir, 'checks/eslint.base.mjs'), '// règles retirées\n');
    const result = node('fingerprint.mjs', '--verify', '--root', dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('checks/eslint.base.mjs');
  });

  it('l’empreinte enregistrée correspond aux fichiers du projet', () => {
    expect(node('fingerprint.mjs', '--verify').status).toBe(0);
  });
});
