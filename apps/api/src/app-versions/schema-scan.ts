import type { TableCandidate } from '@processia/model';

/**
 * Lecture du schéma SQL du code généré (WP-39, ADR 0056). Le modèle de l'application ne donne pas
 * les noms des tables : le code généré les décide. On les lit dans les migrations de la source
 * (`CREATE TABLE`, `ALTER TABLE ... ADD COLUMN`) pour proposer des tables au consultant, et on y
 * repère les instructions destructives qui interdisent les versions parallèles.
 */

export interface SourceText {
  path: string;
  text: string;
}

const MIGRATION_FILE = /(^|\/)(migrations?|db)(\/|\.)|\.sql$/i;
const CONSTRAINT = /^(primary|foreign|unique|check|constraint|exclude|like)\b/i;

const isMigrationFile = (path: string): boolean =>
  path.startsWith('apps/api/') && MIGRATION_FILE.test(path) && /\.(ts|sql)$/.test(path);

/** Fichiers de migrations de la source (texte). */
export function migrationSources(files: readonly { path: string; data: Buffer }[]): SourceText[] {
  return files
    .filter((f) => isMigrationFile(f.path))
    .map((f) => ({ path: f.path, text: f.data.toString('utf8') }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of body) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

function bodyOf(text: string, open: number): string | null {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return null;
}

/** Retire les commentaires `-- …` et `/* … *\/` (hors guillemets) : leurs virgules et parenthèses fausseraient la lecture. */
export function stripSqlComments(text: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    const next = text[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === '-' && next === '-') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      out += ' ';
    } else out += ch;
  }
  return out;
}

const IDENT = '(?:"?[a-z][a-z0-9_]*"?)';
const ADD_CLAUSE = new RegExp(
  `^add\\s+(?:column\\s+)?(?:if\\s+not\\s+exists\\s+)?("?)([a-z][a-z0-9_]*)\\1(?=\\s|$)`,
  'i',
);
const ADD_CONSTRAINT = /^add\s+(constraint|primary|foreign|unique|check|exclude)\b/i;

/** Tables et colonnes déclarées par les migrations (`CREATE TABLE`, `ALTER TABLE … ADD [COLUMN]`). */
export function scanTables(sources: readonly SourceText[]): TableCandidate[] {
  const tables = new Map<string, Set<string>>();
  for (const source of sources) {
    const text = stripSqlComments(source.text);
    const create = new RegExp(
      `create\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?(?:"?public"?\\.)?"?([a-z][a-z0-9_]*)"?\\s*\\(`,
      'gi',
    );
    for (let m = create.exec(text); m !== null; m = create.exec(text)) {
      const name = (m[1] ?? '').toLowerCase();
      const body = bodyOf(text, m.index + m[0].length - 1);
      if (body === null) continue;
      const columns = tables.get(name) ?? new Set<string>();
      for (const part of splitTopLevel(body)) {
        const first = part.trim().split(/\s+/)[0]?.replace(/"/g, '') ?? '';
        if (first === '' || CONSTRAINT.test(first)) continue;
        if (/^[a-z][a-z0-9_]*$/i.test(first)) columns.add(first.toLowerCase());
      }
      tables.set(name, columns);
    }
    const alter = new RegExp(
      `alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(?:"?public"?\\.)?(${IDENT})\\s+`,
      'gi',
    );
    for (let m = alter.exec(text); m !== null; m = alter.exec(text)) {
      const name = (m[1] ?? '').replace(/"/g, '').toLowerCase();
      let end = alter.lastIndex;
      let depth = 0;
      for (; end < text.length; end += 1) {
        const ch = text[end];
        if (ch === '(') depth += 1;
        if (ch === ')') depth -= 1;
        if (depth <= 0 && (ch === ';' || ch === '`')) break;
      }
      const columns = tables.get(name) ?? new Set<string>();
      for (const clause of splitTopLevel(text.slice(alter.lastIndex, end))) {
        const c = clause.trim().replace(/\s+/g, ' ');
        if (ADD_CONSTRAINT.test(c)) continue;
        const added = ADD_CLAUSE.exec(c);
        if (added?.[2] !== undefined) columns.add(added[2].toLowerCase());
      }
      tables.set(name, columns);
    }
  }
  return [...tables.entries()]
    .map(([name, columns]) => ({ name, columns: [...columns].sort() }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

const DESTRUCTIVE =
  /\b(drop\s+(table|column|type|index)|alter\s+table\s+[^;]*\b(rename|drop\s+column|alter\s+column\s+[^;]*\b(type|set\s+not\s+null)))\b[^;]*/gi;

/** Instructions destructives, normalisées (espaces, casse). */
export function destructiveStatements(sources: readonly SourceText[]): string[] {
  const found = new Set<string>();
  for (const { text } of sources) {
    for (const m of text.matchAll(DESTRUCTIVE)) {
      found.add(m[0].replace(/\s+/g, ' ').trim().toLowerCase());
    }
  }
  return [...found].sort();
}

/**
 * Les migrations de N+1 sont-elles compatibles avec N qui tourne encore sur la même base
 * (expand/contract) ? Faux dès qu'une instruction destructive apparaît dans N+1 sans exister déjà
 * dans N (ADR 0057).
 */
export function parallelSafe(
  previous: readonly SourceText[],
  next: readonly SourceText[],
): { safe: boolean; statements: string[] } {
  const before = new Set(destructiveStatements(previous));
  const added = destructiveStatements(next).filter((s) => !before.has(s));
  return { safe: added.length === 0, statements: added };
}
