import type { FakeScenario, FileChange, PlanTask } from '@processia/ai';
import { loadPilotGeneration, type PilotFileChange } from '@processia/test-fixtures';

/**
 * Scénario du fournisseur factice pour les pipelines `code.*` : rejoue la génération enregistrée du
 * pilote (objet « Dossier client » et son écran de liste). Les sorties sont des fichiers complets
 * ou des remplacements, comme celles d'un vrai modèle ; le défaut de T02 est corrigé par `code.fix`.
 *
 * Reconnaissance des appels : la tâche et le contrôle en échec figurent dans le message utilisateur
 * (balises `<tache>` et `<controle>`), le plan est reconnu à son pipeline.
 */

interface RequestLike {
  pipeline: string;
  messages: { content: string }[];
}

function tag(content: string, name: string): string | null {
  const match = new RegExp(`<${name}>\\n([\\s\\S]*?)\\n</${name}>`).exec(content);
  return match?.[1] ?? null;
}

function toFileChange(change: PilotFileChange): FileChange {
  return change;
}

/** Résout `app_entity:dossier` en code d'élément à partir des éléments fournis au plan. */
function resolveCovers(covers: string[], elements: { kind: string; key?: string; code: string }[]) {
  return covers.map((cover) => {
    const [kind, key] = cover.split(':');
    return elements.find((e) => e.kind === kind && e.key === key)?.code ?? cover;
  });
}

export function pilotCodeScenarios(): Record<string, FakeScenario> {
  const recording = loadPilotGeneration();
  const content = (req: RequestLike): string => req.messages.at(-1)?.content ?? '';
  return {
    'code.plan': (req) => {
      const elements = JSON.parse(tag(content(req as RequestLike), 'elements') ?? '[]') as {
        kind: string;
        key?: string;
        code: string;
      }[];
      const tasks: PlanTask[] = recording.plan.tasks.map((task) => ({
        ...task,
        covers: resolveCovers(task.covers, elements),
      }));
      return { summary: recording.plan.summary, tasks };
    },
    'code.write': (req) => {
      const task = JSON.parse(tag(content(req as RequestLike), 'tache') ?? '{}') as {
        key?: string;
      };
      const recorded = task.key === undefined ? undefined : recording.tasks[task.key];
      if (recorded === undefined)
        throw new Error(`Tâche absente de la génération enregistrée : ${task.key}`);
      return {
        summary: recorded.summary,
        changes: recorded.changes.map(toFileChange),
        missingDependencies: [],
      };
    },
    'code.fix': (req) => {
      const text = content(req as RequestLike);
      const fix = recording.fixes.find((candidate) => text.includes(candidate.match));
      if (fix === undefined)
        return { summary: 'Aucune correction connue.', changes: [], missingDependencies: [] };
      return {
        summary: fix.summary,
        changes: fix.changes.map(toFileChange),
        missingDependencies: [],
      };
    },
  };
}
