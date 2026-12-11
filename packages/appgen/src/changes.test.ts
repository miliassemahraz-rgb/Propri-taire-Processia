import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitWorkspace, WorkspaceError } from './workspace.js';

const open: GitWorkspace[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()?.dispose();
});

async function tinySkeleton(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'appgen-skel-'));
  await mkdir(join(dir, 'checks'), { recursive: true });
  await mkdir(join(dir, 'node_modules/x'), { recursive: true });
  await writeFile(join(dir, 'checks/rules.mjs'), 'export default [];\n');
  await writeFile(join(dir, 'package.json'), '{"name":"x"}\n');
  await writeFile(join(dir, 'a.txt'), 'un\ndeux\n');
  await writeFile(join(dir, 'node_modules/x/i.js'), 'ignoré');
  return dir;
}

async function workspace(branch = 'gen/v1', bundle?: Uint8Array, baseBranch?: string) {
  const ws = await GitWorkspace.open({
    branch,
    skeletonDir: await tinySkeleton(),
    ...(bundle === undefined ? {} : { bundle }),
    ...(baseBranch === undefined ? {} : { baseBranch }),
  });
  open.push(ws);
  return ws;
}

describe('espace de travail Git', () => {
  it('une première génération copie le squelette (sans node_modules) en un commit', async () => {
    const ws = await workspace();
    expect(await ws.files()).toEqual(['a.txt', 'checks/rules.mjs', 'package.json']);
    expect(await ws.head()).toMatch(/^[0-9a-f]{40}$/);
  });

  it('applique écritures, remplacements et suppressions, un commit par tâche', async () => {
    const ws = await workspace();
    await ws.apply([
      { op: 'write', path: 'apps/api/src/x.ts', content: 'export const x = 1;\n' },
      { op: 'replace', path: 'a.txt', search: 'deux', replacement: 'trois' },
    ]);
    const first = await ws.commit('T01');
    expect(first).toMatch(/^[0-9a-f]{40}$/);
    expect(await ws.read('a.txt')).toBe('un\ntrois\n');
    await ws.apply([{ op: 'delete', path: 'apps/api/src/x.ts' }]);
    expect(await ws.commit('T02')).not.toBe(first);
    expect(await ws.commit('rien')).toBeNull();
  });

  it('refuse les fichiers de contrôle, les chemins hors projet et les remplacements ambigus', async () => {
    const ws = await workspace();
    const code = async (changes: Parameters<GitWorkspace['apply']>[0]): Promise<string> =>
      ws.apply(changes).then(
        () => 'ok',
        (e: unknown) => (e as WorkspaceError).code,
      );
    expect(await code([{ op: 'write', path: 'checks/rules.mjs', content: '' }])).toBe(
      'PROTECTED_PATH',
    );
    expect(await code([{ op: 'write', path: 'package.json', content: '{}' }])).toBe(
      'PROTECTED_PATH',
    );
    expect(await code([{ op: 'write', path: '../evil.ts', content: '' }])).toBe('UNSAFE_PATH');
    expect(await code([{ op: 'write', path: '/etc/passwd', content: '' }])).toBe('UNSAFE_PATH');
    expect(await code([{ op: 'replace', path: 'a.txt', search: 'zzz', replacement: '' }])).toBe(
      'REPLACE_NOT_FOUND',
    );
    await ws.apply([{ op: 'write', path: 'b.txt', content: 'x x\n' }]);
    expect(await code([{ op: 'replace', path: 'b.txt', search: 'x', replacement: 'y' }])).toBe(
      'REPLACE_AMBIGUOUS',
    );
    expect(await ws.read('checks/rules.mjs')).toBe('export default [];\n');
  });

  it('un refus n’applique rien (tout ou rien)', async () => {
    const ws = await workspace();
    await expect(
      ws.apply([
        { op: 'write', path: 'ok.txt', content: 'ok' },
        { op: 'write', path: 'checks/x.mjs', content: 'non' },
      ]),
    ).rejects.toBeInstanceOf(WorkspaceError);
    expect(await ws.exists('ok.txt')).toBe(false);
  });

  it('le bundle se recharge ; une version suivante part de la branche précédente', async () => {
    const ws = await workspace('gen/v1');
    await ws.apply([{ op: 'write', path: 'v1.txt', content: 'un' }]);
    await ws.commit('v1');
    const bundle = await ws.bundle();
    const next = await workspace('gen/v2', bundle, 'gen/v1');
    expect(await next.read('v1.txt')).toBe('un');
    await next.apply([{ op: 'write', path: 'v2.txt', content: 'deux' }]);
    await next.commit('v2');
    const again = await workspace('gen/v1', await next.bundle());
    expect(await again.exists('v2.txt')).toBe(false);
    expect(await again.exists('v1.txt')).toBe(true);
    expect((await next.branches()).sort()).toEqual(['gen/v1', 'gen/v2']);
  });

  it('archive la révision à la racine du projet', async () => {
    const ws = await workspace();
    const archive = await ws.archive();
    expect(archive.subarray(0, 2).toString('hex')).toBe('1f8b');
    expect(archive.byteLength).toBeGreaterThan(100);
  });
});
