import { loadPrompt } from '../prompts.js';

/**
 * Consignes de réalisation des fonctions métier (WP-35), un fragment `code.feature.<nom>` par
 * famille d'éléments du modèle. Elles complètent `code.plan` et `code.write` : seules les familles
 * des éléments de l'appel sont jointes, pour garder le contexte réduit.
 */
const FRAGMENT_OF_KIND: Readonly<Record<string, string>> = {
  app_entity: 'data',
  app_screen: 'data',
  app_role: 'rights',
  app_permission: 'rights',
  app_workflow: 'workflows',
  app_rule: 'rules',
  app_notification: 'events',
  app_exception: 'exceptions',
};

/** Familles qui exigent des scénarios de bout en bout. */
const SCENARIO_KINDS = new Set(['app_workflow', 'app_exception']);

const ORDER = ['data', 'rights', 'workflows', 'rules', 'events', 'exceptions', 'scenarios'];

export function guidanceFragments(kinds: Iterable<string>): string[] {
  const wanted = new Set<string>();
  for (const kind of kinds) {
    const fragment = FRAGMENT_OF_KIND[kind];
    if (fragment !== undefined) wanted.add(fragment);
    if (SCENARIO_KINDS.has(kind)) wanted.add('scenarios');
  }
  return ORDER.filter((name) => wanted.has(name));
}

/** Texte des consignes pour les types d'éléments donnés ; vide si aucun n'est concerné. */
export function featureGuidance(kinds: Iterable<string>): string {
  return guidanceFragments(kinds)
    .map((name) => loadPrompt(`code.feature.${name}`))
    .join('\n\n');
}
