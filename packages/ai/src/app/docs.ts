import { DocsProseSchema, type DocsProse, type DocsRoleInput } from '@processia/model';
import { loadPrompt } from '../prompts.js';
import { DONNEES_CLOSE, DONNEES_OPEN } from '../pipelines/extraction.js';
import type { PipelineDef } from '../runner.js';

/** Code d'écran cité dans un texte libre (`SCR-03`). */
const SCREEN_CODE = /\bSCR-\d+\b/g;
/** Adresse d'écran écrite en texte libre : interdite, les adresses viennent du code. */
const ROUTE_LIKE = /(^|[\s(«"'`])\/[a-z][a-z0-9_-]*/i;

/**
 * `docs` (spécification increment-2 6, ADR 0058) : prose des guides par rôle. Un appel par rôle :
 * une introduction et, pour chaque écran du rôle, son mode d'emploi. La structure (écrans, droits,
 * circuits) est écrite par le code ; l'IA ne peut ni ajouter un écran ni en citer un d'un autre
 * rôle, et n'écrit aucune adresse.
 */
export const docsPipeline: PipelineDef<DocsRoleInput, DocsProse> = {
  name: 'docs',
  version: '1',
  schemaName: 'DocsProse',
  outputSchema: DocsProseSchema,
  buildRequest: (input) => ({
    system: loadPrompt('docs'),
    // Texte fixe seulement : les libellés du modèle restent dans les données balisées.
    context: 'Guide utilisateur d’un rôle de l’application décrite dans les données.',
    messages: [
      { role: 'user', content: `${DONNEES_OPEN}\n${JSON.stringify(input)}\n${DONNEES_CLOSE}` },
    ],
    maxOutputTokens: 16_000,
    effort: 'low',
  }),
  semanticCheck: (output, input) => {
    const issues: { path: string; message: string }[] = [];
    const wanted = new Set(input.screens.map((screen) => screen.code));
    const seen = new Set<string>();
    output.screens.forEach((screen, i) => {
      if (!wanted.has(screen.code)) {
        issues.push({
          path: `screens.${i}.code`,
          message: `Écran inconnu de ce rôle : ${screen.code}.`,
        });
      } else if (seen.has(screen.code)) {
        issues.push({
          path: `screens.${i}.code`,
          message: `Écran décrit deux fois : ${screen.code}.`,
        });
      }
      seen.add(screen.code);
    });
    for (const code of wanted) {
      if (!seen.has(code)) issues.push({ path: 'screens', message: `Écran manquant : ${code}.` });
    }
    const texts: [string, string][] = [
      ['introduction', output.introduction],
      ...output.screens.map((s, i): [string, string] => [`screens.${i}.usage`, s.usage]),
    ];
    for (const [path, text] of texts) {
      for (const code of text.match(SCREEN_CODE) ?? []) {
        if (!wanted.has(code)) {
          issues.push({ path, message: `Écran cité inconnu de ce rôle : ${code}.` });
        }
      }
      if (text.includes('](') || text.includes('../')) {
        issues.push({ path, message: 'Aucun lien, image ni chemin relatif ne doit être écrit.' });
      }
      if (ROUTE_LIKE.test(text)) {
        issues.push({ path, message: 'Aucune adresse ni chemin ne doit être écrit.' });
      }
    }
    return issues;
  },
};
