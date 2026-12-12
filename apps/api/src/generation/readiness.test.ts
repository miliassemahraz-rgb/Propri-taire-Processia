import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertGenerationReady, GenerationNotReadyError } from './readiness.js';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const SKELETON = resolve(ROOT, 'templates/app-skeleton');

describe('worker de génération : prérequis au démarrage', () => {
  it('accepte un squelette présent et git disponible', async () => {
    await expect(
      assertGenerationReady(SKELETON, async () => 'git version'),
    ).resolves.toBeUndefined();
  });

  it('échoue clairement quand le squelette manque', async () => {
    await expect(
      assertGenerationReady('/dossier/inexistant', async () => 'git version'),
    ).rejects.toThrowError(/Squelette.*APPGEN_SKELETON_DIR/);
  });

  it('échoue clairement quand git manque', async () => {
    const failure: unknown = await assertGenerationReady(SKELETON, async () => {
      throw new Error('ENOENT');
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(GenerationNotReadyError);
    expect(String(failure)).toMatch(/git/);
  });

  it('l’image du worker embarque le squelette, git et la variable', () => {
    const dockerfile = readFileSync(resolve(ROOT, 'Dockerfile'), 'utf8');
    const worker = dockerfile.slice(dockerfile.indexOf('AS worker'));
    expect(worker).toMatch(/apt-get install[^\n]*\bgit\b/);
    expect(worker).toMatch(/templates\/app-skeleton/);
    expect(worker).toMatch(/ENV APPGEN_SKELETON_DIR=\/app\/templates\/app-skeleton/);
  });
});
