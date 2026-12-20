import { smallModel } from '@processia/model';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Génération enregistrée du pilote (WP-33) : l'objet « Dossier client » et son écran de liste
 * ajoutés au squelette, avec un défaut volontaire (propriété mal nommée) que `code.fix` corrige.
 * Données lues dans `generation/pilot/` (fichiers `.fixture`, jamais compilés ni vérifiés par les
 * contrôles de Processia). Fonction de lecture seulement : à n'appeler que côté serveur.
 */

export type PilotFileChange =
  | { op: 'write'; path: string; content: string }
  | { op: 'replace'; path: string; search: string; replacement: string }
  | { op: 'delete'; path: string };

export interface PilotPlanTask {
  key: string;
  title: string;
  description: string;
  /** Éléments du modèle : `<kind>:<key>` (ex. `app_entity:dossier`) ; résolus en codes par le scénario. */
  covers: string[];
  files: { path: string; action: 'create' | 'modify' }[];
  readFiles: string[];
  tests: string[];
}

export interface PilotGeneration {
  description: string;
  plan: { summary: string; tasks: PilotPlanTask[] };
  tasks: Record<string, { summary: string; changes: PilotFileChange[] }>;
  fixes: { match: string; summary: string; changes: PilotFileChange[] }[];
}

interface RawChange {
  op: 'write' | 'replace' | 'delete';
  path: string;
  contentFile?: string;
  search?: string;
  replacement?: string;
}

/**
 * Enregistrements : `pilot` (WP-33, petit modèle), `pilot-functions` (WP-35, fonctions métier du
 * pilote), `pilot-documents` (WP-36, documents, indicateurs, conservation et aide ; tâches T13 et
 * suivantes, rejouées après celles de `pilot-functions`).
 */
export type PilotGenerationProfile = 'pilot' | 'pilot-functions' | 'pilot-documents';

const dirOf = (profile: PilotGenerationProfile): string =>
  fileURLToPath(new URL(`../generation/${profile}/`, import.meta.url));

function resolveChange(raw: RawChange, dir: string): PilotFileChange {
  if (raw.op === 'write') {
    if (raw.contentFile === undefined) throw new Error(`contentFile manquant : ${raw.path}`);
    return {
      op: 'write',
      path: raw.path,
      content: readFileSync(`${dir}${raw.contentFile}`, 'utf8'),
    };
  }
  if (raw.op === 'replace') {
    return {
      op: 'replace',
      path: raw.path,
      search: raw.search ?? '',
      replacement: raw.replacement ?? '',
    };
  }
  return { op: 'delete', path: raw.path };
}

export function loadPilotGeneration(profile: PilotGenerationProfile = 'pilot'): PilotGeneration {
  const dir = dirOf(profile);
  const raw = JSON.parse(readFileSync(`${dir}recording.json`, 'utf8')) as {
    description: string;
    plan: PilotGeneration['plan'];
    tasks: Record<string, { summary: string; changes: RawChange[] }>;
    fixes: { match: string; summary: string; changes: RawChange[] }[];
  };
  return {
    description: raw.description,
    plan: raw.plan,
    tasks: Object.fromEntries(
      Object.entries(raw.tasks).map(([key, task]) => [
        key,
        {
          summary: task.summary,
          changes: task.changes.map((change) => resolveChange(change, dir)),
        },
      ]),
    ),
    fixes: raw.fixes.map((fix) => ({
      ...fix,
      changes: fix.changes.map((change) => resolveChange(change, dir)),
    })),
  };
}

/**
 * Modèle d'application du scénario de génération enregistré (petit modèle cohérent de WP-28),
 * rattaché à une mission : instantané de la version 1, posé en base par les tests (E2E).
 */
export function pilotAppModelSnapshot(missionId: string): unknown {
  return { ...structuredClone(smallModel().model), missionId, version: 1 };
}
