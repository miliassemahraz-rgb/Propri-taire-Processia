/**
 * Scénario factice du pipeline `testdata` (WP-37) : jeux de données fictifs déterministes, déduits
 * de la description des objets (types et valeurs permises des champs). Aucune donnée réelle : noms
 * génériques, courriels en `@exemple.test`.
 */
import type { TestdataDataset, TestdataFieldInput, TestdataInput } from '@processia/model';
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

function value(field: TestdataFieldInput, i: number): string | number {
  const label = canon(field.label);
  switch (field.type) {
    case 'date':
      // Cas 0 : échéance dépassée ; cas 1 et 2 : dates courantes.
      return `2026-${String(2 + i * 2).padStart(2, '0')}-1${i + 1}`;
    case 'amount': {
      const amount = [450, 1250.5, 3800][i % 3] as number;
      return field.max === undefined ? amount : Math.min(amount, field.max);
    }
    case 'number':
      return Math.max(field.min ?? 0, (i + 1) * 3);
    case 'enum':
      return field.enumValues?.[i % Math.max(field.enumValues.length, 1)]?.value ?? '';
    case 'reference':
      return NAMES[(i + 2) % NAMES.length] as string;
    case 'document':
      return `piece-${i + 1}.pdf`;
    default:
      if (/mail|courriel/.test(label)) return `contact${i + 1}@exemple.test`;
      if (/motif|commentaire|description|objet/.test(label)) {
        return REASONS[i % REASONS.length] as string;
      }
      if (/siren|siret|numero|code|reference/.test(label)) return `EX-${String(1000 + i)}`;
      return NAMES[i % NAMES.length] as string;
  }
}

function dataset(entity: TestdataInput['entities'][number], count: number): TestdataDataset {
  return {
    entityKey: entity.key,
    records: Array.from({ length: count }, (_, i) => {
      const values: Record<string, string | number> = {};
      for (const field of entity.fields) {
        // Un cas incomplet : le dernier enregistrement laisse vides les champs facultatifs.
        if (!field.required && i === count - 1) continue;
        const v = value(field, i);
        values[field.key] =
          typeof v === 'string' && field.maxLength !== undefined ? v.slice(0, field.maxLength) : v;
      }
      return { label: `${entity.label} d'essai ${i + 1}`.slice(0, 120), values };
    }),
  };
}

export function pilotTestdataScenario(req: ScenarioRequest): unknown {
  const content = req.messages.find((m) => m.role === 'user')?.content ?? '';
  const match = DONNEES_RE.exec(content);
  if (match === null) throw new Error('testdata : entrée illisible.');
  const input = JSON.parse(match[1] as string) as TestdataInput;
  return {
    datasets: input.entities.map((entity) => dataset(entity, input.recordsPerEntity)),
  };
}

/** Scénarios factices de la recette, par nom de pipeline. */
export const PILOT_RECETTE_SCENARIOS: Record<string, (req: ScenarioRequest) => unknown> = {
  testdata: pilotTestdataScenario,
};
