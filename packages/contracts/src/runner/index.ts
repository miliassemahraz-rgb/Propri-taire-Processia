import { z } from 'zod';

/**
 * Contrat du runner (WP-32, ADR 0042) : tâches envoyées dans la file pg-boss `appgen.run` et
 * rapports rendus. Le runner exécute du code non fiable écrit par l'IA : une tâche ne contient
 * donc ni commande libre ni secret, seulement une référence à l'espace de travail, une liste de
 * commandes choisies dans un catalogue fermé et des limites.
 */

/** Nom de la file pg-boss consommée par le runner. */
export const RUNNER_QUEUE = 'appgen.run';

/** Commandes du catalogue. `script` lance un script nommé du `package.json` du projet. */
export const RUNNER_COMMANDS = [
  'install',
  'typecheck',
  'lint',
  'test',
  'build',
  'e2e',
  'a11y',
  'script',
] as const;
export type RunnerCommand = (typeof RUNNER_COMMANDS)[number];

/** Services éphémères démarrés en conteneurs voisins, sur le réseau interne de la tâche. */
export const RUNNER_SERVICES = ['postgres', 'minio'] as const;
export type RunnerService = (typeof RUNNER_SERVICES)[number];

/** Chemin relatif sûr (sans `..`, sans chemin absolu, sans caractère de contrôle). */
export const relativePathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/, 'chemin relatif attendu')
  .refine((value) => !value.split('/').some((part) => part === '..' || part === '.'), {
    message: 'chemin relatif attendu',
  });

const scriptNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9:_-]*$/, 'nom de script invalide');

/** Une étape : une commande du catalogue, éventuellement bornée plus court que le défaut. */
export const runnerStepSchema = z
  .object({
    command: z.enum(RUNNER_COMMANDS),
    /** Nom du script du `package.json` ; obligatoire (et seulement valable) pour `script`. */
    script: scriptNameSchema.optional(),
    timeoutSeconds: z.number().int().min(1).max(3600).optional(),
    /** Fichiers JSON (chemins relatifs à l'espace de travail) à joindre au rapport de l'étape. */
    reports: z.array(relativePathSchema).max(10).default([]),
  })
  .refine((step) => (step.command === 'script') === (step.script !== undefined), {
    message: 'script est obligatoire pour la commande « script » et interdit sinon',
    path: ['script'],
  });
export type RunnerStep = z.infer<typeof runnerStepSchema>;

/** Limites demandées ; le runner les borne par ses plafonds de configuration. */
export const runnerLimitsSchema = z.object({
  memoryMb: z.number().int().min(64).max(16_384).optional(),
  cpus: z.number().min(0.1).max(16).optional(),
  pids: z.number().int().min(16).max(8192).optional(),
  /** Taille de l'espace de travail (volume en mémoire vive, voir ADR 0042). */
  diskMb: z.number().int().min(16).max(16_384).optional(),
  /** Durée totale de la tâche, toutes étapes comprises. */
  taskTimeoutSeconds: z.number().int().min(5).max(7200).optional(),
});
export type RunnerLimits = z.infer<typeof runnerLimitsSchema>;

/** Origine de l'espace de travail : archive `.tar.gz` dans S3 (`local` : développement et tests). */
export const runnerSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('s3'),
    key: z.string().min(1).max(1024),
    /** Absent : bucket des artefacts. */
    bucket: z.string().min(1).max(100).optional(),
  }),
  z.object({ kind: z.literal('local'), path: z.string().min(1).max(1024) }),
]);
export type RunnerSource = z.infer<typeof runnerSourceSchema>;

const slugSchema = z
  .string()
  .min(3)
  .max(32)
  .regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, 'identifiant en minuscules, chiffres et tirets');

/** Dépendance hors liste blanche ajoutée par décision du consultant (tracée dans le rapport). */
export const dependencyNameSchema = z
  .string()
  .min(1)
  .max(214)
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, 'nom de paquet npm invalide');

