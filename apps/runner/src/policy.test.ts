import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HeadTailBuffer } from './docker/cli.js';
import { resolveLimits, DEFAULT_LIMITS, MAX_LIMITS } from './config.js';

/**
 * Règles de CLAUDE.md appliquées au runner : pas de route HTTP (donc rien à déclarer par
 * `@Can`), journaux par pino seulement, aucun identifiant de modèle IA, aucun secret.
 */

const SRC = fileURLToPath(new URL('.', import.meta.url));

function sources(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'testing' ? [] : sources(path);
    return entry.name.endsWith('.ts') && !entry.name.includes('.test.') ? [path] : [];
  });
}

describe('runner : règles de CLAUDE.md', () => {
  const files = sources().map((path) => ({ path, text: readFileSync(path, 'utf8') }));

  it('n’écoute aucun port (seul le miroir, lancé dans son conteneur, a un serveur)', () => {
    const listeners = files.filter(({ text }) => /\.listen\(|createServer\(/.test(text));
    expect(listeners.map(({ path }) => path.split('/').pop())).toEqual([
      'environments.ts',
      'mirror.ts',
    ]);
    // `environments.ts` n'ouvre un serveur que pour tester qu'un port est libre.
    expect(files.find(({ path }) => path.endsWith('environments.ts'))?.text).toContain(
      'portAvailable',
    );
    expect(files.some(({ text }) => /@nestjs|express|fastify/.test(text))).toBe(false);
  });

  it('ne journalise que par pino : aucun console.* hors point d’entrée', () => {
    const offenders = files.filter(
      ({ path, text }) =>
        !path.endsWith('main.ts') && /console\.(log|info|warn|error|debug)/.test(text),
    );
    expect(offenders.map(({ path }) => path)).toEqual([]);
  });

  it('n’écrit aucun identifiant de modèle IA ni secret', () => {
    for (const { path, text } of files) {
      expect(text, path).not.toMatch(/claude-(?:opus|sonnet|haiku)|gpt-\d|sk-[A-Za-z0-9]{10}/);
    }
  });
});

describe('limites', () => {
  it('prend les défauts, puis plafonne', () => {
    expect(resolveLimits(undefined)).toEqual(DEFAULT_LIMITS);
    expect(resolveLimits({ memoryMb: 100, cpus: 0.5 })).toMatchObject({
      memoryMb: 100,
      cpus: 0.5,
      pids: 512,
    });
    expect(
      resolveLimits({
        memoryMb: 16_384,
        cpus: 16,
        diskMb: 16_384,
        pids: 8192,
        taskTimeoutSeconds: 7200,
      }),
    ).toEqual(MAX_LIMITS);
  });
});

describe('capture des sorties', () => {
  it('garde le début et la fin d’une sortie trop longue', () => {
    const buffer = new HeadTailBuffer(10, 10);
    buffer.push(Buffer.from('DEBUT-----'));
    for (let i = 0; i < 50; i += 1) buffer.push(Buffer.from(`milieu${String(i)}`));
    buffer.push(Buffer.from('-----FIN'));
    const text = buffer.toString();
    expect(buffer.truncated).toBe(true);
    expect(text.startsWith('DEBUT-----')).toBe(true);
    expect(text.endsWith('-----FIN')).toBe(true);
    expect(text).toContain('sortie tronquée');
    expect(text).not.toContain('milieu0');
  });

  it('ne tronque pas une sortie courte', () => {
    const buffer = new HeadTailBuffer(100, 100);
    buffer.push(Buffer.from('court'));
    expect(buffer.truncated).toBe(false);
    expect(buffer.toString()).toBe('court');
  });
});
