import { EFFORT_DRIVERS, ENGINE_CAPABILITY_IDS, findDependencyCycle } from '@processia/model';
import { z } from 'zod';
import { loadPrompt } from '../prompts.js';
import type { PipelineDef } from '../runner.js';
import type { DiagnosticInput } from './diagnostic.js';
import { DONNEES_CLOSE, DONNEES_OPEN } from './extraction.js';
import { changeActionSchema } from './model-edit.js';

const text = z.string().min(1);

// ------------------------------------------------------------------ entrée

/** Constat confirmé par le consultant, à traiter (spécification 4.4, `optimisation.propose`). */
export interface OptimisationFindingInput {
  code: string;
  type: string;
  family: string;
  label: string;
  evidence: string;
  severity: number;
  /** Codes des éléments localisés. */
  locations: string[];
}

export interface OptimisationCapabilityInput {
  id: string;
  type: string;
  label: string;
  description: string;
  /** Effort indicatif de 1 à 5. */
  effort: number;
}

/**
 * Entrée de `optimisation.propose` : un macroprocessus de l'AS-IS validé (contexte réduit, risque
 * R-2) avec ses constats confirmés encore sans optimisation, le catalogue des capacités du moteur,
 * les acteurs connus et les optimisations déjà proposées (dépendances possibles).
 */
export interface OptimisationInput extends Omit<DiagnosticInput, 'known'> {
  findings: OptimisationFindingInput[];
  actors: { label: string; category: string }[];
  capabilities: OptimisationCapabilityInput[];
  existing: { code: string; label: string; findings: string[] }[];
}

// ------------------------------------------------------------------ sortie

export const AUTOMATION_KINDS = [
  'rules_notifications',
  'documents',
  'integration',
  'ai_agent',
  'organisational',
] as const;

export const optimisationDraftSchema = z.object({
  /** Clé locale au lot (« A », « B »…) : les autres optimisations s'en servent pour en dépendre. */
  key: text.max(12),
  label: text.max(160),
  description: text.optional(),
  /** Codes des constats traités (au moins un). */
  findings: z.array(text).min(1).max(12),
  automationType: z.enum(AUTOMATION_KINDS).optional(),
  /** Capacités du moteur mobilisées : uniquement des identifiants du catalogue. */
  capabilities: z.array(z.enum(ENGINE_CAPABILITY_IDS)).max(4),
  /** Modifications de l'AS-IS, en actions de haut niveau (traduites en ChangeSet par du code). */
  changes: z.array(changeActionSchema).min(1).max(6),
  /** Clés d'autres optimisations du lot, ou codes d'optimisations déjà proposées. */
  dependsOn: z.array(text).max(4),
  effort: z.object({
    drivers: z.array(z.enum(EFFORT_DRIVERS)).min(1).max(5),
    justification: text,
  }),
  /** Pourquoi cette optimisation traite ces constats. */
  rationale: text,
});
export type OptimisationDraft = z.infer<typeof optimisationDraftSchema>;

export const optimisationOutputSchema = z.object({
  optimisations: z.array(optimisationDraftSchema).max(8),
  rationale: text,
});
export type OptimisationOutput = z.infer<typeof optimisationOutputSchema>;

/** Contrôle sémantique : constats connus, clés uniques, dépendances connues et sans cycle. */
export function checkOptimisations(
  output: OptimisationOutput,
  input: OptimisationInput,
): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  const findingCodes = new Set(input.findings.map((f) => f.code));
  const existing = new Set(input.existing.map((e) => e.code));
  const keys = new Set<string>();
  output.optimisations.forEach((o, i) => {
    if (keys.has(o.key)) {
      issues.push({ path: `optimisations.${i}.key`, message: `Clé « ${o.key} » déjà utilisée.` });
    }
    keys.add(o.key);
    for (const code of o.findings) {
      if (!findingCodes.has(code)) {
        issues.push({
          path: `optimisations.${i}.findings`,
          message: `« ${code} » n'est pas un constat à traiter du macroprocessus ${input.macro.code}.`,
        });
      }
    }
  });
  output.optimisations.forEach((o, i) => {
    for (const dep of o.dependsOn) {
      if (dep === o.key) {
        issues.push({
          path: `optimisations.${i}.dependsOn`,
          message: `L'optimisation « ${o.key} » ne peut pas dépendre d'elle-même.`,
        });
      } else if (!keys.has(dep) && !existing.has(dep)) {
        issues.push({
          path: `optimisations.${i}.dependsOn`,
          message: `« ${dep} » n'est ni une clé de ce lot ni une optimisation existante.`,
        });
      }
    }
  });
  const cycle = findDependencyCycle(
    output.optimisations.map((o) => ({
      id: o.key,
      dependsOn: o.dependsOn.filter((d) => keys.has(d)),
    })),
  );
  if (cycle !== null) {
    issues.push({
      path: 'optimisations',
      message: `Cycle de dépendances : ${cycle.join(' → ')}.`,
    });
  }
  // Les actions désignent des codes du macroprocessus : la traduction en vérifie l'existence.
  return issues;
}

