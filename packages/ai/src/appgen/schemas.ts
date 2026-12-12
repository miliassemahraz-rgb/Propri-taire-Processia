import { z } from 'zod';

/** Chemin d'un fichier du projet généré (relatif, sans commande ni échappement). */
export const projectPathSchema = z.string().min(1).max(240);

/**
 * Modification d'un fichier : contenu complet ou remplacement. Aucune commande n'existe dans ce
 * schéma : l'IA n'exécute rien, elle ne fait qu'écrire des fichiers (PO-304, ADR 0046).
 */
export const fileChangeSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('write'),
    path: projectPathSchema,
    content: z.string().max(400_000),
  }),
  z.object({
    op: z.literal('replace'),
    path: projectPathSchema,
    /** Texte exact à remplacer ; il doit apparaître une seule fois dans le fichier. */
    search: z.string().min(1).max(100_000),
    replacement: z.string().max(100_000),
  }),
  z.object({ op: z.literal('delete'), path: projectPathSchema }),
]);
export type FileChange = z.infer<typeof fileChangeSchema>;

export const planTaskSchema = z.object({
  key: z.string().regex(/^T\d{2,3}$/),
  title: z.string().min(1).max(160),
  description: z.string().min(1).max(2_000),
  /** Codes des éléments du modèle de l'application que la tâche réalise. */
  covers: z.array(z.string().min(1).max(40)).max(40),
  files: z
    .array(z.object({ path: projectPathSchema, action: z.enum(['create', 'modify']) }))
    .min(1)
    .max(30),
  /** Fichiers lus pour mémoire (voisins, exemples) et joints au contexte d'écriture. */
  readFiles: z.array(projectPathSchema).max(12).default([]),
  tests: z.array(z.string().min(1).max(200)).max(20).default([]),
});
export type PlanTask = z.infer<typeof planTaskSchema>;

export const codePlanSchema = z.object({
  summary: z.string().min(1).max(2_000),
  tasks: z.array(planTaskSchema).min(1).max(80),
});
export type CodePlan = z.infer<typeof codePlanSchema>;

export const codeWriteSchema = z.object({
  summary: z.string().min(1).max(1_000),
  changes: z.array(fileChangeSchema).max(40),
  /** Dépendances manquantes : signalées au consultant, jamais ajoutées par l'IA. */
  missingDependencies: z.array(z.string().min(1).max(214)).max(20).default([]),
});
export type CodeWrite = z.infer<typeof codeWriteSchema>;

export const codeFixSchema = codeWriteSchema;
export type CodeFix = CodeWrite;

// ---------------------------------------------------------------------------- code.review (WP-34)

export const REVIEW_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

/** Axes de la relecture (spécification 3.1, point 5). */
export const REVIEW_CATEGORIES = [
  'injection',
  'access_control',
  'secrets',
  'tenant_isolation',
  'model_conformity',
  'quality',
] as const;
export type ReviewCategory = (typeof REVIEW_CATEGORIES)[number];

export const reviewFindingSchema = z.object({
  severity: z.enum(REVIEW_SEVERITIES),
  category: z.enum(REVIEW_CATEGORIES),
  /** Fichier concerné (relatif au projet), quand le constat en désigne un. */
  path: projectPathSchema.optional(),
  title: z.string().min(1).max(160),
  detail: z.string().min(1).max(1_500),
  recommendation: z.string().min(1).max(800),
});
export type ReviewFinding = z.infer<typeof reviewFindingSchema>;

/**
 * Sortie de la relecture IA séparée. Elle ne modifie rien : aucune opération sur les fichiers
 * n'existe dans ce schéma, seulement des constats classés par gravité que le consultant lit.
 */
export const codeReviewSchema = z.object({
  summary: z.string().min(1).max(2_000),
  /** `blocking` : au moins un constat critique ou haut ; `concerns` : moyens ou bas ; `ok` : rien. */
  verdict: z.enum(['ok', 'concerns', 'blocking']),
  findings: z.array(reviewFindingSchema).max(60),
});
export type CodeReview = z.infer<typeof codeReviewSchema>;
