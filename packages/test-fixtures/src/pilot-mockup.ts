/**
 * Scénario factice du pipeline `mockup` (WP-30) : contenu illustratif déterministe d'un lot
 * d'écrans, déduit de leur description (champs, types, rôles). Données strictement fictives.
 */
import type { MockupScreenContent, MockupScreenInput } from '@processia/model';
import type { ScenarioRequest } from './pilot.js';

const DONNEES_RE = /<donnees>\n([\s\S]*?)\n<\/donnees>/;

const NAMES = ['Société Exemple', 'Dupont Démo', 'Atelier Fictif', 'Martin Test', 'Cabinet Modèle'];
const REASONS = [
  'Relevé bancaire manquant',
  'Facture fournisseur à fournir',
  'Justificatif de frais à compléter',
  'Contrat de location à joindre',
];

const canon = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

type SampleField = { label: string; type: string; enumValues?: { value: string; label: string }[] };

function sample(f: SampleField, i: number): string {
  const label = canon(f.label);
  switch (f.type) {
    case 'date':
      return `2026-0${3 + i}-1${i}`;
    case 'amount':
      return `${(i + 1) * 450 + 800},00 €`;
    case 'number':
      return String((i + 1) * 3);
    case 'enum':
      return f.enumValues?.[i % Math.max(f.enumValues.length, 1)]?.label ?? '—';
    case 'reference':
      return NAMES[(i + 2) % NAMES.length] as string;
    case 'document':
      return `piece-${i + 1}.pdf`;
    default:
      if (/mail|courriel/.test(label)) return `contact${i + 1}@exemple.test`;
      if (/motif|commentaire|description|objet/.test(label))
        return REASONS[i % REASONS.length] as string;
      if (/ref|numero|code|dossier/.test(label)) return `REF-2026-00${i + 1}`;
      if (/nom|raison|client|societe|libelle/.test(label)) return NAMES[i % NAMES.length] as string;
      return `${f.label} ${i + 1}`;
  }
}

const INTRO: Record<string, string> = {
  list: 'Retrouvez ici les éléments à traiter, recherchez-les et ouvrez-les en un clic.',
  detail: 'Consultez toutes les informations du dossier et faites-le avancer dans son circuit.',
  form: 'Renseignez les informations demandées ; les champs obligatoires sont signalés.',
  tasks: 'Vos tâches du moment, avec leur échéance : traitez d’abord celles qui sont en retard.',
  dashboard: 'Suivez en un coup d’œil les indicateurs de l’activité et leurs seuils d’alerte.',
};

function screenContent(screen: MockupScreenInput): MockupScreenContent {
  const entity = screen.entity;
  const rows =
    entity === undefined
      ? []
      : [0, 1, 2].map((i) => Object.fromEntries(entity.fields.map((f) => [f.key, sample(f, i)])));
  const name = (entity?.label ?? screen.label).toLowerCase();
  const actions =
    screen.type === 'list'
      ? [
          { label: `Nouveau : ${name}`.slice(0, 40), primary: true },
          { label: 'Exporter', primary: false },
        ]
      : screen.type === 'form'
        ? []
        : screen.type === 'dashboard'
          ? [{ label: 'Actualiser', primary: false }]
          : [];
  return {
    code: screen.code,
    intro: `${screen.label} : ${INTRO[screen.type] ?? INTRO['list']}`.slice(0, 300),
    emptyMessage: `Aucun élément pour le moment : ${name}.`.slice(0, 200),
    actions,
    rows,
  };
}

export function pilotMockupScenario(req: ScenarioRequest): unknown {
  const content = req.messages.find((m) => m.role === 'user')?.content ?? '';
  const match = DONNEES_RE.exec(content);
  if (match === null) throw new Error('mockup : entrée illisible.');
  const input = JSON.parse(match[1] as string) as { screens: MockupScreenInput[] };
  return { screens: input.screens.map(screenContent) };
}
