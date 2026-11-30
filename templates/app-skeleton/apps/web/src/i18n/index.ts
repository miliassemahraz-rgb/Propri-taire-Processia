import fr from './fr.json';

/** Messages de l'interface : le français est la seule langue. Aucun texte en dur dans les pages. */
export const messages = fr;
export type Messages = typeof fr;

type Flatten<T, Prefix extends string = ''> = {
  [K in keyof T & string]: T[K] extends string ? `${Prefix}${K}` : Flatten<T[K], `${Prefix}${K}.`>;
}[keyof T & string];

/** Union des clés valides, par exemple `login.title`. Une clé inconnue ne compile pas. */
export type MessageKey = Flatten<Messages>;

function lookup(path: string): string | undefined {
  let current: unknown = messages;
  for (const part of path.split('.')) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === 'string' ? current : undefined;
}

/** Traduit une clé ; les paramètres s'écrivent `{nom}` dans le message. */
export function t(key: MessageKey, values: Record<string, string | number> = {}): string {
  const template = lookup(key);
  if (template === undefined) throw new Error(`Clé de traduction inconnue : ${key}`);
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in values ? String(values[name]) : match,
  );
}

/** Traduit une clé construite dynamiquement (code d'erreur, rôle…) ; `fallback` si elle n'existe pas. */
export function tDynamic(
  prefix: string,
  code: string,
  fallback: MessageKey,
  values: Record<string, string | number> = {},
): string {
  const key = `${prefix}.${code}`;
  return lookup(key) === undefined ? t(fallback, values) : t(key as MessageKey, values);
}
