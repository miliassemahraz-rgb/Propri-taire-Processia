import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONTROL_FILES, isProtectedPath, pathRefusal } from '@processia/ai';
import { CONTROL_FILES as CHECKED_CONTROL_FILES } from '@processia/checks';
import { smallModel } from '@processia/model';
import { describe, expect, it } from 'vitest';
import { estimateFirstGeneration, taskCountForModel } from './estimate.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
    return /\.(ts|md)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

describe('garde-fous de l’agent', () => {
  it('la liste des fichiers de contrôle est celle de l’empreinte du squelette', () => {
    const text = readFileSync(`${root}templates/app-skeleton/checks/fingerprint.mjs`, 'utf8');
    const block = /export const CONTROL_FILES = \[([\s\S]*?)\];/.exec(text)?.[1] ?? '';
    const listed = [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect([...CONTROL_FILES].sort()).toEqual([...listed].sort());
    for (const path of listed) expect(isProtectedPath(path ?? '')).toBe(true);
  });

  it('la liste de l’empreinte de Processia (checks) est celle des chemins que l’IA ne peut pas écrire', () => {
    expect([...CHECKED_CONTROL_FILES].sort()).toEqual([...CONTROL_FILES].sort());
    for (const path of CHECKED_CONTROL_FILES)
      expect(pathRefusal(path), path).toBe('PROTECTED_PATH');
    expect(pathRefusal('checks/anything-new.mjs')).toBe('PROTECTED_PATH');
  });

  it('refuse les chemins hors projet, de contrôle ou de verrou', () => {
    expect(pathRefusal('apps/api/src/x.ts')).toBeNull();
    expect(pathRefusal('checks/axe.ts')).toBe('PROTECTED_PATH');
    expect(pathRefusal('pnpm-lock.yaml')).toBe('PROTECTED_PATH');
    expect(pathRefusal('apps/web/tsconfig.json')).toBe('PROTECTED_PATH');
    expect(pathRefusal('../x')).toBe('UNSAFE_PATH');
    expect(pathRefusal('a/../b')).toBe('UNSAFE_PATH');
    expect(pathRefusal('.git/config')).toBe('UNSAFE_PATH');
  });

  it('aucun identifiant de modèle IA en dur dans l’agent ni dans les pipelines de code', () => {
    const files = [
      ...sources(`${root}packages/appgen/src`),
      ...sources(`${root}packages/checks/src`),
      `${root}packages/ai/src/pipelines/code.ts`,
      `${root}packages/ai/src/appgen/schemas.ts`,
      `${root}packages/ai/src/appgen/paths.ts`,
      ...['code.plan', 'code.write', 'code.fix', 'code.review'].map(
        (p) => `${root}packages/ai/prompts/${p}.fr.md`,
      ),
    ];
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(
        /claude-|gpt-|gemini-|opus|sonnet|haiku/i,
      );
    }
  });

  it('le schéma de sortie n’offre aucune commande : seulement des fichiers', async () => {
    const { fileChangeSchema } = await import('@processia/ai');
    const kinds = fileChangeSchema.options.map((o) => o.shape.op.value);
    expect(kinds.sort()).toEqual(['delete', 'replace', 'write']);
    expect(fileChangeSchema.safeParse({ op: 'run', path: 'x', command: 'rm -rf /' }).success).toBe(
      false,
    );
  });

  it('l’estimation est croissante et positive', () => {
    const { model } = smallModel();
    expect(taskCountForModel(model)).toBeGreaterThan(5);
    const e = estimateFirstGeneration(model);
    expect(e.lowEur).toBeGreaterThan(0);
    expect(e.lowEur).toBeLessThanOrEqual(e.expectedEur);
    expect(e.expectedEur).toBeLessThanOrEqual(e.highEur);
    expect(
      e.breakdownEur.plan + e.breakdownEur.write + e.breakdownEur.fix + e.breakdownEur.review,
    ).toBeCloseTo(e.expectedEur, 1);
  });
});