// ------------------------------------------------------------------ pipeline

const donnees = (value: unknown): string =>
  `${DONNEES_OPEN}\n${JSON.stringify(value)}\n${DONNEES_CLOSE}`;

/** `optimisation.propose` (spécification 4.4) : optimisations d'un macroprocessus, à partir des constats confirmés. */
export const optimisationProposePipeline: PipelineDef<OptimisationInput, OptimisationOutput> = {
  name: 'optimisation.propose',
  version: '1',
  schemaName: 'Optimisations',
  outputSchema: optimisationOutputSchema,
  buildRequest: (input) => ({
    system: loadPrompt('optimisation.propose'),
    context: `Macroprocessus ${input.macro.code} « ${input.macro.label} » de l'AS-IS validé : ${input.findings.length} constat(s) confirmé(s) à traiter.`,
    messages: [{ role: 'user', content: donnees(input) }],
    maxOutputTokens: 10_000,
    effort: 'medium',
  }),
  semanticCheck: (output, input) => checkOptimisations(output, input),
};

// ------------------------------------------------------------------ alternative après un refus

/**
 * Entrée de `optimisation.alternative` (spécification 4.4) : l'optimisation que le validateur a
 * refusée directement, son commentaire, les constats qu'elle traitait, et le contexte de
 * `optimisation.propose` ; `existing` ne contient ni l'optimisation refusée ni celles qui en
 * dépendent (refusées avec elle) : l'alternative ne peut pas en dépendre.
 */
export interface OptimisationAlternativeInput extends OptimisationInput {
  rejected: {
    code: string;
    label: string;
    description?: string;
    rationale?: string;
    automationType?: string;
    effortJustification: string;
    /** Codes des éléments que l'optimisation refusée modifiait. */
    touched: string[];
    /** Commentaire du validateur lors du refus (peut être vide). */
    validatorComment: string;
  };
}

/** Sortie : exactement une optimisation, qui traite les mêmes constats autrement. */
export const optimisationAlternativeOutputSchema = z.object({
  optimisations: z.array(optimisationDraftSchema).length(1),
  rationale: text,
});

/** `optimisation.alternative` : une autre manière de traiter le constat d'une optimisation refusée. */
export const optimisationAlternativePipeline: PipelineDef<
  OptimisationAlternativeInput,
  OptimisationOutput
> = {
  name: 'optimisation.alternative',
  version: '1',
  schemaName: 'OptimisationAlternative',
  outputSchema: optimisationAlternativeOutputSchema,
  buildRequest: (input) => ({
    system: loadPrompt('optimisation.alternative'),
    context: `Macroprocessus ${input.macro.code} « ${input.macro.label} » : alternative à l'optimisation refusée ${input.rejected.code} « ${input.rejected.label} ».`,
    messages: [{ role: 'user', content: donnees(input) }],
    maxOutputTokens: 6_000,
    effort: 'medium',
  }),
  semanticCheck: (output, input) => {
    const issues = checkOptimisations(output, input);
    const first = output.optimisations[0];
    if (first !== undefined && first.label.trim() === input.rejected.label.trim()) {
      issues.push({
        path: 'optimisations.0.label',
        message: 'L’alternative doit se distinguer de l’optimisation refusée (titre différent).',
      });
    }
    return issues;
  },
};
