import 'reflect-metadata';
import { Body, Controller, Get, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createLogger } from '@processia/config/logger';
import { Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PinoNestLogger } from './logging/nest-logger.js';
import { configureApp } from './security.js';

@Controller('missions')
class DemoController {
  @Get(':missionId/notes')
  notes(): { ok: true } {
    return { ok: true };
  }
  @Post('echo')
  echo(@Body() body: { text?: string }): { length: number } {
    return { length: body.text?.length ?? 0 };
  }
}

const lines: string[] = [];
const sink = new Writable({
  write(chunk: Buffer, _enc, done) {
    lines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    done();
  },
});

let baseUrl = '';
let close: () => Promise<void>;

beforeAll(async () => {
  const logger = createLogger({ service: 'api', destination: sink });
  const moduleRef = await Test.createTestingModule({ controllers: [DemoController] }).compile();
  const app = moduleRef.createNestApplication({ logger: new PinoNestLogger(logger) });
  configureApp(app, logger);
  await app.listen(0, '127.0.0.1');
  baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  close = () => app.close();
});
afterAll(async () => {
  await close();
});

describe('en-têtes de sécurité de l’API', () => {
  it('pose les en-têtes helmet et une CSP sans source', async () => {
    const res = await fetch(`${baseUrl}/missions/m1/notes`);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('strict-transport-security')).toContain('max-age=');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-frame-options')).not.toBeNull();
    expect(res.headers.get('x-powered-by')).toBeNull();
  });
});

describe('journal d’accès masqué', () => {
  it('journalise le gabarit de la route, jamais le corps, la requête ni les cookies', async () => {
    lines.length = 0;
    await fetch(`${baseUrl}/missions/echo?q=terme-recherche-secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: '__Host-sid=jeton-de-session-123456' },
      body: JSON.stringify({ text: 'Le directeur financier Dupont valide les écarts' }),
    });
    await fetch(`${baseUrl}/missions/0b1f/notes`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const all = lines.join('\n');
    expect(all).toContain('"route":"/missions/echo"');
    expect(all).toContain('"route":"/missions/:missionId/notes"');
    expect(all).toContain('"status":200');
    expect(all).not.toContain('Dupont');
    expect(all).not.toContain('terme-recherche-secret');
    expect(all).not.toContain('jeton-de-session');
    // L'identifiant de mission du gabarit est journalisé pour relier les lignes d'une mission.
    expect(all).toContain('"missionId":"0b1f"');
  });
});
