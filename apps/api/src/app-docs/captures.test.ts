import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totpCode } from './capture.js';
import { CAPTURE_MAX_BYTES, purgeCaptures, readCaptures, scanCaptures } from './captures.js';

const MISSION = '0190b0a0-0000-7000-8000-000000000001';
const REVISION = 'abcdef0123456789';
const PNG = Buffer.from('89504e470d0a1a0a00', 'hex');
let root = '';

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'wp40-captures-'));
  const dir = join(root, MISSION, REVISION.slice(0, 12), 'chef');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SCR-01.png'), PNG);
  await writeFile(join(dir, 'SCR-02.png'), 'pas une image');
  await writeFile(join(dir, 'SCR-03.png'), Buffer.concat([PNG, Buffer.alloc(CAPTURE_MAX_BYTES)]));
  await writeFile(join(dir, 'autre.png'), PNG);
  await symlink(join(dir, 'SCR-01.png'), join(dir, 'SCR-04.png'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('captures déposées pour la documentation', () => {
  it('ne reprend que des images PNG nommées par un code d’écran, de la bonne révision', async () => {
    expect([...(await readCaptures(root, MISSION, REVISION)).keys()]).toEqual(['chef/SCR-01']);
    expect((await readCaptures(root, MISSION, '999999999999')).size).toBe(0);
    expect((await readCaptures(undefined, MISSION, REVISION)).size).toBe(0);
    expect((await readCaptures(root, '../..', REVISION)).size).toBe(0);
  });

  it('s’inventorie sans lire les images, avec une empreinte par fichier', async () => {
    const scan = await scanCaptures(root, MISSION, REVISION);
    expect([...scan.keys()]).toEqual(['chef/SCR-01']);
    const fingerprint = scan.get('chef/SCR-01');
    expect(fingerprint).toMatch(/^\d+:\d+(\.\d+)?$/);
    const read = await readCaptures(root, MISSION, REVISION);
    expect(read.get('chef/SCR-01')?.fingerprint).toBe(fingerprint);
    expect(read.get('chef/SCR-01')?.data.equals(PNG)).toBe(true);
  });

  it('se purge avec la mission, sans jamais sortir du dossier racine', async () => {
    const other = '0190b0a0-0000-7000-8000-000000000002';
    await mkdir(join(root, other, 'abc', 'chef'), { recursive: true });
    await writeFile(join(root, other, 'abc', 'chef', 'SCR-01.png'), PNG);
    for (const unsafe of ['..', '.', '', `${other}/..`, '../..']) {
      expect(await purgeCaptures(root, unsafe), unsafe).toBe(0);
    }
    expect(await purgeCaptures(root, other)).toBe(1);
    expect(await readdir(root)).toEqual([MISSION]);
    expect(await purgeCaptures(root, other)).toBe(0);
    expect(await purgeCaptures(undefined, MISSION)).toBe(0);
  });

  it('calcule le code TOTP de la RFC 6238', () => {
    // Secret « 12345678901234567890 » en base32, à T = 59 s.
    expect(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082');
  });
});
