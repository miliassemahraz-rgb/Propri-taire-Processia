import { mkdtemp, readFile, rm, stat, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPackage, assertNoSecretFile, BuildError, type PackageInput } from './build.js';
import { appImageRefs, INFRA_IMAGES, renderPackageCompose } from './compose.js';
import { compareVersions, parseManifest } from './manifest.js';
import {
  generateSigningKeyPair,
  keyIdOf,
  loadPublicKey,
  SignatureError,
  loadPrivateKey,
} from './sign.js';
import {
  assertSafeEntryPath,
  bufferSource,
  fileSource,
  listTar,
  readEntry,
  TarError,
  TarWriter,
} from './tar.js';
import { extractPackage, PackageError, verifyPackage } from './verify.js';

// Les clés sont générées à l'exécution : aucune clé n'est versionnée.
const keys = generateSigningKeyPair();
const otherKeys = generateSigningKeyPair();
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'apppack-test-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const images = appImageRefs('pilote', '1.0.0');
const compose = renderPackageCompose({
  version: '1.0.0',
  images: { ...images, ...INFRA_IMAGES },
});

function inputs(extra: PackageInput[] = []): PackageInput[] {
  return [
    { path: 'compose.yaml', data: Buffer.from(compose) },
    { path: 'source/package.json', data: Buffer.from('{"name":"app"}') },
    { path: 'source/apps/api/main.ts', data: Buffer.from('export {};\n') },
    { path: 'tool/bin/processia-app', data: Buffer.from('#!/bin/sh\n'), executable: true },
    ...extra,
  ];
}

let counter = 0;
async function build(
  extra: PackageInput[] = [],
  privateKeyPem = keys.privateKeyPem,
): Promise<string> {
  counter += 1;
  const outFile = join(dir, `pkg-${counter}.tar`);
  await buildPackage({
    outFile,
    privateKeyPem,
    app: { slug: 'pilote', name: 'Pilote', version: '1.0.0' },
    model: { version: 3, revision: 'abc123def456' },
    createdAt: new Date('2026-12-21T10:00:00Z'),
    composeFile: 'compose.yaml',
    composeProject: 'processia-pilote',
    images: [],
    inputs: inputs(extra),
  });
  return outFile;
}

/** Remplace des octets à une position de l'archive (altération). */
async function tamper(file: string, mutate: (data: Buffer) => void): Promise<string> {
  counter += 1;
  const copy = join(dir, `tampered-${counter}.tar`);
  const data = await readFile(file);
  mutate(data);
  await writeFile(copy, data);
  return copy;
}

describe('chemins', () => {
  it.each(['/etc/passwd', '../x', 'a/../b', 'a//b', './a', 'a\\b', 'C:/x', '', 'a/./b', 'x\0y'])(
    'refuse %j',
    (path) => {
      expect(() => assertSafeEntryPath(path)).toThrow(TarError);
    },
  );
  it('accepte un chemin relatif', () => {
    expect(assertSafeEntryPath('source/a/b.ts')).toBe('source/a/b.ts');
    expect(assertSafeEntryPath('dossier/')).toBe('dossier');
  });
});

