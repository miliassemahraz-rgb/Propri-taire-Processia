import type { AppModel } from '../schema/app-model.js';
import type { AppElement } from '../schema/element.js';
import type { AppException, AppWorkflow } from '../schema/elements.js';

/**
 * Chemins du processus (spécification 4.2, WP-35) : un scénario de recette par chemin du graphe
 * d'états d'un circuit et un par circuit d'exception, énumérés à partir du modèle de l'application.
 * Opérations pures et déterministes ; le texte lisible des étapes est écrit à part (WP-37).
 *
 * Couverture d'un circuit (bornée, déterministe) :
 * 1. le plus court chemin de l'état initial à un état final ;
 * 2. pour chaque transition qu'aucun chemin précédent n'emprunte, un chemin qui l'emprunte :
 *    plus court chemin de l'état initial à son départ, la transition, puis plus court chemin vers
 *    un état final. Chaque transition est couverte au moins une fois ; au plus
 *    `MAX_PATHS_PER_WORKFLOW` chemins par circuit.
 */

export interface WorkflowPath {
  /** Circuit parcouru (`AppWorkflow.key`). */
  workflowKey: string;
  /** Clés des transitions, dans l'ordre. */
  transitions: string[];
  /** États traversés, du premier au dernier (un de plus que les transitions). */
  states: string[];
  /** Identifiant stable : `<circuit>:<transition>><transition>…`. */
  id: string;
  /** Vrai pour un chemin ajouté pour couvrir une transition de reprise (boucle ou retour). */
  detour: boolean;
}

export interface ExceptionScenario {
  /** Identifiant stable : `exception:<clé de l'exception>`. */
  id: string;
  exceptionKey: string;
  workflowKey: string;
  generic: boolean;
}

export type ProcessScenario =
  ({ kind: 'path' } & WorkflowPath) | ({ kind: 'exception' } & ExceptionScenario);

/** Identifiant de scénario d'un chemin : celui que porte le marqueur `@scenario`. */
export function workflowPathId(workflowKey: string, transitions: readonly string[]): string {
  return `${workflowKey}:${transitions.join('>')}`;
}

/** Clé de marqueur `@model` d'un élément : sa clé, ou son code en minuscules (`PRM-08` → `prm_08`). */
export function markerKey(element: AppElement): string {
  if ('key' in element && typeof element.key === 'string') return element.key;
  return element.code.toLowerCase().replace(/-/g, '_');
}

/** Plafond explicite de scénarios par circuit (la couverture est bornée par les transitions). */
export const MAX_PATHS_PER_WORKFLOW = 40;

export function enumerateWorkflowPaths(workflow: AppWorkflow): WorkflowPath[] {
  const initial = workflow.states.find((state) => state.initial === true) ?? workflow.states[0];
  if (initial === undefined) return [];
  const finals = new Set(workflow.states.filter((s) => s.final === true).map((s) => s.key));
  const outgoing = new Map<string, AppWorkflow['transitions']>();
  for (const transition of workflow.transitions) {
    outgoing.set(transition.from, [...(outgoing.get(transition.from) ?? []), transition]);
  }
  const make = (transitions: AppWorkflow['transitions'], detour: boolean): WorkflowPath => {
    const keys = transitions.map((transition) => transition.key);
    return {
      workflowKey: workflow.key,
      transitions: keys,
      states: [initial.key, ...transitions.map((transition) => transition.to)],
      id: workflowPathId(workflow.key, keys),
      detour,
    };
  };

  const shortest = (
    from: string,
    goal: (state: string) => boolean,
  ): AppWorkflow['transitions'] | null => {
    const queue: { state: string; trail: AppWorkflow['transitions'] }[] = [
      { state: from, trail: [] },
    ];
    const seen = new Set([from]);
    for (let head = 0; head < queue.length; head += 1) {
      const current = queue[head] as (typeof queue)[number];
      if (goal(current.state)) return current.trail;
      for (const transition of outgoing.get(current.state) ?? []) {
        if (seen.has(transition.to)) continue;
        seen.add(transition.to);
        queue.push({ state: transition.to, trail: [...current.trail, transition] });
      }
    }
    return null;
  };

  // 1. le plus court chemin de l'état initial à un état final (ordre des transitions du modèle).
  const paths: WorkflowPath[] = [];
  const covered = new Set<string>();
  const base = shortest(initial.key, (state) => finals.has(state));
  if (base !== null && base.length > 0) {
    paths.push(make(base, false));
    for (const step of base) covered.add(step.key);
  }

  // 2. chaque transition non couverte : plus court chemin jusqu'à son départ, elle, puis plus court
  //    chemin jusqu'à un état final. Au plus une couverture par transition : borné par leur nombre.
  for (const transition of workflow.transitions) {
    if (paths.length >= MAX_PATHS_PER_WORKFLOW) break;
    if (covered.has(transition.key)) continue;
    const before = shortest(initial.key, (state) => state === transition.from);
    const after = shortest(transition.to, (state) => finals.has(state));
    if (before === null || after === null) continue; // transition inaccessible : signalée par la cohérence
    const trail = [...before, transition, ...after];
    paths.push(make(trail, covered.size > 0 || paths.length > 0));
    for (const step of trail) covered.add(step.key);
  }
  return paths;
}

/** Scénarios de tout le modèle : chemins des circuits puis circuits d'exception, ordre stable. */
export function enumerateProcessScenarios(
  model: AppModel,
  options: { codes?: ReadonlySet<string> } = {},
): ProcessScenario[] {
  const elements = Object.values(model.elements)
    .filter((element) => options.codes === undefined || options.codes.has(element.code))
    .sort((a, b) => a.code.localeCompare(b.code, 'fr', { numeric: true }));
  const out: ProcessScenario[] = [];
  for (const element of elements) {
    if (element.kind === 'app_workflow') {
      for (const path of enumerateWorkflowPaths(element)) out.push({ kind: 'path', ...path });
    }
  }
  for (const element of elements) {
    if (element.kind !== 'app_exception') continue;
    const exception: AppException = element;
    const workflow = model.elements[exception.workflowId];
    out.push({
      kind: 'exception',
      id: `exception:${exception.key}`,
      exceptionKey: exception.key,
      workflowKey: workflow?.kind === 'app_workflow' ? workflow.key : '',
      generic: exception.generic === true,
    });
  }
  return out;
}
