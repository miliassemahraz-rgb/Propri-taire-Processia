import { fileURLToPath } from 'node:url';
import type { Env } from '@processia/config/env';
import { describe, expect, it } from 'vitest';
import { GenerationService } from './generation.service.js';

const skeleton = fileURLToPath(new URL('../../../../templates/app-skeleton', import.meta.url));

describe('référence des contrôles de Processia', () => {
  it('une lecture en échec n’est pas gardée : l’appel suivant recommence', async () => {
    const env = { APPGEN_SKELETON_DIR: '/inexistant/squelette' } as unknown as Env;
    const nul = null as never;
    const service = new GenerationService(nul, env, nul, nul, nul, nul, nul);
    const read = (): Promise<unknown> =>
      (service as unknown as { checkReference(): Promise<unknown> }).checkReference();
    await expect(read()).rejects.toThrow();
    // Le dossier devient lisible (squelette restauré) : la référence se charge, sans redémarrage.
    (env as { APPGEN_SKELETON_DIR: string }).APPGEN_SKELETON_DIR = skeleton;
    await expect(read()).resolves.toBeDefined();
  });
});
