import {
  getCapability,
  type CalcAssumption,
  type EffortEstimate,
  type GainEstimate,
  type Range,
} from '@processia/model';

/**
 * Calcul déterministe des gains et des notes (spécification 2.4, 4.4, CDC 4.5). L'IA propose des
 * paramètres avec leur origine (`gain.parameters`) ; le calcul, les fourchettes, la formule et les
 * notes sont du code : mêmes paramètres, même résultat.
 */

export type GainParameterName = 'volume' | 'duration' | 'share' | 'error_rate' | 'hourly_cost';
export const GAIN_PARAMETER_NAMES: readonly GainParameterName[] = [
  'volume',
  'duration',
  'share',
  'error_rate',
  'hourly_cost',
];

/** Un paramètre de calcul : une fourchette (bas = haut quand la valeur est connue) et son origine. */
export interface GainParameter {
  low: number;
  high: number;
  origin: CalcAssumption['origin'];
  /** Identifiant du ratio du catalogue, ou identifiant de l'indicateur du modèle. */
  ref?: string;
}

export interface GainParameters {
  /** Occurrences par an. */
  volume: GainParameter;
  /** Minutes manuelles par occurrence. */
  duration: GainParameter;
  /** Part du temps évitée par l'optimisation (0 à 1). */
  share: GainParameter;
  /** Taux d'erreur par occurrence (0 à 1) ; absent : aucune erreur évitée n'est comptée. */
  errorRate?: GainParameter;
  /** Coût horaire chargé (€/h). */
  hourlyCost: GainParameter;
}

export class GainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GainError';
  }
}

const PARAMETER_META: Record<GainParameterName, { label: string; unit: string }> = {
  volume: { label: 'Volume annuel', unit: 'occurrences/an' },
  duration: { label: 'Durée manuelle par occurrence', unit: 'min' },
  share: { label: 'Part du temps évitée', unit: 'part' },
  error_rate: { label: 'Taux d’erreur par occurrence', unit: 'part' },
  hourly_cost: { label: 'Coût horaire chargé', unit: '€/h' },
};
export const gainParameterLabel = (name: GainParameterName): string => PARAMETER_META[name].label;

/** Texte de la formule, affiché avec les hypothèses (CDC 4.5). */
export const GAIN_FORMULA =
  'Heures évitées par an = volume annuel × durée manuelle (min) × part évitée ÷ 60 ; ' +
  'coût évité = heures évitées × coût horaire ; ' +
  'erreurs évitées = volume annuel × part évitée × taux d’erreur. ' +
  'Bornes basse et haute calculées avec les valeurs basses, puis hautes, de chaque hypothèse.';

/** Seuils (€/an, sur le coût annuel médian) des notes de gain 2, 3, 4 et 5 ([PO-9]). */
export const GAIN_SCORE_THRESHOLDS_EUR: readonly [number, number, number, number] = [
  500, 2_000, 5_000, 15_000,
];

export function gainScore(medianCostEur: number): 1 | 2 | 3 | 4 | 5 {
  let score = 1;
  for (const threshold of GAIN_SCORE_THRESHOLDS_EUR) {
    if (medianCostEur >= threshold) score += 1;
  }
  return score as 1 | 2 | 3 | 4 | 5;
}

