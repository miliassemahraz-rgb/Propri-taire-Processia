import { z } from 'zod';
import { loadPrompt } from '../prompts.js';
import type { PipelineDef } from '../runner.js';
import { DONNEES_CLOSE, DONNEES_OPEN } from './extraction.js';

const text = z.string().min(1);

// ------------------------------------------------------------------ entrée

export interface GainRatioInput {
  id: string;
  label: string;
  unit: string;
  low: number;
  high: number;
  source: string;
}

export interface GainIndicatorInput {
  code: string;
  label: string;
  /** Code de l'élément mesuré. */
  target: string;
  measure: string;
  /** Valeur en texte : « 120 » ou « 80–150 ». */
  value: string;
  unit: string;
}

/**
 * Entrée de `gain.parameters` : une optimisation (ce qu'elle change, les constats qu'elle traite),
 * les indicateurs du modèle dans son périmètre et le catalogue de ratios standards.
 */
export interface GainInput {
  optimisation: {
    label: string;
    description?: string;
    automationType?: string;
    capabilities: string[];
    changes: string[];
    findings: { type: string; label: string }[];
  };
  indicators: GainIndicatorInput[];
  ratios: GainRatioInput[];
}

// ------------------------------------------------------------------ sortie

const parameter = z.object({
  low: z.number().nonnegative(),
  high: z.number().nonnegative(),
  /** `standard_ratio` : `ref` = id du ratio ; `model_indicator` : `ref` = code de l'indicateur ; `ai` : estimation. */
  origin: z.enum(['standard_ratio', 'model_indicator', 'ai']),
  ref: text.optional(),
});
export type GainParameterDraft = z.infer<typeof parameter>;

export const gainOutputSchema = z.object({
  /** Occurrences par an. */
  volume: parameter,
  /** Minutes manuelles par occurrence, avant l'optimisation. */
  duration: parameter,
  /** Part du temps évitée (0 à 1). */
  share: parameter,
  /** Taux d'erreur par occurrence (0 à 1), si l'optimisation évite des erreurs. */
  errorRate: parameter.optional(),
  /** Coût horaire chargé (€/h). */
  hourlyCost: parameter,
  rationale: text,
});
export type GainOutput = z.infer<typeof gainOutputSchema>;

/** Contrôle sémantique : références connues, bornes ordonnées, parts entre 0 et 1. */
export function checkGainParameters(
  output: GainOutput,
  input: GainInput,
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  const ratios = new Set(input.ratios.map((r) => r.id));
  const indicators = new Set(input.indicators.map((i) => i.code));
  const entries: [string, GainParameterDraft | undefined, number | null][] = [
    ['volume', output.volume, null],
    ['duration', output.duration, null],
    ['share', output.share, 1],
    ['errorRate', output.errorRate, 1],
    ['hourlyCost', output.hourlyCost, null],
  ];
  for (const [name, p, max] of entries) {
    if (p === undefined) continue;
    if (p.high < p.low) {
      issues.push({
        path: `${name}`,
        message: `La borne haute de « ${name} » est inférieure à la basse.`,
      });
    }
    if (max !== null && p.high > max) {
      issues.push({ path: `${name}`, message: `« ${name} » ne peut pas dépasser ${max}.` });
    }
    if (p.origin === 'standard_ratio' && (p.ref === undefined || !ratios.has(p.ref))) {
      issues.push({ path: `${name}.ref`, message: `Ratio inconnu : « ${p.ref ?? ''} ».` });
    }
    if (p.origin === 'model_indicator' && (p.ref === undefined || !indicators.has(p.ref))) {
      issues.push({ path: `${name}.ref`, message: `Indicateur inconnu : « ${p.ref ?? ''} ».` });
    }
  }
  return issues;
}

// ------------------------------------------------------------------ pipeline

const donnees = (value: unknown): string =>
  `${DONNEES_OPEN}\n${JSON.stringify(value)}\n${DONNEES_CLOSE}`;

/** `gain.parameters` (spécification 4.4) : paramètres du calcul de gain ; le calcul est déterministe. */
export const gainParametersPipeline: PipelineDef<GainInput, GainOutput> = {
  name: 'gain.parameters',
  version: '1',
  schemaName: 'GainParameters',
  outputSchema: gainOutputSchema,
  buildRequest: (input) => ({
    system: loadPrompt('gain.parameters'),
    context: `Optimisation « ${input.optimisation.label} ».`,
    messages: [{ role: 'user', content: donnees(input) }],
    maxOutputTokens: 2_000,
    effort: 'low',
  }),
  semanticCheck: (output, input) => checkGainParameters(output, input),
};
