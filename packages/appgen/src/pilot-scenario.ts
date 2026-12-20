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
    // Un élément se désigne par sa clé (`app_entity:dossier`) ou, sans clé, par son code (`app_permission:PRM-08`).
    return (
      elements.find((e) => e.kind === kind && (e.key === key || e.code === key))?.code ?? cover
    );
  });
}

/** Le plan des fonctions métier (WP-35) s'applique dès que le modèle porte le circuit des relances. */
const FUNCTIONS_MARKER = 'cycle_relance';
const isFunctionsPlan = (elements: { kind: string; key?: string }[]): boolean =>
  elements.some((e) => e.kind === 'app_workflow' && e.key === FUNCTIONS_MARKER);

/** Le plan des documents (WP-36) s'applique dès que le modèle porte l'objet « Pièce comptable ». */
const DOCUMENTS_MARKER = 'piece';
const isDocumentsPlan = (elements: { kind: string; key?: string }[]): boolean =>
  elements.some((e) => e.kind === 'app_entity' && e.key === DOCUMENTS_MARKER);

/**
 * Éléments du modèle que réalise l'enregistrement `pilot-documents` (WP-36) : ce qui est nouveau
 * depuis les fonctions métier de WP-35. Sert à rejouer l'un ou l'autre périmètre (génération
 * incrémentale : le modèle antérieur porte déjà ces éléments, ou ne les porte pas encore).
 */
export function pilotDocumentsCodes(
  elements: { kind: string; key?: string; code: string }[],
): Set<string> {
  return new Set(
    loadPilotGeneration('pilot-documents').plan.tasks.flatMap((task) =>
      resolveCovers(task.covers, elements),
    ),
  );
}

export function pilotCodeScenarios(): Record<string, FakeScenario> {
  const base = loadPilotGeneration();
  const functions = loadPilotGeneration('pilot-functions');
  const documents = loadPilotGeneration('pilot-documents');
  // Les tâches T01.. des deux enregistrements portent les mêmes clés : le plan reçu décide du jeu,
  // la tâche d'écriture se reconnaît à sa clé et à son titre.
  const recording = base;
  const content = (req: RequestLike): string => req.messages.at(-1)?.content ?? '';
  return {
    'code.plan': (req) => {
      const elements = JSON.parse(tag(content(req as RequestLike), 'elements') ?? '[]') as {
        kind: string;
        key?: string;
        code: string;
      }[];
      const withFunctions = isFunctionsPlan(elements);
      const withDocuments = isDocumentsPlan(elements);
      // Génération complète : les tâches de WP-35 puis celles de WP-36 ; incrémentale : celles qui manquent.
      const chosen = [...(withFunctions ? [functions] : []), ...(withDocuments ? [documents] : [])];
      const plans = chosen.length === 0 ? [base] : chosen;
      const tasks: PlanTask[] = plans.flatMap((generation) =>
        generation.plan.tasks.map((task) => ({
          ...task,
          covers: resolveCovers(task.covers, elements),
        })),
      );
      return { summary: plans.map((generation) => generation.plan.summary).join(' '), tasks };
    },
    'code.write': (req) => {
      const task = JSON.parse(tag(content(req as RequestLike), 'tache') ?? '{}') as {
        key?: string;
        title?: string;
      };
      const chosen =
        [documents, functions].find((generation) =>
          generation.plan.tasks.some((t) => t.key === task.key && t.title === task.title),
        ) ?? base;
      const recorded = task.key === undefined ? undefined : chosen.tasks[task.key];
      if (recorded === undefined)
        throw new Error(`Tâche absente de la génération enregistrée : ${task.key}`);
      return {
        summary: recorded.summary,
        changes: recorded.changes.map(toFileChange),
        missingDependencies: [],
      };
    },
    'code.review': (req) => {
      if (/apps\/api\/src\/(workflows|ged|gdpr|indicators)\//.test(content(req as RequestLike))) {
        return {
          summary:
            'Les fonctions métier suivent le modèle : droits par objet, par champ et par enregistrement évalués côté serveur, circuits sous verrou, requêtes paramétrées, journal sans contenu. Aucune remarque bloquante.',
          verdict: 'ok' as const,
          findings: [],
        };
      }
      // La relecture séparée ne voit que la différence : le constat désigne un fichier réellement relu.
      const text = content(req as RequestLike);
      const controller = /<diff chemin="([^"]*dossier-clients\.controller\.ts)"/.exec(text)?.[1];
      return {
        summary:
          'Le code du pilote suit les conventions : routes sous @Can, requêtes paramétrées, journal sans contenu. Deux remarques, aucune bloquante.',
        verdict: 'concerns' as const,
        findings: [
          {
            severity: 'medium' as const,
            category: 'quality' as const,
            ...(controller === undefined ? {} : { path: controller }),
            title: 'La liste des dossiers clients n’est pas paginée',
            detail:
              'La route de liste renvoie tous les dossiers de la portée de l’utilisateur : au-delà de quelques milliers de lignes, la réponse et la page deviennent lourdes.',
            recommendation:
              'Ajouter une limite et un curseur au service et à la route, puis la pagination à l’écran.',
          },
          {
            severity: 'info' as const,
            category: 'model_conformity' as const,
            title: 'Droits par champ non réalisés',
            detail:
              'Le modèle prévoit des droits par champ pour le rôle client ; cette génération n’en réalise pas encore (périmètre du plan).',
            recommendation: 'Les prévoir dans une génération ultérieure.',
          },
        ],
      };
    },
    'code.fix': (req) => {
      // Le contrôle en échec décide de la correction : les fichiers joints ne comptent pas.
      const text = content(req as RequestLike);
      const failing = tag(text, 'controle') ?? text;
      const fix = recording.fixes.find((candidate) => failing.includes(candidate.match));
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