const round = (value: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

function check(name: GainParameterName, p: GainParameter, max?: number): void {
  const { label } = PARAMETER_META[name];
  if (!Number.isFinite(p.low) || !Number.isFinite(p.high)) {
    throw new GainError(`« ${label} » n'est pas un nombre.`);
  }
  if (p.low < 0 || p.high < p.low) {
    throw new GainError(
      `« ${label} » : la borne basse doit être positive et inférieure à la haute.`,
    );
  }
  if (max !== undefined && p.high > max) {
    throw new GainError(`« ${label} » ne peut pas dépasser ${max}.`);
  }
}

/** Hypothèses de calcul affichées : une ligne par valeur, deux (bas, haut) si la valeur est une fourchette. */
export function toAssumptions(parameters: GainParameters): CalcAssumption[] {
  const out: CalcAssumption[] = [];
  const push = (name: GainParameterName, p: GainParameter | undefined): void => {
    if (p === undefined) return;
    const { label, unit } = PARAMETER_META[name];
    const common = {
      unit,
      origin: p.origin,
      ...(p.ref === undefined ? {} : { ref: p.ref }),
    };
    if (p.low === p.high) out.push({ label, value: p.low, ...common });
    else {
      out.push({ label: `${label} (bas)`, value: p.low, ...common });
      out.push({ label: `${label} (haut)`, value: p.high, ...common });
    }
  };
  push('volume', parameters.volume);
  push('duration', parameters.duration);
  push('share', parameters.share);
  push('error_rate', parameters.errorRate);
  push('hourly_cost', parameters.hourlyCost);
  return out;
}

/** Relit les paramètres d'une estimation (inverse de `toAssumptions`) ; `null` si elle est incomplète. */
export function parseAssumptions(assumptions: readonly CalcAssumption[]): GainParameters | null {
  const read = (name: GainParameterName): GainParameter | undefined => {
    const { label } = PARAMETER_META[name];
    const exact = assumptions.find((a) => a.label === label);
    if (exact !== undefined) {
      return {
        low: exact.value,
        high: exact.value,
        origin: exact.origin,
        ...(exact.ref === undefined ? {} : { ref: exact.ref }),
      };
    }
    const low = assumptions.find((a) => a.label === `${label} (bas)`);
    const high = assumptions.find((a) => a.label === `${label} (haut)`);
    if (low === undefined || high === undefined) return undefined;
    return {
      low: low.value,
      high: high.value,
      origin: low.origin,
      ...(low.ref === undefined ? {} : { ref: low.ref }),
    };
  };
  const volume = read('volume');
  const duration = read('duration');
  const share = read('share');
  const hourlyCost = read('hourly_cost');
  if (
    volume === undefined ||
    duration === undefined ||
    share === undefined ||
    hourlyCost === undefined
  ) {
    return null;
  }
  const errorRate = read('error_rate');
  return { volume, duration, share, hourlyCost, ...(errorRate === undefined ? {} : { errorRate }) };
}

/**
 * Gain annuel d'une optimisation : heures, coût et erreurs évitées, en fourchettes, avec les
 * hypothèses et la formule appliquée. La note de gain (1 à 5) vient du coût annuel médian.
 */
export function computeGain(parameters: GainParameters): GainEstimate {
  check('volume', parameters.volume);
  check('duration', parameters.duration);
  check('share', parameters.share, 1);
  check('hourly_cost', parameters.hourlyCost);
  if (parameters.errorRate !== undefined) check('error_rate', parameters.errorRate, 1);

  const hours = (bound: 'low' | 'high'): number =>
    (parameters.volume[bound] * parameters.duration[bound] * parameters.share[bound]) / 60;
  const time: Range = {
    low: round(hours('low'), 1),
    high: round(hours('high'), 1),
    unit: 'h/an',
  };
  const cost: Range = {
    low: Math.round(hours('low') * parameters.hourlyCost.low),
    high: Math.round(hours('high') * parameters.hourlyCost.high),
    unit: '€/an',
  };
  const errorRate = parameters.errorRate;
  const errors: Range | undefined =
    errorRate === undefined
      ? undefined
      : {
          low: round(parameters.volume.low * parameters.share.low * errorRate.low, 1),
          high: round(parameters.volume.high * parameters.share.high * errorRate.high, 1),
          unit: 'erreurs/an',
        };
  return {
    timeHoursPerYear: time,
    costEurPerYear: cost,
    ...(errors === undefined ? {} : { errorsAvoidedPerYear: errors }),
    assumptions: toAssumptions(parameters),
    formula: GAIN_FORMULA,
    score: gainScore((cost.low + cost.high) / 2),
  };
}

export interface GainPatch {
  parameter: GainParameterName;
  low?: number;
  high?: number;
}

/**
 * Corrige une hypothèse d'une estimation existante (ajustement par dialogue) et recalcule : la
 * valeur devient une hypothèse du consultant. `low` seul fixe une valeur unique ; les deux fixent
 * une fourchette.
 */
export function applyGainPatch(gain: GainEstimate, patch: GainPatch): GainEstimate {
  const parameters = parseAssumptions(gain.assumptions);
  if (parameters === null) {
    throw new GainError(
      'Cette estimation n’a pas d’hypothèses exploitables : elle ne se recalcule pas.',
    );
  }
  if (patch.low === undefined && patch.high === undefined) {
    throw new GainError('Une valeur est nécessaire.');
  }
  const low = patch.low ?? (patch.high as number);
  const high = patch.high ?? low;
  const next: GainParameter = { low, high, origin: 'consultant' };
  switch (patch.parameter) {
    case 'volume':
      parameters.volume = next;
      break;
    case 'duration':
      parameters.duration = next;
      break;
    case 'share':
      parameters.share = next;
      break;
    case 'error_rate':
      parameters.errorRate = next;
      break;
    case 'hourly_cost':
      parameters.hourlyCost = next;
      break;
  }
  return computeGain(parameters);
}

// ------------------------------------------------------------------ effort

type Driver = EffortEstimate['drivers'][number];

/** Poids d'un facteur d'effort : configuration < changement d'organisation < intégration < extension. */
export const EFFORT_DRIVER_WEIGHT: Record<Driver, number> = {
  engine_configuration: 1,
  organisational_change: 2,
  data_migration: 2,
  integration: 3,
  new_extension: 4,
};

/**
 * Note d'effort (1 à 5, [PO-9]) : le plus lourd des facteurs et de l'effort indicatif des
 * capacités du moteur utilisées, plus un point quand trois facteurs au moins se cumulent.
 */
export function effortScore(
  drivers: readonly Driver[],
  capabilityIds: readonly string[] = [],
): 1 | 2 | 3 | 4 | 5 {
  const heaviest = Math.max(1, ...drivers.map((d) => EFFORT_DRIVER_WEIGHT[d]));
  const capability = Math.max(1, ...capabilityIds.map((id) => getCapability(id)?.effort ?? 1));
  const bonus = new Set(drivers).size >= 3 ? 1 : 0;
  return Math.min(5, Math.max(heaviest, capability) + bonus) as 1 | 2 | 3 | 4 | 5;
}

export function buildEffort(
  drivers: readonly Driver[],
  capabilityIds: readonly string[],
  justification: string,
): EffortEstimate {
  return {
    score: effortScore(drivers, capabilityIds),
    justification,
    drivers: [...new Set(drivers)],
  };
}
