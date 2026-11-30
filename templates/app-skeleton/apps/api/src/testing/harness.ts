import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AppModule } from '../app.module.js';
import { totpCode } from '../auth/totp.js';
import { bootstrap } from '../bootstrap.js';
import { loadEnv } from '../config/env.js';
import { configureApp } from '../security.js';

/** Outils des tests d'intégration : base remise à zéro, API réelle sur un port libre, client HTTP. */
export interface Harness {
  baseUrl: string;
  pool: pg.Pool;
  close: () => Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  const env = loadEnv();
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await bootstrap(pool);
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  configureApp(app, 5000);
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    pool,
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

export interface Response<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

/** Secrets TOTP enrôlés pendant les tests, par courriel. */
const enrolled = new Map<string, string>();

/** Client HTTP avec jar de cookies et jeton CSRF, comme le navigateur. */
export class Client {
  private cookie = '';
  csrf = '';

  constructor(private readonly baseUrl: string) {}

  async request<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response<T>> {
    const headers: Record<string, string> = {};
    if (this.cookie !== '') headers['cookie'] = this.cookie;
    if (this.csrf !== '') headers['x-csrf-token'] = this.csrf;
    let payload: string | FormData | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const response = await fetch(`${this.baseUrl}${path}`, { method, headers, body: payload });
    const setCookie = response.headers.getSetCookie();
    for (const entry of setCookie) {
      const pair = entry.split(';')[0] ?? '';
      if (pair.startsWith('sid=')) this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text === '' ? {} : JSON.parse(text);
    } catch {
      /* corps non JSON (téléchargement) */
    }
    const result = parsed as { csrfToken?: string };
    if (typeof result.csrfToken === 'string') this.csrf = result.csrfToken;
    return { status: response.status, body: parsed as T, headers: response.headers };
  }

  get = <T = Record<string, unknown>>(path: string) => this.request<T>('GET', path);
  post = <T = Record<string, unknown>>(path: string, body?: unknown) =>
    this.request<T>('POST', path, body);
  patch = <T = Record<string, unknown>>(path: string, body?: unknown) =>
    this.request<T>('PATCH', path, body);
  put = <T = Record<string, unknown>>(path: string, body?: unknown) =>
    this.request<T>('PUT', path, body);
  delete = <T = Record<string, unknown>>(path: string) => this.request<T>('DELETE', path);

  /** Connexion complète d'un collaborateur : mot de passe, enrôlement ou vérification du TOTP. */
  async loginInternal(email: string, password: string, secret?: string): Promise<string> {
    const login = await this.post<{ stage: string }>('/auth/login', { email, password });
    if (login.status !== 200) throw new Error(`Connexion refusée (${login.status})`);
    let totpSecret = secret ?? enrolled.get(email) ?? '';
    if (login.body.stage === 'totp_enrol') {
      const enrol = await this.post<{ secret: string }>('/auth/totp/enrol');
      totpSecret = enrol.body.secret;
      enrolled.set(email, totpSecret);
      const confirm = await this.post('/auth/totp/enrol/confirm', {
        code: totpCode(totpSecret, Date.now()),
      });
      if (confirm.status !== 200) throw new Error('Enrôlement refusé');
    } else if (login.body.stage === 'totp_verify') {
      const verify = await this.post('/auth/totp/verify', {
        code: totpCode(totpSecret, Date.now()),
      });
      if (verify.status !== 200) throw new Error('Code refusé');
    }
    return totpSecret;
  }

  async loginExternal(email: string, password: string): Promise<void> {
    const login = await this.post<{ stage: string }>('/auth/login', { email, password });
    if (login.status !== 200 || login.body.stage !== 'full')
      throw new Error('Connexion externe refusée');
  }
}
