import { collectAppRefs, type AppElement, type AppModel } from '@processia/model';
import { isProtectedPath, type ContextFile, type PlanTask } from '@processia/ai';
import type { GitWorkspace } from './workspace.js';

/** Plafonds du contexte d'un appel (en caractères) : le contexte d'écriture reste réduit à la tâche. */
export const CONTEXT_LIMITS = {
  fileChars: 16_000,
  neighborChars: 48_000,
  elementsChars: 40_000,
  planElementsChars: 80_000,
  fixFileChars: 16_000,
  fixFiles: 6,
  fixOutputChars: 6_000,
} as const;

/** Élément réduit à ce qui décrit l'application : ni provenance, ni statut, ni versions. */
export function reduceElement(element: AppElement): Record<string, unknown> {
  const {
    provenance: _p,
    status: _s,
    meta: _m,
    fieldProvenance: _f,
    tags: _t,
    ...rest
  } = element as AppElement & Record<string, unknown>;
  return rest;
}

/** Éléments du modèle cités par une tâche (par code), plus ceux qu'ils référencent directement. */
export function elementsForCodes(model: AppModel, codes: readonly string[]): AppElement[] {
  const wanted = new Set(codes);
  const picked = new Map<string, AppElement>();
  for (const el of Object.values(model.elements)) {
    if (wanted.has(el.code)) picked.set(el.id, el);
  }
  for (const el of [...picked.values()]) {
    for (const ref of collectAppRefs(el)) {
      const target = model.elements[ref.targetId];
      if (target !== undefined) picked.set(target.id, target);
    }
  }
  return [...picked.values()].sort((a, b) => a.code.localeCompare(b.code, 'fr', { numeric: true }));
}

/** Sérialise des éléments en respectant un plafond de caractères (les premiers d'abord). */
export function boundedElements(elements: readonly AppElement[], maxChars: number): unknown[] {
  const out: unknown[] = [];
  let used = 0;
  for (const el of elements) {
    const reduced = reduceElement(el);
    const size = JSON.stringify(reduced).length;
    if (used + size > maxChars && out.length > 0) break;
    used += size;
    out.push(reduced);
  }
  return out;
}

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}\n/* … fichier tronqué … */`;

/**
 * Fichiers joints à une tâche d'écriture : ceux qu'elle modifie (contenu actuel), ceux à relire
 * et les voisins du même dossier, dans la limite du plafond. Jamais un fichier de contrôle.
 */
export async function neighborFiles(
  workspace: GitWorkspace,
  task: PlanTask,
): Promise<ContextFile[]> {
  const all = await workspace.files();
  const wanted: string[] = [];
  const push = (path: string): void => {
    if (!wanted.includes(path) && all.includes(path) && !isProtectedPath(path)) wanted.push(path);
  };
  for (const file of task.files) push(file.path);
  for (const path of task.readFiles) push(path);
  for (const file of task.files) {
    const dir = file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : '';
    for (const path of all) {
      const sibling = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
      if (sibling === dir && /\.(ts|tsx|json)$/.test(path)) push(path);
    }
  }
  const out: ContextFile[] = [];
  let used = 0;
  for (const path of wanted) {
    const content = await workspace.read(path);
    if (content === null) continue;
    const clipped = clip(content, CONTEXT_LIMITS.fileChars);
    if (used + clipped.length > CONTEXT_LIMITS.neighborChars && out.length > 0) break;
    used += clipped.length;
    out.push({ path, content: clipped });
  }
  return out;
}

/**
 * Fichiers du projet cités dans la sortie d'un contrôle en échec : on cherche, parmi les fichiers
 * suivis, ceux dont le chemin se termine par un chemin lu dans la sortie (`src/x.ts(54,36)`).
 */
export async function filesFromOutput(
  workspace: GitWorkspace,
  output: string,
  extra: readonly string[] = [],
): Promise<ContextFile[]> {
  const all = await workspace.files();
  const mentioned = new Set<string>();
  for (const match of output.matchAll(/[A-Za-z0-9_@()./[\]+-]+\.(?:tsx?|json|mjs|css)/g)) {
    const token = match[0].replace(/^\.\//, '');
    const hits = all.filter((path) => path === token || path.endsWith(`/${token}`));
    if (hits.length === 1 && hits[0] !== undefined) mentioned.add(hits[0]);
  }
  const paths = [...mentioned, ...extra.filter((p) => all.includes(p))].filter(
    (path, index, list) => list.indexOf(path) === index && !isProtectedPath(path),
  );
  const out: ContextFile[] = [];
  for (const path of paths.slice(0, CONTEXT_LIMITS.fixFiles)) {
    const content = await workspace.read(path);
    if (content !== null) out.push({ path, content: clip(content, CONTEXT_LIMITS.fixFileChars) });
  }
  return out;
}

/** Fin de la sortie d'un contrôle (la fin porte les erreurs). */
export function tailOutput(text: string, max: number = CONTEXT_LIMITS.fixOutputChars): string {
  return text.length <= max ? text : `… ${text.slice(text.length - max)}`;
}
