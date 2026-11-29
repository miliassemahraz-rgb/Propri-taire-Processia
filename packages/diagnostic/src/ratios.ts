import ratiosJson from './ratios.fr.json' with { type: 'json' };

/**
 * Catalogue de « ratios standards » des gains (CDC 4.5, [PO-8]) : durées types, parts de temps
 * évitées, taux d'erreur, coût horaire. Chaque ratio porte sa source ; les valeurs sont des ordres
 * de grandeur à valider par le PO.
 */
export interface Ratio {
  id: string;
  label: string;
  unit: string;
  low: number;
  high: number;
  source: string;
}

function parseCatalog(json: unknown): Ratio[] {
  const root = json as { version?: unknown; ratios?: unknown };
  if (root.version !== 1 || !Array.isArray(root.ratios)) {
    throw new Error('Catalogue de ratios invalide : version ou liste manquante.');
  }
  const ids = new Set<string>();
  return root.ratios.map((raw: unknown, index) => {
    const r = raw as Partial<Ratio>;
    if (
      typeof r.id !== 'string' ||
      typeof r.label !== 'string' ||
      typeof r.unit !== 'string' ||
      typeof r.source !== 'string' ||
      typeof r.low !== 'number' ||
      typeof r.high !== 'number' ||
      r.low < 0 ||
      r.high < r.low ||
      r.source.trim() === ''
    ) {
      throw new Error(`Catalogue de ratios invalide : entrée ${index}.`);
    }
    if (ids.has(r.id)) throw new Error(`Catalogue de ratios invalide : doublon ${r.id}.`);
    ids.add(r.id);
    return { id: r.id, label: r.label, unit: r.unit, low: r.low, high: r.high, source: r.source };
  });
}

export const RATIOS: readonly Ratio[] = parseCatalog(ratiosJson);

export const getRatio = (id: string): Ratio | undefined => RATIOS.find((r) => r.id === id);

/** Coût horaire chargé par défaut (€/h, PO-8). */
export const DEFAULT_HOURLY_COST_EUR = (getRatio('hourly_cost_eur') as Ratio).low;
