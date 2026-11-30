import { describe, expect, it } from 'vitest';
import { checkManifests, extendAllowlist, loadAllowlist, type Allowlist } from './allowlist.js';
import { DEFAULT_ALLOWLIST_PATH } from './config.js';

const allow: Allowlist = { names: new Set(['next', 'react', 'zod', '@nestjs/core']) };
const manifest = (json: unknown, path = 'package.json'): { path: string; json: unknown }[] => [
  { path, json },
];

describe('liste blanche des dépendances', () => {
  it('le fichier versionné est valide et couvre les frameworks de PO-303', async () => {
    const list = await loadAllowlist(DEFAULT_ALLOWLIST_PATH);
    for (const name of [
      'next',
      'react',
      '@nestjs/core',
      'drizzle-orm',
      'pg',
      'zod',
      'typescript',
      'vitest',
      '@playwright/test',
      '@axe-core/playwright',
    ]) {
      expect(list.names.has(name), name).toBe(true);
    }
    expect(list.names.has('left-pad')).toBe(false);
    // Aucun paquet interne de Processia dans une application autonome (PO-302).
    expect([...list.names].filter((name) => name.startsWith('@processia/'))).toEqual([]);
  });

  it('accepte des dépendances autorisées avec des versions du registre', () => {
    const result = checkManifests(
      manifest({
        name: 'app',
        dependencies: { next: '^15.0.0', react: '19.1.0' },
        devDependencies: { zod: '~4.6 || ^5', '@nestjs/core': '>=11 <12', react: 'latest' },
      }),
      allow,
      [],
    );
    expect(result.refusals).toEqual([]);
  });

  it('refuse une dépendance hors liste, une seule fois par nom', () => {
    const result = checkManifests(
      [
        ...manifest({ name: 'app', dependencies: { 'left-pad': '^1.0.0' } }),
        ...manifest({ name: 'web', dependencies: { 'left-pad': '^1.0.0' } }, 'web/package.json'),
      ],
      allow,
      [],
    );
    expect(
      result.refusals.filter((refusal) => refusal.code === 'DEPENDENCY_NOT_ALLOWED'),
    ).toHaveLength(2);
    expect(result.refusals[0]).toMatchObject({
      code: 'DEPENDENCY_NOT_ALLOWED',
      subject: 'left-pad',
    });
  });

  it('admet un paquet ajouté par décision du consultant et le signale', () => {
    const result = checkManifests(
      manifest({ name: 'app', dependencies: { 'left-pad': '^1.0.0', next: '^15' } }),
      allow,
      ['left-pad'],
    );
    expect(result.refusals).toEqual([]);
    expect(result.extraDependencies).toEqual(['left-pad']);
    expect(extendAllowlist(allow, ['left-pad']).names.has('left-pad')).toBe(true);
  });

  it.each([
    ['dépôt Git', 'git+https://example.com/x.git'],
    ['URL', 'https://example.com/x.tgz'],
    ['fichier', 'file:../x'],
    ['lien', 'link:../x'],
    ['alias npm', 'npm:evil@1.0.0'],
    ['GitHub', 'github:user/repo'],
  ])('refuse une version qui vise autre chose que le registre (%s)', (_label, spec) => {
    const result = checkManifests(
      manifest({ name: 'app', dependencies: { next: spec } }),
      allow,
      [],
    );
    expect(result.refusals.map((refusal) => refusal.code)).toEqual(['DEPENDENCY_SPEC_FORBIDDEN']);
  });

  it('accepte « workspace: » pour un paquet local seulement', () => {
    const files = [
      ...manifest({ name: 'root', dependencies: { shared: 'workspace:*' } }),
      ...manifest({ name: 'shared' }, 'packages/shared/package.json'),
    ];
    expect(checkManifests(files, allow, []).refusals).toEqual([]);
    const missing = checkManifests(
      manifest({ name: 'root', dependencies: { ghost: 'workspace:*' } }),
      allow,
      [],
    );
    expect(missing.refusals.map((refusal) => refusal.code)).toEqual(['DEPENDENCY_SPEC_FORBIDDEN']);
  });

  it('contrôle aussi les substitutions de version', () => {
    const result = checkManifests(
      manifest({
        name: 'app',
        pnpm: { overrides: { react: 'npm:evil@1' } },
        overrides: { zod: 'file:../z' },
      }),
      allow,
      [],
    );
    expect(result.refusals.map((refusal) => refusal.code)).toEqual([
      'DEPENDENCY_SPEC_FORBIDDEN',
      'DEPENDENCY_SPEC_FORBIDDEN',
    ]);
  });

  it('refuse un package.json illisible', () => {
    expect(checkManifests(manifest(null), allow, []).refusals[0]?.code).toBe(
      'PACKAGE_JSON_INVALID',
    );
    expect(
      checkManifests(manifest({ name: 'a', dependencies: ['next'] }), allow, []).refusals[0]?.code,
    ).toBe('PACKAGE_JSON_INVALID');
  });
});
