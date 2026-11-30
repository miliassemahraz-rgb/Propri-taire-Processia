import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, describeError, MASKED, maskText, scrub, stackFrames } from './logger.js';

function capture(): { lines: () => string[]; stream: Writable } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      chunks.push(chunk.toString('utf8'));
      done();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((l) => l.length > 0),
  };
}

describe('journal pino masqué', () => {
  it('masque les champs sensibles, y compris imbriqués', () => {
    const out = capture();
    const log = createLogger({ service: 'test', destination: out.stream });
    log.info({
      missionId: 'm1',
      body: { description: 'Le client Dupont facture à 30 jours' },
      headers: { cookie: '__Host-sid=abcdefghijkl', authorization: 'Bearer abcdefghijklmnop' },
      nested: { apiKey: 'sk-ant-secret-1234567890', durationMs: 12 },
    });
    const text = out.lines().join('\n');
    expect(text).not.toContain('Dupont');
    expect(text).not.toContain('abcdefghijkl');
    expect(text).not.toContain('sk-ant');
    expect(text).toContain('"missionId":"m1"');
    expect(text).toContain('"durationMs":12');
    expect(text).toContain(MASKED);
  });

  it('retire les paramètres des erreurs SQL et les secrets des messages', () => {
    const error = new Error(
      'Failed query: insert into "sources" ("title") values ($1)\nparams: Entretien confidentiel avec Mme Martin',
    );
    expect(describeError(error).message).not.toContain('Martin');
    expect(maskText('connexion postgres://processia:motdepasse@db:5432/x')).not.toContain(
      'motdepasse',
    );
    expect(maskText('Authorization: Bearer abcdefghijklmnopqrstu')).not.toContain('abcdefghij');
    expect(maskText('x'.repeat(1000)).length).toBeLessThan(400);
  });

  it('ne garde que les lignes de pile, jamais le message', () => {
    const frames = stackFrames(
      'Error: secret métier\n    at a (file.ts:1:1)\n    at b (file.ts:2:2)',
    );
    expect(frames).toBe('at a (file.ts:1:1)\nat b (file.ts:2:2)');
  });

  it('scrub traite les tableaux et la profondeur', () => {
    const result = scrub({
      list: [{ text: 'contenu' }, 'ok'],
      deep: { a: { b: { c: { d: 1 } } } },
    });
    expect(JSON.stringify(result)).not.toContain('contenu');
    expect(JSON.stringify(result)).toContain('[tronqué]');
  });
});
