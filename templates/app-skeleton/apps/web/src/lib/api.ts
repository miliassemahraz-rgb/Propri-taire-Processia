import { tDynamic } from '../i18n';

/** Erreur renvoyée par l'API : statut HTTP et code stable (`INVALID_CREDENTIALS`…). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(code);
    this.name = 'ApiError';
  }
}

let csrfToken = '';

/** Jeton CSRF de la session en cours (renvoyé par la connexion et par `/auth/me`). */
export function setCsrfToken(token: string): void {
  csrfToken = token;
}

export interface ApiOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
}

/** Appel de l'API par le même domaine (`/api`, réécrit vers l'API). */
export async function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (csrfToken !== '') headers['x-csrf-token'] = csrfToken;
  let body: BodyInit | undefined;
  if (options.body instanceof FormData) body = options.body;
  else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`/api${path}`, {
    method,
    headers,
    body,
    credentials: 'same-origin',
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  let parsed: unknown = {};
  try {
    parsed = text === '' ? {} : JSON.parse(text);
  } catch {
    parsed = {};
  }
  if (!response.ok) {
    const error = parsed as { code?: string; details?: Record<string, unknown> };
    throw new ApiError(response.status, error.code ?? 'UNKNOWN', error.details);
  }
  const result = parsed as { csrfToken?: unknown };
  if (typeof result.csrfToken === 'string') setCsrfToken(result.csrfToken);
  return parsed as T;
}

/** Message en français pour une erreur quelconque (jamais le texte brut du serveur). */
export function errorText(error: unknown): string {
  const code = error instanceof ApiError ? error.code : 'UNKNOWN';
  return tDynamic('errors', code, 'errors.UNKNOWN');
}