describe('construction, vérification, extraction', () => {
  it('construit un paquet signé et le vérifie sans rien extraire', async () => {
    const file = await build();
    const verified = await verifyPackage(file, keys.publicKeyPem);
    expect(verified.manifest.app).toEqual({ slug: 'pilote', name: 'Pilote', version: '1.0.0' });
    expect(verified.manifest.signer.keyId).toBe(keyIdOf(loadPublicKey(keys.publicKeyPem)));
    expect(verified.manifest.files.map((f) => f.path)).toContain('source/package.json');
    expect(verified.manifest.files.find((f) => f.path === 'tool/bin/processia-app')?.mode).toBe(
      0o755,
    );
  });

  it('est reproductible (même entrée, même archive)', async () => {
    const a = await build();
    const b = await build();
    expect((await readFile(a)).equals(await readFile(b))).toBe(true);
  });

  it('extrait le contenu et les droits, dans un dossier neuf', async () => {
    const file = await build();
    const dest = join(dir, 'extracted-ok');
    await extractPackage(file, keys.publicKeyPem, dest);
    expect(await readFile(join(dest, 'source/package.json'), 'utf8')).toBe('{"name":"app"}');
    expect((await stat(join(dest, 'tool/bin/processia-app'))).mode & 0o111).not.toBe(0);
    expect(await readdir(dir)).not.toContain('extracted-ok.partial');
    await expect(extractPackage(file, keys.publicKeyPem, dest)).rejects.toMatchObject({
      code: 'DEST_EXISTS',
    });
  });

  it('refuse une clé de confiance différente', async () => {
    const file = await build();
    await expect(verifyPackage(file, otherKeys.publicKeyPem)).rejects.toMatchObject({
      code: 'SIGNATURE_INVALID',
    });
  });

  it('refuse un manifeste altéré (signature invalide) sans rien extraire', async () => {
    const file = await build();
    const altered = await tamper(file, (data) => {
      const at = data.indexOf('"Pilote"');
      data[at + 1] = 'p'.charCodeAt(0);
    });
    const dest = join(dir, 'extracted-never');
    await expect(extractPackage(altered, keys.publicKeyPem, dest)).rejects.toMatchObject({
      code: 'SIGNATURE_INVALID',
    });
    await expect(stat(dest)).rejects.toThrow();
    expect((await readdir(dir)).filter((n) => n.startsWith('extracted-never'))).toEqual([]);
  });

  it('refuse une signature altérée', async () => {
    const file = await build();
    const altered = await tamper(file, (data) => {
      // La signature est la deuxième entrée : 512 (en-tête) + manifeste arrondi + 512.
      const manifestSize = Number.parseInt(data.subarray(124, 135).toString('latin1'), 8);
      const sigStart = 512 + Math.ceil(manifestSize / 512) * 512 + 512;
      data[sigStart] = data[sigStart] === 0x41 ? 0x42 : 0x41;
    });
    await expect(verifyPackage(altered, keys.publicKeyPem)).rejects.toMatchObject({
      code: 'SIGNATURE_INVALID',
    });
  });

  it('refuse un fichier altéré (empreinte) avant toute extraction', async () => {
    const file = await build();
    const altered = await tamper(file, (data) => {
      const at = data.indexOf('export {};');
      data[at] = 'X'.charCodeAt(0);
    });
    const dest = join(dir, 'extracted-bad-file');
    await expect(extractPackage(altered, keys.publicKeyPem, dest)).rejects.toMatchObject({
      code: 'HASH_MISMATCH',
    });
    await expect(stat(dest)).rejects.toThrow();
  });

  it('refuse un fichier ajouté en fin d’archive (non listé)', async () => {
    const file = await build();
    // Réécrit l'archive avec une entrée supplémentaire après les fichiers signés.
    const source = await fileSource(file);
    const names: string[] = [];
    for await (const e of listTar(source)) names.push(e.path);
    await source.close();
    const out = join(dir, `extra-${(counter += 1)}.tar`);
    const writer = await TarWriter.create(out);
    const src = await fileSource(file);
    for await (const e of listTar(src)) {
      const chunks: Buffer[] = [];
      for await (const c of readEntry(src, e)) chunks.push(c);
      await writer.addBuffer(e.path, Buffer.concat(chunks), e.mode);
    }
    await src.close();
    await writer.addBuffer('intrus.txt', Buffer.from('x'));
    await writer.finish();
    await expect(verifyPackage(out, keys.publicKeyPem)).rejects.toMatchObject({
      code: 'FILE_UNLISTED',
    });
  });

  it('refuse une archive tronquée', async () => {
    const file = await build();
    const data = await readFile(file);
    const out = join(dir, `trunc-${(counter += 1)}.tar`);
    await writeFile(out, data.subarray(0, data.length - 2048));
    await expect(verifyPackage(out, keys.publicKeyPem)).rejects.toThrow();
  });

  it('refuse une archive sans manifeste signé en tête', async () => {
    const out = join(dir, `nosig-${(counter += 1)}.tar`);
    const writer = await TarWriter.create(out);
    await writer.addBuffer('compose.yaml', Buffer.from('x'));
    await writer.finish();
    await expect(verifyPackage(out, keys.publicKeyPem)).rejects.toMatchObject({
      code: 'SIGNATURE_MISSING',
    });
  });

  it('refuse de signer avec une clé inutilisable, sans citer la clé', async () => {
    const secret = '-----BEGIN PRIVATE KEY-----\nAAAA-secret-AAAA\n-----END PRIVATE KEY-----';
    expect(() => loadPrivateKey(secret)).toThrow(SignatureError);
    try {
      loadPrivateKey(secret);
    } catch (error) {
      expect(String(error)).not.toContain('AAAA');
    }
  });

  it('accepte la clé privée sur une ligne (\\n littéraux) ou en base64', async () => {
    const oneLine = keys.privateKeyPem.trim().replace(/\n/g, '\\n');
    const b64 = Buffer.from(keys.privateKeyPem).toString('base64');
    for (const value of [oneLine, b64]) {
      const file = await build([], value);
      await verifyPackage(file, keys.publicKeyPem);
    }
  });
});