export const runnerChecksTaskSchema = z.object({
  kind: z.literal('checks'),
  taskId: z.string().uuid(),
  missionId: z.string().uuid(),
  /** Identifiant de la révision (commit) de l'espace de travail ; informatif, recopié au rapport. */
  revision: z.string().max(80).optional(),
  source: runnerSourceSchema,
  steps: z.array(runnerStepSchema).min(1).max(20),
  /** `true` : les étapes suivantes s'exécutent même si une étape échoue (sauf après `install`). */
  keepGoing: z.boolean().default(false),
  /** Fichiers ou dossiers à archiver en fin de tâche (`artifacts.tgz` dans S3). */
  collect: z.array(relativePathSchema).max(10).default([]),
  services: z.array(z.enum(RUNNER_SERVICES)).max(2).default([]),
  /** Buckets créés dans MinIO si le service `minio` est demandé. */
  buckets: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9-]{2,62}$/))
    .max(5)
    .default([]),
  /** Décisions du consultant : paquets ajoutés à la liste blanche pour cette tâche. */
  allowDependencies: z.array(dependencyNameSchema).max(50).default([]),
  limits: runnerLimitsSchema.default({}),
});
export type RunnerChecksTask = z.infer<typeof runnerChecksTaskSchema>;

export const runnerRecetteStartTaskSchema = z.object({
  kind: z.literal('recette.start'),
  taskId: z.string().uuid(),
  missionId: z.string().uuid(),
  /** Nom de projet compose (le runner le préfixe) ; unique par environnement. */
  projectName: slugSchema,
  /** Port de l'hôte (127.0.0.1) ; absent : premier port libre de la plage du runner. */
  port: z.number().int().min(1024).max(65_535).optional(),
  /** Contenu du fichier compose (images déjà construites, voir ADR 0043). */
  compose: z
    .string()
    .min(10)
    .max(256 * 1024),
  /** Service et port interne exposés sur le port de l'hôte. */
  entry: z.object({
    service: z.string().min(1).max(63),
    port: z.number().int().min(1).max(65_535),
  }),
  readiness: z
    .object({
      path: z.string().startsWith('/').max(200).default('/'),
      timeoutSeconds: z.number().int().min(1).max(600).default(120),
    })
    .default({ path: '/', timeoutSeconds: 120 }),
  /** Durée de vie maximale ; au-delà, le runner détruit l'environnement. */
  ttlSeconds: z.number().int().min(60).max(86_400).optional(),
});
export type RunnerRecetteStartTask = z.infer<typeof runnerRecetteStartTaskSchema>;

export const runnerRecetteStopTaskSchema = z.object({
  kind: z.literal('recette.stop'),
  taskId: z.string().uuid(),
  missionId: z.string().uuid(),
  projectName: slugSchema,
});
export type RunnerRecetteStopTask = z.infer<typeof runnerRecetteStopTaskSchema>;

export const runnerTaskSchema = z.discriminatedUnion('kind', [
  runnerChecksTaskSchema,
  runnerRecetteStartTaskSchema,
  runnerRecetteStopTaskSchema,
]);
export type RunnerTask = z.infer<typeof runnerTaskSchema>;

// ---------------------------------------------------------------------------------------------
// Rapports

/** Motifs de refus avant toute exécution (le code n'a alors pas tourné). */
export const RUNNER_REFUSAL_CODES = [
  'DEPENDENCY_NOT_ALLOWED',
  'DEPENDENCY_SPEC_FORBIDDEN',
  'PACKAGE_JSON_INVALID',
  'SOURCE_REFUSED',
  'SOURCE_TOO_LARGE',
  'COMPOSE_INVALID',
  'COMPOSE_FORBIDDEN',
  'IMAGE_NOT_ALLOWED',
  'PORT_UNAVAILABLE',
  'PROJECT_UNKNOWN',
  'PROJECT_EXISTS',
] as const;
export type RunnerRefusalCode = (typeof RUNNER_REFUSAL_CODES)[number];

export const runnerRefusalSchema = z.object({
  code: z.enum(RUNNER_REFUSAL_CODES),
  /** Objet du refus : nom de paquet, service, chemin. */
  subject: z.string().max(300),
  detail: z.string().max(500),
});
export type RunnerRefusal = z.infer<typeof runnerRefusalSchema>;

