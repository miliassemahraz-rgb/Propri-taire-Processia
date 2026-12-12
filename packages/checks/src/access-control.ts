import { outcome, type FileMap, type Finding, type StaticCheckOutcome } from './types.js';

/**
 * Contrôle d'accès des routes (spécification 3.2, sécurité) : analyse statique des contrôleurs
 * Nest du projet généré. Chaque route doit déclarer sa politique (`@Can`, `@Public`,
 * `@SessionOnly` ou `@Authenticated`), au niveau de la méthode ou de la classe. Le test du projet
 * (`routes.test.ts`) fait la même vérification à l'exécution ; celle-ci s'exécute chez Processia,
 * sur les fichiers, même si l'IA a modifié ou supprimé ce test.
 */

const ROUTE_DECORATORS = new Set([
  'Get',
  'Post',
  'Put',
  'Patch',
  'Delete',
  'All',
  'Options',
  'Head',
]);
const POLICY_DECORATORS = new Set(['Can', 'Public', 'SessionOnly', 'Authenticated']);

/** Routes publiques admises d'office (squelette) ; toute autre route publique est signalée. */
export const DEFAULT_PUBLIC_ROUTES: readonly string[] = ['GET /health', 'POST /auth/login'];

interface Decorator {
  name: string;
  /** Texte des arguments (sans les parenthèses), tel qu'écrit. */
  args: string;
}

export interface RouteInfo {
  /** `GET /cases/:id` */
  id: string;
  controller: string;
  handler: string;
  path: string;
  line: number;
  policy: Decorator | null;
}

/** Remplace commentaires et contenus de chaînes par des espaces (longueur et lignes conservées). */
export function maskSource(source: string): string {
  const out: string[] = [];
  let i = 0;
  const blank = (ch: string): string => (ch === '\n' ? '\n' : ' ');
  while (i < source.length) {
    const ch = source[i] ?? '';
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
    } else if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(blank(source[i] ?? ''));
        i += 1;
      }
      out.push(' ', ' ');
      i += 2;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      out.push(ch);
      i += 1;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\') {
          out.push(' ');
          i += 1;
        }
        out.push(blank(source[i] ?? ''));
        i += 1;
      }
      out.push(ch);
      i += 1;
    } else {
      out.push(ch);
      i += 1;
    }
  }
  return out.join('').slice(0, source.length);
}

