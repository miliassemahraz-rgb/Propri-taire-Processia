import {
  MockupContentSchema,
  type MockupContent,
  type MockupInput,
  type MockupScreenContent,
  type MockupScreenInput,
} from '@processia/model';
import { loadPrompt } from '../prompts.js';
import { DONNEES_CLOSE, DONNEES_OPEN } from '../pipelines/extraction.js';
import type { PipelineDef } from '../runner.js';

/**
 * `mockup` (spécification increment-2 4.1, ADR 0048) : contenu illustratif des maquettes d'un lot
 * d'écrans. L'IA ne décrit ni la structure ni le style : le rendu HTML est déterministe
 * (`@processia/exports`), tout texte est échappé.
 */
export const mockupPipeline: PipelineDef<MockupInput, MockupContent> = {
  name: 'mockup',
  version: '1',
  schemaName: 'MockupContent',
  outputSchema: MockupContentSchema,
  buildRequest: (input) => ({
    system: loadPrompt('mockup'),
    context: `Maquettes de l'application ${input.appName} : ${input.screens.map((s) => s.code).join(', ')}.`,
    messages: [
      { role: 'user', content: `${DONNEES_OPEN}\n${JSON.stringify(input)}\n${DONNEES_CLOSE}` },
    ],
    maxOutputTokens: 16_000,
    effort: 'low',
  }),
  semanticCheck: (output, input) => {
    const issues: { path: string; message: string }[] = [];
    const wanted = new Set(input.screens.map((s) => s.code));
    const seen = new Set<string>();
    output.screens.forEach((screen, i) => {
      if (!wanted.has(screen.code)) {
        issues.push({ path: `screens.${i}.code`, message: `Écran inconnu : ${screen.code}.` });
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
    return issues;
  },
};

/**
 * Contenu d'un écran réduit à ce que son rendu peut afficher : seules les clés des champs de
 * l'écran restent dans les lignes d'exemple, les actions sont limitées à une seule action
 * principale. Un contenu que l'IA n'a pas fourni se remplace par un contenu minimal.
 */
export function normalizeMockupContent(
  content: MockupScreenContent | undefined,
  screen: MockupScreenInput,
): MockupScreenContent {
  const keys = new Set((screen.entity?.fields ?? []).map((f) => f.key));
  let primarySeen = false;
  const actions = (content?.actions ?? []).filter((a) => {
    if (!a.primary) return true;
    if (primarySeen) return false;
    primarySeen = true;
    return true;
  });
  return {
    code: screen.code,
    intro: content?.intro ?? screen.label,
    emptyMessage: content?.emptyMessage ?? screen.label,
    actions: actions.slice(0, 4),
    rows: (content?.rows ?? [])
      .slice(0, 4)
      .map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => keys.has(key)))),
  };
}