export const RUNNER_STEP_STATUSES = ['passed', 'failed', 'timeout', 'oom', 'skipped'] as const;
export type RunnerStepStatus = (typeof RUNNER_STEP_STATUSES)[number];

export const runnerStepReportSchema = z.object({
  command: z.enum(RUNNER_COMMANDS),
  script: z.string().optional(),
  status: z.enum(RUNNER_STEP_STATUSES),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  /** Fin des sorties (tronquées : début et fin conservés). */
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  /** Fichiers JSON demandés : contenu analysé, ou `null` s'il manque ou n'est pas du JSON. */
  reports: z.record(z.string(), z.unknown()),
});
export type RunnerStepReport = z.infer<typeof runnerStepReportSchema>;

export const RUNNER_CHECKS_STATUSES = ['passed', 'failed', 'timeout', 'refused', 'error'] as const;
export type RunnerChecksStatus = (typeof RUNNER_CHECKS_STATUSES)[number];

export const runnerChecksReportSchema = z.object({
  kind: z.literal('checks'),
  taskId: z.string().uuid(),
  missionId: z.string().uuid(),
  revision: z.string().optional(),
  status: z.enum(RUNNER_CHECKS_STATUSES),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  image: z.string(),
  /** Limites réellement appliquées (après plafonnement). */
  limits: z.object({
    memoryMb: z.number(),
    cpus: z.number(),
    pids: z.number(),
    diskMb: z.number(),
    taskTimeoutSeconds: z.number(),
  }),
  steps: z.array(runnerStepReportSchema),
  refusals: z.array(runnerRefusalSchema),
  /** Paquets ajoutés par décision du consultant et réellement déclarés par le projet. */
  extraDependencies: z.array(z.string()),
  services: z.array(z.enum(RUNNER_SERVICES)),
  /** Clé S3 de l'archive des fichiers demandés (`collect`), si elle existe. */
  artifactsKey: z.string().optional(),
  /** Message d'erreur du runner lui-même (jamais du contenu du projet). */
  error: z.string().optional(),
});
export type RunnerChecksReport = z.infer<typeof runnerChecksReportSchema>;

export const RUNNER_ENV_STATUSES = ['running', 'stopped', 'failed', 'refused'] as const;
export type RunnerEnvStatus = (typeof RUNNER_ENV_STATUSES)[number];

export const runnerRecetteReportSchema = z.object({
  kind: z.enum(['recette.start', 'recette.stop']),
  taskId: z.string().uuid(),
  missionId: z.string().uuid(),
  status: z.enum(RUNNER_ENV_STATUSES),
  projectName: z.string(),
  /** Port de l'hôte, URL de l'application et date d'expiration (démarrage réussi). */
  port: z.number().int().optional(),
  url: z.string().optional(),
  expiresAt: z.string().optional(),
  refusals: z.array(runnerRefusalSchema),
  error: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string(),
});
export type RunnerRecetteReport = z.infer<typeof runnerRecetteReportSchema>;

export const runnerReportSchema = z.union([runnerChecksReportSchema, runnerRecetteReportSchema]);
export type RunnerReport = z.infer<typeof runnerReportSchema>;

/**
 * Préfixe des clés S3 des archives d'espace de travail d'une mission : le runner refuse une source
 * S3 hors de ce préfixe (cloisonnement des missions, ADR 0003).
 */
export function workspaceKeyPrefix(missionId: string): string {
  return `workspaces/${missionId}/`;
}

/** Clé S3 (bucket des artefacts) du rapport d'une tâche, cloisonnée par mission. */
export function runnerReportKey(missionId: string, taskId: string): string {
  return `runner/${missionId}/${taskId}/report.json`;
}

/** Clé S3 de l'archive des fichiers collectés d'une tâche. */
export function runnerArtifactsKey(missionId: string, taskId: string): string {
  return `runner/${missionId}/${taskId}/artifacts.tgz`;
}