/** Index de la parenthèse ou accolade fermante qui correspond à l'ouvrante en `start`. */
function matching(masked: string, start: number): number {
  const open = masked[start] ?? '';
  const close = open === '(' ? ')' : open === '{' ? '}' : ']';
  let depth = 0;
  for (let i = start; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return masked.length;
}

const lineOf = (text: string, index: number): number => text.slice(0, index).split('\n').length;

/** Lit les décorateurs consécutifs à partir de `from` ; renvoie la liste et l'index suivant. */
function readDecorators(
  masked: string,
  original: string,
  from: number,
  limit: number,
): { decorators: Decorator[]; next: number } {
  const decorators: Decorator[] = [];
  let i = from;
  for (;;) {
    while (i < limit && /\s/.test(masked[i] ?? '')) i += 1;
    if (masked[i] !== '@') break;
    const match = /^@([A-Za-z_]\w*)/.exec(masked.slice(i, i + 80));
    if (match === null) break;
    i += match[0].length;
    let args = '';
    let j = i;
    while (j < limit && /\s/.test(masked[j] ?? '')) j += 1;
    if (masked[j] === '(') {
      const end = matching(masked, j);
      args = original.slice(j + 1, end);
      i = end + 1;
    }
    decorators.push({ name: match[1] ?? '', args });
  }
  return { decorators, next: i };
}

/** Début de l'en-tête d'une classe : remonte sur les modificateurs et les décorateurs. */
function headerStart(masked: string, classIndex: number): number {
  let i = classIndex;
  for (;;) {
    let j = i;
    while (j > 0 && /\s/.test(masked[j - 1] ?? '')) j -= 1;
    const modifier = /(?:^|[^\w$])(export|default|abstract)$/.exec(
      masked.slice(Math.max(0, j - 20), j),
    );
    if (modifier !== null) {
      i = j - (modifier[1]?.length ?? 0);
      continue;
    }
    if (masked[j - 1] === ')') {
      let depth = 0;
      let k = j - 1;
      for (; k >= 0; k -= 1) {
        if (masked[k] === ')') depth += 1;
        else if (masked[k] === '(') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      const name = /@[A-Za-z_]\w*\s*$/.exec(masked.slice(0, k));
      if (name === null) break;
      i = k - name[0].length;
      continue;
    }
    const bare = /@[A-Za-z_]\w*$/.exec(masked.slice(0, j));
    if (bare === null) break;
    i = j - bare[0].length;
  }
  return i;
}

const firstString = (args: string): string => /['"`]([^'"`]*)['"`]/.exec(args)?.[1] ?? '';

/** Routes des contrôleurs d'un fichier source TypeScript. */
export function scanControllers(source: string): RouteInfo[] {
  const masked = maskSource(source);
  const routes: RouteInfo[] = [];
  const classPattern = /\bclass\s+([A-Za-z_]\w*)/g;
  for (let match = classPattern.exec(masked); match !== null; match = classPattern.exec(masked)) {
    const className = match[1] ?? '';
    // Décorateurs de classe : ceux qui précèdent `class` (et `export`).
    const header = readDecorators(masked, source, headerStart(masked, match.index), match.index);
    const controller = header.decorators.find((d) => d.name === 'Controller');
    if (controller === undefined) continue;
    const open = masked.indexOf('{', match.index);
    if (open < 0) continue;
    const close = matching(masked, open);
    const base = firstString(controller.args);
    const classPolicy = header.decorators.find((d) => POLICY_DECORATORS.has(d.name)) ?? null;
    let i = open + 1;
    while (i < close) {
      const { decorators, next } = readDecorators(masked, source, i, close);
      i = next;
      // Signature du membre : jusqu'à `{` (méthode), `;` ou `=` (propriété) hors parenthèses.
      const start = i;
      let angle = 0;
      let paramsSeen = false;
      let memberEnd = -1;
      let handler = '';
      while (i < close) {
        const ch = masked[i] ?? '';
        if (ch === '(') {
          if (!paramsSeen) {
            handler = /([A-Za-z_$][\w$]*)\s*$/.exec(masked.slice(start, i))?.[1] ?? handler;
            paramsSeen = true;
          }
          i = matching(masked, i) + 1;
          continue;
        }
        if (ch === '[') {
          i = matching(masked, i) + 1;
          continue;
        }
        if (paramsSeen && ch === '<') angle += 1;
        else if (paramsSeen && ch === '>' && masked[i - 1] !== '=') angle = Math.max(0, angle - 1);
        else if (ch === '{' && (!paramsSeen || angle === 0)) {
          memberEnd = matching(masked, i);
          break;
        } else if (ch === ';' || (ch === '=' && !paramsSeen)) {
          memberEnd = ch === ';' ? i : i;
          // Propriété avec valeur : saute jusqu'au `;`.
          if (ch === '=') {
            let depth = 0;
            while (i < close && !(masked[i] === ';' && depth === 0)) {
              if ('({['.includes(masked[i] ?? '')) depth += 1;
              if (')}]'.includes(masked[i] ?? '')) depth -= 1;
              i += 1;
            }
            memberEnd = i;
          }
          break;
        }
        i += 1;
      }
      if (memberEnd < 0) break;
      i = memberEnd + 1;
      const verb = decorators.find((d) => ROUTE_DECORATORS.has(d.name));
      if (verb === undefined || handler === '') continue;
      const policy = decorators.find((d) => POLICY_DECORATORS.has(d.name)) ?? classPolicy;
      const path = [base, firstString(verb.args)]
        .filter((part) => part !== '' && part !== '/')
        .join('/');
      routes.push({
        id: `${verb.name.toUpperCase()} /${path}`,
        controller: className,
        handler,
        path,
        line: lineOf(source, start),
        policy,
      });
    }
  }
  return routes;
}

/** Actions déclarées par `ACTIONS` dans `apps/api/src/policy/permissions.ts` (si le fichier existe). */
export function declaredActions(files: FileMap): Set<string> | null {
  const text = files.get('apps/api/src/policy/permissions.ts');
  if (text === undefined) return null;
  const block = /export const ACTIONS\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(text)?.[1];
  if (block === undefined) return null;
  return new Set([...block.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1] ?? ''));
}

export interface AccessOptions {
  /** Routes publiques admises (par défaut celles du squelette). */
  publicRoutes?: readonly string[];
}

export function checkAccessControl(
  files: FileMap,
  options: AccessOptions = {},
): StaticCheckOutcome {
  const publicRoutes = new Set(options.publicRoutes ?? DEFAULT_PUBLIC_ROUTES);
  const actions = declaredActions(files);
  const findings: Finding[] = [];
  for (const [path, source] of files) {
    if (!/^apps\/[^/]+\/src\/.*\.controller\.ts$/.test(path)) continue;
    for (const route of scanControllers(source)) {
      if (route.policy === null) {
        findings.push({
          check: 'access_control',
          severity: 'high',
          code: 'ROUTE_WITHOUT_POLICY',
          path,
          line: route.line,
          params: { route: route.id, controller: route.controller, handler: route.handler },
          message: `${route.id} (${route.controller}.${route.handler}) ne déclare ni @Can, ni @Public, ni @SessionOnly, ni @Authenticated`,
        });
        continue;
      }
      if (route.policy.name === 'Public' && !publicRoutes.has(route.id)) {
        findings.push({
          check: 'access_control',
          severity: 'high',
          code: 'PUBLIC_ROUTE_UNLISTED',
          path,
          line: route.line,
          params: { route: route.id, allowed: [...publicRoutes].join(', ') },
          message: `${route.id} est publique sans décision tracée (routes publiques admises : ${[...publicRoutes].join(', ')})`,
        });
      }
      if (route.policy.name === 'Can' && actions !== null) {
        const action = firstString(route.policy.args);
        if (action !== '' && !actions.has(action)) {
          findings.push({
            check: 'access_control',
            severity: 'high',
            code: 'UNKNOWN_ACTION',
            path,
            line: route.line,
            params: { route: route.id, action },
            message: `${route.id} : l'action « ${action} » n'existe pas dans policy/permissions.ts`,
          });
        }
      }
    }
  }
  return outcome('access_control', findings);
}