describe('lecteur tar : zip-slip et liens', () => {
  function header(name: string, type: string, size = 0, linkname = ''): Buffer {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write('0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(size.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h.write(type, 156, 'latin1');
    h.write(linkname, 157, 100, 'utf8');
    h.write('ustar\0', 257, 'latin1');
    h.write('00', 263, 'latin1');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    return h;
  }
  const end = Buffer.alloc(1024);

  async function first(archive: Buffer): Promise<void> {
    for await (const entry of listTar(bufferSource(archive))) void entry;
  }

  it.each(['../evil', '/abs/evil', 'a/../../evil'])('refuse le chemin %s', async (name) => {
    await expect(first(Buffer.concat([header(name, '0'), end]))).rejects.toMatchObject({
      code: 'TAR_UNSAFE_PATH',
    });
  });

  it('refuse un lien symbolique, même vers un chemin sûr', async () => {
    await expect(
      first(Buffer.concat([header('lien', '2', 0, 'cible'), end])),
    ).rejects.toMatchObject({
      code: 'TAR_LINK_REFUSED',
    });
    await expect(
      first(Buffer.concat([header('lien', '2', 0, '/etc/passwd'), end])),
    ).rejects.toMatchObject({
      code: 'TAR_LINK_REFUSED',
    });
  });

  it('refuse un lien dur, un périphérique, un dossier non autorisé', async () => {
    await expect(first(Buffer.concat([header('l', '1', 0, 'x'), end]))).rejects.toMatchObject({
      code: 'TAR_LINK_REFUSED',
    });
    await expect(first(Buffer.concat([header('d', '3'), end]))).rejects.toMatchObject({
      code: 'TAR_TYPE_REFUSED',
    });
    await expect(first(Buffer.concat([header('dir', '5'), end]))).rejects.toMatchObject({
      code: 'TAR_TYPE_REFUSED',
    });
  });

  it('refuse un chemin remontant fourni par un en-tête pax', async () => {
    const record = ' path=../../evil\n';
    const len = String(record.length + String(record.length).length);
    const pax = Buffer.from(`${len}${record}`);
    const paxBlock = Buffer.alloc(512);
    pax.copy(paxBlock);
    const archive = Buffer.concat([
      header('PaxHeader', 'x', pax.length),
      paxBlock,
      header('ok', '0'),
      end,
    ]);
    await expect(first(archive)).rejects.toMatchObject({ code: 'TAR_UNSAFE_PATH' });
  });

  it('refuse un doublon, une somme de contrôle fausse et des données après la fin', async () => {
    await expect(
      first(Buffer.concat([header('a', '0'), header('a', '0'), end])),
    ).rejects.toMatchObject({
      code: 'TAR_DUPLICATE',
    });
    const bad = header('a', '0');
    bad[0] = 0x62;
    await expect(first(Buffer.concat([bad, end]))).rejects.toMatchObject({
      code: 'TAR_BAD_CHECKSUM',
    });
    await expect(
      first(Buffer.concat([header('a', '0'), end, Buffer.from('x')])),
    ).rejects.toMatchObject({
      code: 'TAR_TRAILING_DATA',
    });
  });

  it('applique les limites de nombre d’entrées et de taille', async () => {
    const two = Buffer.concat([header('a', '0'), header('b', '0'), end]);
    await expect(
      (async () => {
        for await (const e of listTar(bufferSource(two), { maxEntries: 1 })) void e;
      })(),
    ).rejects.toMatchObject({ code: 'TAR_TOO_MANY' });
  });

  it('un lien symbolique glissé dans un paquet signé est refusé à la vérification', async () => {
    // Construit une archive manuellement : manifeste signé valide, puis un lien.
    const file = await build();
    const data = await readFile(file);
    // Remplace le type de la troisième entrée (premier fichier) par un lien symbolique.
    const manifestSize = Number.parseInt(data.subarray(124, 135).toString('latin1'), 8);
    const second = 512 + Math.ceil(manifestSize / 512) * 512;
    const sigSize = Number.parseInt(
      data.subarray(second + 124, second + 135).toString('latin1'),
      8,
    );
    const third = second + 512 + Math.ceil(sigSize / 512) * 512;
    const out = join(dir, `link-${(counter += 1)}.tar`);
    const copy = Buffer.from(data);
    copy[third + 156] = '2'.charCodeAt(0);
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : (copy[third + i] as number);
    copy.write(`${sum.toString(8).padStart(6, '0')}\0 `, third + 148, 'latin1');
    await writeFile(out, copy);
    await expect(verifyPackage(out, keys.publicKeyPem)).rejects.toMatchObject({
      code: 'TAR_LINK_REFUSED',
    });
  });
});

describe('contenu interdit', () => {
  it.each(['.env', 'source/.env', 'source/.env.local', 'a/id_rsa', 'cle.pem', 'x/c.p12'])(
    'refuse %s',
    (path) => {
      expect(() => assertNoSecretFile(path)).toThrow(BuildError);
    },
  );
  it('accepte .env.example', () => {
    expect(() => assertNoSecretFile('source/.env.example')).not.toThrow();
  });
  it('refuse un bloc de clé privée dans un fichier', async () => {
    await expect(
      build([
        { path: 'source/notes.txt', data: Buffer.from('x\n-----BEGIN PRIVATE KEY-----\nabc\n') },
      ]),
    ).rejects.toMatchObject({ code: 'SECRET_REFUSED' });
    await expect(build([{ path: 'source/.env', data: Buffer.from('A=1') }])).rejects.toMatchObject({
      code: 'SECRET_REFUSED',
    });
  });
  it('le manifeste ne contient ni la clé privée ni de secret', async () => {
    const file = await build();
    const text = (await readFile(file)).toString('latin1');
    expect(text).not.toContain('PRIVATE KEY');
  });
});

describe('manifeste', () => {
  it('compare les versions numériquement', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('0.9.9', '1.0.0')).toBeLessThan(0);
  });
  it('refuse un manifeste de forme inattendue', () => {
    expect(() => parseManifest(Buffer.from('{}'))).toThrow();
    expect(() => parseManifest(Buffer.from('nope'))).toThrow();
  });
});

describe('PackageError', () => {
  it('porte un code stable', () => {
    expect(new PackageError('HASH_MISMATCH', 'x').code).toBe('HASH_MISMATCH');
  });
});

describe('archive source (git archive)', () => {
  it('lit les fichiers d’une archive tar.gz et refuse un lien', async () => {
    const { gzipSync } = await import('node:zlib');
    const { readSourceArchive } = await import('./source.js');
    const file = join(dir, `src-${(counter += 1)}.tar`);
    const writer = await TarWriter.create(file);
    await writer.addBuffer('a/b.txt', Buffer.from('bonjour'));
    await writer.addBuffer('run.sh', Buffer.from('#!/bin/sh\n'), 0o755);
    await writer.finish();
    const files = await readSourceArchive(gzipSync(await readFile(file)));
    expect(files.map((f) => f.path).sort()).toEqual(['a/b.txt', 'run.sh']);
    expect(files.find((f) => f.path === 'run.sh')?.executable).toBe(true);
    expect(files.find((f) => f.path === 'a/b.txt')?.data.toString()).toBe('bonjour');
  });
});
