/**
 * Scénario factice du pipeline `docs` (WP-40) : rejoue la prose enregistrée du pilote
 * (`generation/pilot-docs`, produite par `scripts/recording.mjs`) ; pour un écran ou un rôle que
 * l'enregistrement ne connaît pas, un texte générique est composé à partir de l'entrée.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { DocsProse, DocsRoleInput } from '@processia/model';
import type { ScenarioRequest } from './pilot.js';

const DONNEES_RE = /<donnees>\n([\s\S]*?)\n<\/donnees>/;

interface DocsRecording {
  responses: { roles: Record<string, string>; screens: Record<string, string> };
}

let cached: DocsRecording | undefined;
function recording(): DocsRecording {
  cached ??= JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../generation/pilot-docs/recording.json', import.meta.url)),
      'utf8',
    ),
  ) as DocsRecording;
  return cached;
}

export function pilotDocsScenario(req: ScenarioRequest): DocsProse {
  const content = req.messages.find((m) => m.role === 'user')?.content ?? '';
  const match = DONNEES_RE.exec(content);
  if (match === null) throw new Error('docs : entrée illisible.');
  const input = JSON.parse(match[1] as string) as DocsRoleInput;
  const { roles, screens } = recording().responses;
  return {
    introduction:
      roles[input.role.key] ??
      'Ce guide présente les écrans que vous utilisez dans l’application et la manière de vous en servir.',
    screens: input.screens.map((screen) => ({
      code: screen.code,
      usage:
        screens[screen.key] ??
        'Cet écran vous permet de consulter les informations et d’agir selon vos droits.',
    })),
  };
}

/** Scénarios factices de la documentation, par nom de pipeline. */
export const PILOT_DOCS_SCENARIOS: Record<string, (req: ScenarioRequest) => unknown> = {
  docs: pilotDocsScenario,
};
