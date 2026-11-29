import pino, { type DestinationStream, type Logger } from 'pino';

/** Valeur de remplacement d'un champ masqué. */
export const MASKED = '[masqué]';

/**
 * Noms de champs dont la valeur n'est jamais journalisée : secrets, jetons, courriels, contenus
 * saisis ou produits (texte, description, instruction, réponse de l'IA, instantané du modèle).
 * Les journaux ne portent que des identifiants, des codes et des durées (ADR 0032).
 */
const SENSITIVE_KEY =
  /^(password|passwd|pwd|secret|token|authorization|cookie|set-cookie|csrf.*|session.*|api[-_]?key|apikey|key|master[-_]?key|body|content|text|snapshot|description|instruction|prompt|response|request|payload|answer|comment|email|totp.*|recovery.*|state|chunks?|messages?)$/i;

const MAX_DEPTH = 4;
const MAX_STRING = 300;

/**
 * Masque, dans un texte libre, ce qui ressemble à un secret ou à un contenu : paramètres d'une
 * requête SQL échouée (qui contiennent le texte de la mission), jetons, clés d'API, mots de passe
 * d'une URL de connexion, cookies. Le texte est ensuite tronqué.
 */
export function maskText(input: string, max = MAX_STRING): string {
  let text = input;
  // Les erreurs de Drizzle et de pg répètent la requête et ses paramètres : on coupe avant eux.
  text = text.replace(/\n?\s*params:[\s\S]*$/i, ' params: ' + MASKED);
  text = text.replace(
    /(postgres(?:ql)?|https?|amqp|redis):\/\/([^:/\s@]+):([^@\s]+)@/gi,
    '$1://$2:' + MASKED + '@',
  );
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 ' + MASKED);
  text = text.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, MASKED);
  text = text.replace(
    /(__Host-sid|sid|session|csrf)[=:]\s*[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1=' + MASKED,
  );
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Réduit une erreur à ce qui peut être journalisé : type, code, message masqué. */
export function describeError(error: unknown): { name: string; code?: string; message: string } {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    // `cause` de Drizzle : l'erreur de pg porte le code SQLSTATE utile.
    const causeCode = (error as { cause?: { code?: unknown } }).cause?.code;
    const found =
      typeof code === 'string' ? code : typeof causeCode === 'string' ? causeCode : undefined;
    return {
      name: error.name,
      ...(found === undefined ? {} : { code: found }),
      message: maskText(error.message),
    };
  }
  return { name: 'NonError', message: maskText(String(error)) };
}

/** Garde seulement les lignes `at …` d'une pile : le premier message (et son contenu) est omis. */
export function stackFrames(stack: string | undefined): string | undefined {
  if (stack === undefined) return undefined;
  const frames = stack
    .split('\n')
    .filter((line) => /^\s+at\s/.test(line))
    .slice(0, 8)
    .map((line) => line.trim());
  return frames.length === 0 ? undefined : frames.join('\n');
}

/** Copie profonde d'un objet à journaliser, sans les champs sensibles. */
export function scrub(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return maskText(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return describeError(value);
  if (depth >= MAX_DEPTH) return '[tronqué]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => scrub(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY.test(key) ? MASKED : scrub(item, depth + 1);
  }
  return out;
}

export interface LoggerOptions {
  /** Nom du service (`api`, `worker`, `collab`). */
  service: string;
  /** `fatal`, `error`, `warn`, `info`, `debug`, `trace` ou `silent`. */
  level?: string;
  /** Flux de sortie (tests) ; par défaut la sortie standard. */
  destination?: DestinationStream;
}

/** Journal pino : JSON sur la sortie standard, champs sensibles masqués par `scrub`. */
export function createLogger(options: LoggerOptions): Logger {
  const config: pino.LoggerOptions = {
    level: options.level ?? 'info',
    base: { service: options.service },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: {
      level: (label) => ({ level: label }),
      log: (object) => scrub(object) as Record<string, unknown>,
    },
    // Défense en profondeur : jamais d'en-tête sensible, même si un objet de requête était passé.
    redact: {
      paths: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
      censor: MASKED,
    },
  };
  return options.destination === undefined ? pino(config) : pino(config, options.destination);
}

export type { Logger };
