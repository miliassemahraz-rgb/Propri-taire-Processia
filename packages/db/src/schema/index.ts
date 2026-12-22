import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { bytea, citext, createdAt, pk, tsvector, tstz, type Json } from './types.js';

// Valeurs des énumérations (spécification 3.2 et 2.7). Les contraintes CHECK correspondantes sont
// dans la migration SQL « contraintes » ; ces constantes servent aux types applicatifs.
export const GLOBAL_ROLES = ['admin', 'mission_manager', 'consultant', 'client_validator'] as const;
export const USER_STATUSES = ['invited', 'active', 'disabled'] as const;
export const MISSION_ROLES = ['manager', 'consultant', 'validator'] as const;
export const MISSION_PHASES = [
  'analysis',
  'mapping',
  'transformation',
  'application',
  'generation',
] as const;
export const AI_PROVIDERS = ['fake', 'anthropic'] as const;
export const VERSION_CHANGES = ['added', 'updated', 'removed', 'status'] as const;
export const PROPOSAL_STATUSES = ['pending', 'applied', 'discarded', 'stale'] as const;
export const DIALOGUE_THREADS = ['analysis', 'mapping', 'transformation'] as const;
export const DIALOGUE_ROLES = ['user', 'assistant', 'system'] as const;
export const SOURCE_KINDS = ['free_text', 'answer', 'document'] as const;
export const QUESTION_STATUSES = ['open', 'answered', 'skipped'] as const;
export const SUBMISSION_KINDS = ['analysis_dossier', 'as_is', 'to_be', 'app_design'] as const;
export const SUBMISSION_STATUSES = [
  'submitted',
  'validated',
  'superseded',
  'withdrawn',
  'closed',
  'refused',
] as const;
export const DECISION_VALUES = ['accepted', 'rejected'] as const;
export const DECISION_CAUSES = ['direct', 'cascade'] as const;
export const COMMENT_TARGETS = ['element', 'submission', 'optimisation', 'deliverable'] as const;
export const ARTIFACT_KINDS = ['docx', 'pdf', 'xlsx', 'bpmn', 'zip', 'svg'] as const;

// ===================== Tables non cloisonnées =====================

export const users = pgTable('users', {
  id: pk(),
  email: citext('email').notNull().unique(),
  displayName: text('display_name').notNull(),
  passwordHash: text('password_hash'),
  globalRole: text('global_role').notNull(),
  status: text('status').notNull().default('invited'),
  totpSecretEnc: text('totp_secret_enc'),
  totpEnabledAt: tstz('totp_enabled_at'),
  lastLoginAt: tstz('last_login_at'),
  /** Échecs de connexion consécutifs (mot de passe ou second facteur) : verrouillage à 6 (WP-05). */
  failedLoginCount: integer('failed_login_count').notNull().default(0),
  lockedUntil: tstz('locked_until'),
  /** Dernier pas de temps TOTP accepté : un code ne sert qu'une fois (anti-rejeu, WP-05). */
  totpLastStep: bigint('totp_last_step', { mode: 'number' }),
  createdAt: createdAt(),
});

export const recoveryCodes = pgTable(
  'recovery_codes',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: tstz('used_at'),
  },
  (t) => [index('recovery_codes_user_idx').on(t.userId)],
);

export const authIdentities = pgTable(
  'auth_identities',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    subject: text('subject').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('auth_identities_provider_subject_uq').on(t.provider, t.subject)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: pk(),
    idHash: text('id_hash').notNull().unique(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    mfaVerifiedAt: tstz('mfa_verified_at'),
    createdAt: createdAt(),
    expiresAt: tstz('expires_at').notNull(),
    lastSeenAt: tstz('last_seen_at').notNull().defaultNow(),
    ip: text('ip'),
    userAgent: text('user_agent'),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

export const clients = pgTable('clients', {
  id: pk(),
  name: text('name').notNull(),
  defaultRetentionMonths: integer('default_retention_months').notNull().default(24),
  createdAt: createdAt(),
});

export const missions = pgTable(
  'missions',
  {
    id: pk(),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    phase: text('phase').notNull().default('analysis'),
    headVersion: integer('head_version').notNull().default(0),
    retentionUntil: tstz('retention_until'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
    archivedAt: tstz('archived_at'),
  },
  (t) => [index('missions_client_idx').on(t.clientId)],
);

export const invitations = pgTable('invitations', {
  id: pk(),
  tokenHash: text('token_hash').notNull().unique(),
  email: citext('email').notNull(),
  globalRole: text('global_role').notNull(),
  missionId: uuid('mission_id').references(() => missions.id, { onDelete: 'cascade' }),
  missionRole: text('mission_role'),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: createdAt(),
  expiresAt: tstz('expires_at').notNull(),
  acceptedAt: tstz('accepted_at'),
});

export const aiProviderConfigs = pgTable('ai_provider_configs', {
  id: pk(),
  clientId: uuid('client_id')
    .notNull()
    .references(() => clients.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull().default('fake'),
  /** Modèle par pipeline : `{ [pipeline]: modelId }` (aucun identifiant en dur dans le code). */
  models: jsonb('models').$type<Record<string, string>>().notNull().default({}),
  apiKeyEnc: text('api_key_enc'),
  /** `{ text, documents, audio }` */
  capabilities: jsonb('capabilities')
    .$type<{ text: boolean; documents: boolean; audio: boolean }>()
    .notNull()
    .default({ text: true, documents: false, audio: false }),
  dataPolicyText: text('data_policy_text'),
  policyAcceptedBy: uuid('policy_accepted_by').references(() => users.id),
  policyAcceptedAt: tstz('policy_accepted_at'),
  monthlyBudgetEur: numeric('monthly_budget_eur', { precision: 10, scale: 2 }),
  active: boolean('active').notNull().default(true),
  createdAt: createdAt(),
});

export const missionMembers = pgTable(
  'mission_members',
  {
    id: pk(),
    missionId: uuid('mission_id')
      .notNull()
      .references(() => missions.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    missionRole: text('mission_role').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('mission_members_mission_user_uq').on(t.missionId, t.userId),
    // CDC 2.3 : un seul validateur par mission.
    uniqueIndex('mission_members_one_validator_uq')
      .on(t.missionId)
      .where(sql`${t.missionRole} = 'validator'`),
    index('mission_members_user_idx').on(t.userId),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    id: pk(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    missionId: uuid('mission_id').references(() => missions.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    payload: jsonb('payload').$type<Json>().notNull().default({}),
    createdAt: createdAt(),
    readAt: tstz('read_at'),
    /** Envoi du courriel (WP-16, PO-19) : `null` tant qu'il est à envoyer (boîte d'envoi). */
    emailedAt: tstz('emailed_at'),
    /** Courriel à envoyer pour cette notification (sinon `emailedAt` reste vide sans objet). */
    emailPending: boolean('email_pending').notNull().default(false),
    /** Envois tentés et échoués (WP-27, ADR 0037) : borne les reprises. */
    emailAttempts: integer('email_attempts').notNull().default(0),
    /** Prochaine tentative après un échec (délai croissant) ; `null` : à envoyer sans attendre. */
    emailNextAttemptAt: tstz('email_next_attempt_at'),
  },
  (t) => [
    index('notifications_user_idx').on(t.userId, t.readAt),
    index('notifications_email_idx')
      .on(t.createdAt)
      .where(sql`${t.emailPending}`),
  ],
);

/** Ajout seulement : le rôle applicatif n'a que INSERT et SELECT. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: pk(),
    actorId: uuid('actor_id'),
    missionId: uuid('mission_id'),
    action: text('action').notNull(),
    target: text('target'),
    payload: jsonb('payload').$type<Json>().notNull().default({}),
    ip: text('ip'),
    at: tstz('at').notNull().defaultNow(),
  },
  (t) => [index('audit_log_mission_idx').on(t.missionId, t.at)],
);

// ===================== Tables cloisonnées par RLS (colonne mission_id) =====================

const missionId = () =>
  uuid('mission_id')
    .notNull()
    .references(() => missions.id, { onDelete: 'cascade' });

export const aiCalls = pgTable(
  'ai_calls',
  {
    id: pk(),
    // Nullable : appel hors mission (ex. test de configuration d'un client).
    missionId: uuid('mission_id').references(() => missions.id, { onDelete: 'cascade' }),
    clientId: uuid('client_id')
      .notNull()
      .references(() => clients.id),
    pipeline: text('pipeline').notNull(),
    pipelineVersion: text('pipeline_version').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    inputHash: text('input_hash').notNull(),
    request: jsonb('request').$type<Json>(),
    response: jsonb('response').$type<Json>(),
    status: text('status').notNull(),
    error: text('error'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    costEstimateEur: numeric('cost_estimate_eur', { precision: 12, scale: 6 }),
    durationMs: integer('duration_ms'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('ai_calls_mission_idx').on(t.missionId, t.createdAt)],
);

export const modelVersions = pgTable(
  'model_versions',
  {
    missionId: missionId(),
    version: integer('version').notNull(),
    parentVersion: integer('parent_version'),
    /** Instantané complet du modèle. TODO(WP-02) : type `ModelSnapshot` de `@processia/model`. */
    snapshot: jsonb('snapshot').$type<Json>().notNull(),
    /** TODO(WP-02) : type `ChangeSet`. */
    changeSet: jsonb('change_set').$type<Json>(),
    /** TODO(WP-02) : type du diff entre deux versions. */
    diff: jsonb('diff').$type<Json>(),
    cause: text('cause').notNull(),
    summary: text('summary'),
    authorId: uuid('author_id').references(() => users.id),
    aiCallId: uuid('ai_call_id').references(() => aiCalls.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.missionId, t.version] })],
);

export const modelVersionElements = pgTable(
  'model_version_elements',
  {
    missionId: missionId(),
    version: integer('version').notNull(),
    elementId: text('element_id').notNull(),
    change: text('change').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.missionId, t.version, t.elementId] }),
    foreignKey({
      columns: [t.missionId, t.version],
      foreignColumns: [modelVersions.missionId, modelVersions.version],
    }).onDelete('cascade'),
    index('model_version_elements_element_idx').on(t.missionId, t.elementId, t.version),
  ],
);

/**
 * Modèle de l'application d'une mission (WP-28) : une ligne par mission qui porte la tête, les
 * versions sont dans `app_model_versions`. La ligne est verrouillée (`FOR UPDATE`) pendant une
 * écriture, comme `missions` pour le modèle métier (ADR 0038).
 */
export const appModels = pgTable('app_models', {
  missionId: uuid('mission_id')
    .primaryKey()
    .references(() => missions.id, { onDelete: 'cascade' }),
  headVersion: integer('head_version').notNull().default(0),
  /** Version du modèle métier (TO-BE recomposé) à laquelle la tête se rapporte. */
  toBeVersion: integer('to_be_version').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});

export const appModelVersions = pgTable(
  'app_model_versions',
  {
    missionId: uuid('mission_id')
      .notNull()
      .references(() => appModels.missionId, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    parentVersion: integer('parent_version'),
    /** Instantané complet du modèle de l'application (`AppModel` de `@processia/model`). */
    snapshot: jsonb('snapshot').$type<Json>().notNull(),
    changeSet: jsonb('change_set').$type<Json>(),
    diff: jsonb('diff').$type<Json>(),
    cause: text('cause').notNull(),
    summary: text('summary'),
    authorId: uuid('author_id').references(() => users.id),
    aiCallId: uuid('ai_call_id').references(() => aiCalls.id),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.missionId, t.version] })],
);

export const changeProposals = pgTable(
  'change_proposals',
  {
    id: pk(),
    missionId: missionId(),
    baseVersion: integer('base_version').notNull(),
    instruction: text('instruction').notNull(),
    changeSet: jsonb('change_set').$type<Json>().notNull(),
    explanation: text('explanation'),
    diff: jsonb('diff').$type<Json>(),
    warnings: jsonb('warnings').$type<Json>(),
    status: text('status').notNull().default('pending'),
    createdBy: uuid('created_by').references(() => users.id),
    aiCallId: uuid('ai_call_id').references(() => aiCalls.id),
    appliedVersion: integer('applied_version'),
    createdAt: createdAt(),
  },
  (t) => [index('change_proposals_mission_idx').on(t.missionId, t.status)],
);

export const dialogueMessages = pgTable(
  'dialogue_messages',
  {
    id: pk(),
    missionId: missionId(),
    thread: text('thread').notNull(),
    authorId: uuid('author_id').references(() => users.id),
    role: text('role').notNull(),
    content: text('content').notNull(),
    proposalId: uuid('proposal_id').references(() => changeProposals.id),
    createdAt: createdAt(),
  },
  (t) => [index('dialogue_messages_thread_idx').on(t.missionId, t.thread, t.createdAt)],
);

/**
 * Propositions de modification du modèle de l'application (WP-29), comme `change_proposals` pour le
 * modèle métier : un AppChangeSet prêt, en aperçu, que le consultant applique ou abandonne.
 */
export const appProposals = pgTable(
  'app_proposals',
  {
    id: pk(),
    missionId: missionId(),
    baseVersion: integer('base_version').notNull(),
    instruction: text('instruction').notNull(),
    changeSet: jsonb('change_set').$type<Json>().notNull(),
    explanation: text('explanation'),
    diff: jsonb('diff').$type<Json>(),
    warnings: jsonb('warnings').$type<Json>(),
    status: text('status').notNull().default('pending'),
    createdBy: uuid('created_by').references(() => users.id),
    aiCallId: uuid('ai_call_id').references(() => aiCalls.id),
    appliedVersion: integer('applied_version'),
    createdAt: createdAt(),
  },
  (t) => [index('app_proposals_mission_idx').on(t.missionId, t.status)],
);

/** Fil du dialogue de la page « Conception » (WP-29). */
export const appDialogueMessages = pgTable(
  'app_dialogue_messages',
  {
    id: pk(),
    missionId: missionId(),
    authorId: uuid('author_id').references(() => users.id),
    role: text('role').notNull(),
    content: text('content').notNull(),
    proposalId: uuid('proposal_id').references(() => appProposals.id),
    createdAt: createdAt(),
  },
  (t) => [index('app_dialogue_messages_mission_idx').on(t.missionId, t.createdAt)],
);

/**
 * Maquettes interactives des écrans du modèle de l'application (WP-30, ADR 0048) : une ligne par
 * écran et par version du modèle. `digest` est l'empreinte de ce qui détermine la maquette (écran,
 * charte, version du rendu) : une maquette dont l'empreinte est inchangée est reprise d'une version
 * à l'autre sans nouvel appel d'IA ; la soumission de la conception en fige la version.
 */
export const appMockups = pgTable(
  'app_mockups',
  {
    id: pk(),
    missionId: missionId(),
    modelVersion: integer('model_version').notNull(),
    screenId: text('screen_id').notNull(),
    screenCode: text('screen_code').notNull(),
    digest: text('digest').notNull(),
    /** Contenu illustratif de l'IA (jamais d'identifiant de modèle ni de donnée réelle). */
    content: jsonb('content').$type<Json>().notNull(),
    /** Document HTML autonome, sans script, affiché dans un cadre isolé. */
    html: text('html').notNull(),
    aiCallId: uuid('ai_call_id').references(() => aiCalls.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('app_mockups_screen_uq').on(t.missionId, t.modelVersion, t.screenId),
    index('app_mockups_digest_idx').on(t.missionId, t.screenId, t.digest),
  ],
);

export const sources = pgTable(
  'sources',
  {
    id: pk(),
    missionId: missionId(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    revision: integer('revision').notNull().default(1),
    storageKey: text('storage_key'),
    mime: text('mime'),
    sha256: text('sha256'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    textStatus: text('text_status').notNull().default('pending'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('sources_mission_idx').on(t.missionId)],
);

export const sourceChunks = pgTable(
  'source_chunks',
  {
    id: pk(),
    missionId: missionId(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => sources.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    text: text('text').notNull(),
    locator: jsonb('locator').$type<Json>(),
    tsv: tsvector('tsv').generatedAlwaysAs(sql`to_tsvector('french', text)`),
  },
  (t) => [
    uniqueIndex('source_chunks_source_ordinal_uq').on(t.sourceId, t.ordinal),
    index('source_chunks_tsv_idx').using('gin', t.tsv),
  ],
);

export const analysisRuns = pgTable(
  'analysis_runs',
  {
    id: pk(),
    missionId: missionId(),
    kind: text('kind').notNull(),
    status: text('status').notNull().default('queued'),
    progress: integer('progress').notNull().default(0),
    jobId: text('job_id'),
    error: text('error'),
    resultVersion: integer('result_version'),
    startedBy: uuid('started_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('analysis_runs_mission_idx').on(t.missionId, t.createdAt)],
);

export const questions = pgTable(
  'questions',
  {
    id: pk(),
    missionId: missionId(),
    concept: text('concept').notNull(),
    text: text('text').notNull(),
    rationale: text('rationale'),
    blockingScore: numeric('blocking_score', { precision: 6, scale: 3 }),
    targetElementIds: jsonb('target_element_ids').$type<string[]>().notNull().default([]),
    status: text('status').notNull().default('open'),
    answerSourceId: uuid('answer_source_id').references(() => sources.id),
    answeredBy: uuid('answered_by').references(() => users.id),
    rank: integer('rank'),
    createdAt: createdAt(),
  },
  (t) => [index('questions_mission_idx').on(t.missionId, t.status, t.rank)],
);

export const validationSubmissions = pgTable(
  'validation_submissions',
  {
    id: pk(),
    missionId: missionId(),
    kind: text('kind').notNull(),
    round: integer('round').notNull().default(1),
    modelVersion: integer('model_version').notNull(),
    artifactIds: jsonb('artifact_ids').$type<string[]>().notNull().default([]),
    excludedHypothesisIds: jsonb('excluded_hypothesis_ids').$type<string[]>().notNull().default([]),
    status: text('status').notNull().default('submitted'),
    submittedBy: uuid('submitted_by')
      .notNull()
      .references(() => users.id),
    submittedAt: tstz('submitted_at').notNull().defaultNow(),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: tstz('decided_at'),
    comment: text('comment'),
    refusalReason: text('refusal_reason'),
  },
  (t) => [uniqueIndex('validation_submissions_round_uq').on(t.missionId, t.kind, t.round)],
);

export const optimisationDecisions = pgTable(
  'optimisation_decisions',
  {
    id: pk(),
    missionId: missionId(),
    submissionId: uuid('submission_id')
      .notNull()
      .references(() => validationSubmissions.id, { onDelete: 'cascade' }),
    optimisationId: text('optimisation_id').notNull(),
    value: text('value').notNull(),
    cause: text('cause').notNull().default('direct'),
    cascadeFrom: text('cascade_from'),
    comment: text('comment'),
    by: uuid('by')
      .notNull()
      .references(() => users.id),
    at: tstz('at').notNull().defaultNow(),
    supersededAt: tstz('superseded_at'),
  },
  (t) => [index('optimisation_decisions_submission_idx').on(t.submissionId, t.optimisationId)],
);

export const postValidationNotices = pgTable(
  'post_validation_notices',
  {
    id: pk(),
    missionId: missionId(),
    submissionId: uuid('submission_id')
      .notNull()
      .references(() => validationSubmissions.id, { onDelete: 'cascade' }),
    elementId: text('element_id').notNull(),
    version: integer('version').notNull(),
    summary: text('summary').notNull(),
    createdAt: createdAt(),
    seenAt: tstz('seen_at'),
  },
  (t) => [index('post_validation_notices_mission_idx').on(t.missionId, t.seenAt)],
);

export const comments = pgTable(
  'comments',
  {
    id: pk(),
    missionId: missionId(),
    targetKind: text('target_kind').notNull(),
    targetId: text('target_id').notNull(),
    modelVersion: integer('model_version'),
    parentId: uuid('parent_id'),
    /**
     * Fil partagé avec le validateur (WP-16) : la soumission dont la version figée est commentée.
     * Vide : commentaire interne de l'équipe, jamais visible du validateur.
     */
    submissionId: uuid('submission_id').references(() => validationSubmissions.id, {
      onDelete: 'cascade',
    }),
    authorId: uuid('author_id')
      .notNull()
      .references(() => users.id),
    body: text('body').notNull(),
    createdAt: createdAt(),
    resolvedAt: tstz('resolved_at'),
  },
  (t) => [
    foreignKey({ columns: [t.parentId], foreignColumns: [t.id] }).onDelete('cascade'),
    index('comments_target_idx').on(t.missionId, t.targetKind, t.targetId),
    index('comments_submission_idx').on(t.submissionId),
  ],
);

export const artifacts = pgTable(
  'artifacts',
  {
    id: pk(),
    missionId: missionId(),
    kind: text('kind').notNull(),
    purpose: text('purpose').notNull(),
    modelVersion: integer('model_version'),
    storageKey: text('storage_key').notNull(),
    sha256: text('sha256').notNull(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('artifacts_mission_idx').on(t.missionId, t.createdAt)],
);

export const yjsDocuments = pgTable('yjs_documents', {
  /** Ex. `mission:<id>:workspace`. */
  name: text('name').primaryKey(),
  missionId: missionId(),
  state: bytea('state').notNull(),
  updatedAt: tstz('updated_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------------------------------------
// Génération du code de l'application (incrément 2, WP-33, ADR 0046)

export const GENERATION_STATUSES = [
  'planning',
  'plan_ready',
  'writing',
  'checking',
  'fixing',
  'paused_budget',
  'failed',
  'completed',
  'cancelled',
] as const;

/**
 * Une génération du code d'une version du modèle de l'application. Une relance après une pause
 * de budget crée une nouvelle ligne (`resumesId`) qui reprend le plan et le dépôt de la
 * précédente avec un nouveau plafond : le coût cumulé d'une version est la somme des lignes.
 */
export const appGenerations = pgTable(
  'app_generations',
  {
    id: pk(),
    missionId: missionId(),
    modelVersion: integer('model_version').notNull(),
    previousModelVersion: integer('previous_model_version').notNull().default(0),
    resumesId: uuid('resumes_id'),
    status: text('status').notNull().default('planning'),
    capEur: numeric('cap_eur', { precision: 12, scale: 4 }).notNull(),
    spentEur: numeric('spent_eur', { precision: 12, scale: 6 }).notNull().default('0'),
    estimateEur: numeric('estimate_eur', { precision: 12, scale: 4 }),
    branch: text('branch').notNull(),
    planSummary: text('plan_summary'),
    fixRounds: jsonb('fix_rounds').$type<Record<string, number>>().notNull().default({}),
    checksDue: boolean('checks_due').notNull().default(false),
    errorCode: text('error_code'),
    errorDetail: text('error_detail'),
    jobId: text('job_id'),
    /**
     * Première fin réussie de la génération (contrôles passés, code relu). Une correction demandée
     * ensuite change le statut mais ne l'efface pas : la version reste « générée » pour la base des
     * générations suivantes et pour l'aperçu.
     */
    completedAt: tstz('completed_at'),
    /** Décision (`app_generation_approvals`) de la demande de correction encore à appliquer. */
    correctionId: uuid('correction_id'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.resumesId], foreignColumns: [t.id] }).onDelete('set null'),
    index('app_generations_mission_idx').on(t.missionId, t.createdAt),
    // Une seule génération active par mission (le plan attend la décision du consultant).
    uniqueIndex('app_generations_active_uq')
      .on(t.missionId)
      .where(
        sql`${t.status} in ('planning', 'plan_ready', 'writing', 'checking', 'fixing', 'reviewing')`,
      ),
  ],
);

export const appGenerationTasks = pgTable(
  'app_generation_tasks',
  {
    id: pk(),
    missionId: missionId(),
    generationId: uuid('generation_id')
      .notNull()
      .references(() => appGenerations.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    key: text('key').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    status: text('status').notNull().default('pending'),
    plan: jsonb('plan').$type<Json>(),
    commitSha: text('commit_sha'),
    costEur: numeric('cost_eur', { precision: 12, scale: 6 }).notNull().default('0'),
    aiCallId: uuid('ai_call_id').references(() => aiCalls.id, { onDelete: 'set null' }),
    changedPaths: jsonb('changed_paths').$type<string[]>().notNull().default([]),
    missingDependencies: jsonb('missing_dependencies').$type<string[]>().notNull().default([]),
    error: text('error'),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('app_generation_tasks_seq_uq').on(t.generationId, t.seq)],
);

export const appGenerationChecks = pgTable(
  'app_generation_checks',
  {
    id: pk(),
    missionId: missionId(),
    generationId: uuid('generation_id')
      .notNull()
      .references(() => appGenerations.id, { onDelete: 'cascade' }),
    round: integer('round').notNull(),
    status: text('status').notNull(),
    revision: text('revision').notNull(),
    /** Contrôles et fin de leur sortie (tronquée) : contenu du projet, jamais journalisé. */
    report: jsonb('report').$type<Json>().notNull(),
    reportKey: text('report_key'),
    simulated: boolean('simulated').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index('app_generation_checks_idx').on(t.generationId, t.round)],
);

/**
 * Relecture IA séparée d'une génération (WP-34, `code.review`) : une ligne par révision relue.
 * Les constats sont du contenu de projet : jamais journalisés.
 */
export const appGenerationReviews = pgTable(
  'app_generation_reviews',
  {
    id: pk(),
    missionId: missionId(),
    generationId: uuid('generation_id')
      .notNull()
      .references(() => appGenerations.id, { onDelete: 'cascade' }),
    /** Commit relu. */
    revision: text('revision').notNull(),
    verdict: text('verdict').notNull(),
    summary: text('summary').notNull(),
    findings: jsonb('findings').$type<Json>().notNull().default([]),
    costEur: numeric('cost_eur', { precision: 12, scale: 6 }).notNull().default('0'),
    aiCallId: uuid('ai_call_id').references(() => aiCalls.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('app_generation_reviews_idx').on(t.generationId, t.createdAt)],
);

/**
 * Décisions du consultant sur le code d'une génération : approbation (sans elle, rien ne part en
 * recette) ou demande de correction (le message est du contenu : jamais journalisé).
 */
export const appGenerationApprovals = pgTable(
  'app_generation_approvals',
  {
    id: pk(),
    missionId: missionId(),
    generationId: uuid('generation_id')
      .notNull()
      .references(() => appGenerations.id, { onDelete: 'cascade' }),
    /** Commit relu et approuvé (ou à corriger). */
    revision: text('revision').notNull(),
    decision: text('decision').notNull(),
    message: text('message'),
    /** Le consultant a pris connaissance des constats de gravité haute ou critique. */
    acknowledgedFindings: boolean('acknowledged_findings').notNull().default(false),
    decidedBy: uuid('decided_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('app_generation_approvals_idx').on(t.generationId, t.createdAt)],
);

// ===================== Recette (WP-37, ADR 0053) =====================

export const RECETTE_STATUSES = ['open', 'closed', 'superseded'] as const;
export const RECETTE_ENV_STATUSES = ['simulated', 'unavailable', 'stopped'] as const;
export const RECETTE_SCENARIO_STATUSES = [
  'todo',
  'passed',
  'failed',
  'blocked',
  'accepted_with_reserve',
] as const;
export const RECETTE_CORRECTION_STATUSES = [
  'open',
  'in_progress',
  'resolved',
  'dismissed',
] as const;

/**
 * Version de recette d'une génération : un code approuvé (révision relue), ses jeux de données
 * fictifs, son environnement. Chaque correction approuvée ouvre une nouvelle version.
 */
export const appRecettes = pgTable(
  'app_recettes',
  {
    id: pk(),
    missionId: missionId(),
    generationId: uuid('generation_id')
      .notNull()
      .references(() => appGenerations.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** Révision (commit) du code recetté. */
    revision: text('revision').notNull(),
    modelVersion: integer('model_version').notNull(),
    status: text('status').notNull().default('open'),
    /** Environnement : simulé (bac à sable local) ou indisponible (images non construites). */
    envStatus: text('env_status').notNull(),
    /** Jeux de données fictifs, par objet (sortie normalisée du pipeline `testdata`). */
    datasets: jsonb('datasets').$type<Json>().notNull().default([]),
    testdataCallId: uuid('testdata_call_id').references(() => aiCalls.id, {
      onDelete: 'set null',
    }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
    closedAt: tstz('closed_at'),
    closedBy: uuid('closed_by').references(() => users.id),
    closureComment: text('closure_comment'),
  },
  (t) => [uniqueIndex('app_recettes_version_uq').on(t.missionId, t.version)],
);

/** Scénario d'une version de recette et son état, rempli par le recetteur. */
export const appRecetteScenarios = pgTable(
  'app_recette_scenarios',
  {
    id: pk(),
    missionId: missionId(),
    recetteId: uuid('recette_id')
      .notNull()
      .references(() => appRecettes.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    /** Identifiant stable : celui du marqueur `@scenario` des tests générés. */
    scenarioId: text('scenario_id').notNull(),
    kind: text('kind').notNull(),
    /** Définition lisible (`RecetteScenarioDef`). */
    definition: jsonb('definition').$type<Json>().notNull(),
    status: text('status').notNull().default('todo'),
    comment: text('comment'),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: tstz('decided_at'),
  },
  (t) => [uniqueIndex('app_recette_scenarios_uq').on(t.recetteId, t.scenarioId)],
);

/** Demande de correction ouverte par l'échec d'un scénario. */
export const appRecetteCorrections = pgTable(
  'app_recette_corrections',
  {
    id: pk(),
    missionId: missionId(),
    recetteId: uuid('recette_id')
      .notNull()
      .references(() => appRecettes.id, { onDelete: 'cascade' }),
    scenarioRowId: uuid('scenario_row_id')
      .notNull()
      .references(() => appRecetteScenarios.id, { onDelete: 'cascade' }),
    /** Constat du recetteur (du contenu : jamais journalisé). */
    message: text('message').notNull(),
    status: text('status').notNull().default('open'),
    handledBy: uuid('handled_by').references(() => users.id),
    handledAt: tstz('handled_at'),
    /** Version de recette qui a repris le scénario après la correction. */
    resolvedInRecetteId: uuid('resolved_in_recette_id').references(() => appRecettes.id, {
      onDelete: 'set null',
    }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('app_recette_corrections_idx').on(t.recetteId, t.createdAt)],
);

export const APP_PACKAGE_STATUSES = ['building', 'ready', 'failed'] as const;

/**
 * Paquet signé de l'application générée (WP-38, ADR 0054) : une ligne par construction, du code
 * approuvé (révision) à l'archive stockée dans S3. Le fichier n'est jamais dans la base ; seuls
 * l'empreinte, la taille et la clé de stockage le sont. Aucun secret ici.
 */
export const appPackages = pgTable(
  'app_packages',
  {
    id: pk(),
    missionId: missionId(),
    generationId: uuid('generation_id')
      .notNull()
      .references(() => appGenerations.id, { onDelete: 'cascade' }),
    /** Version du paquet (`x.y.0`) : version du modèle, puis rang de reconstruction. */
    version: text('version').notNull(),
    modelVersion: integer('model_version').notNull(),
    /** Révision (commit) du code empaqueté. */
    revision: text('revision').notNull(),
    status: text('status').notNull().default('building'),
    /** Images exportées dans l'archive (sinon construites à l'installation). */
    imagesIncluded: boolean('images_included').notNull().default(false),
    sha256: text('sha256'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    storageKey: text('storage_key'),
    /** Empreinte de la clé publique qui a signé (information, jamais la clé privée). */
    signerKeyId: text('signer_key_id'),
    errorCode: text('error_code'),
    /** Documentation incluse (WP-40) : chiffres de vérification et archive consultable. */
    documentation: jsonb('documentation'),
    documentationKey: text('documentation_key'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: createdAt(),
    completedAt: tstz('completed_at'),
  },
  (t) => [uniqueIndex('app_packages_version_uq').on(t.missionId, t.version)],
);

export const VERSION_PLAN_STATUSES = ['draft', 'validated'] as const;

/**
 * Plan d'une version de l'application (WP-39, ADR 0056) : pour passer de la version N (un paquet
 * déjà construit) à la version N+1 (le modèle `to_model_version`), la correspondance `migration.map`
 * proposée par `proposeMigrationMap`, modifiée puis validée par le consultant, le choix migration ou
 * fin sur l'ancienne version par circuit (PO-320), le script SQL qui en découle et le résultat de son
 * test sur une copie. `revision` sert au verrouillage optimiste (deux consultants).
 * Aucun contenu de dossier ici : seulement des clés techniques d'états, de champs et de tables.
 */
export const appVersionPlans = pgTable(
  'app_version_plans',
  {
    id: pk(),
    missionId: missionId(),
    /** Paquet de la version N, point de départ des dossiers en cours. */
    fromPackageId: uuid('from_package_id')
      .notNull()
      .references(() => appPackages.id, { onDelete: 'cascade' }),
    toModelVersion: integer('to_model_version').notNull(),
    status: text('status').notNull().default('draft'),
    revision: integer('revision').notNull().default(1),
    /** `MigrationMap` (JSON, schéma du paquet `@processia/model`). */
    map: jsonb('map').$type<Json>().notNull(),
    script: text('script'),
    scriptSha256: text('script_sha256'),
    /** Résultat du test du script sur une copie : `{ ok, passes, rows, at }`. */
    test: jsonb('test').$type<Json>(),
    /** Tables du code généré proposées au consultant (`TableCandidate[]`), lues à la création. */
    tables: jsonb('tables').$type<Json>().notNull().default([]),
    /** Révision approuvée du code N+1 dont les tables ont été lues (création ou rafraîchissement). */
    targetRevision: text('target_revision').notNull().default(''),
    createdBy: uuid('created_by').references(() => users.id),
    updatedBy: uuid('updated_by').references(() => users.id),
    validatedBy: uuid('validated_by').references(() => users.id),
    createdAt: createdAt(),
    updatedAt: tstz('updated_at').notNull().defaultNow(),
    validatedAt: tstz('validated_at'),
  },
  (t) => [uniqueIndex('app_version_plans_target_uq').on(t.missionId, t.toModelVersion)],
);

/**
 * Tables cloisonnées par RLS (politique sur `mission_id`). Liste partagée par la migration RLS
 * (vérifiée par test) et par le test paramétré d'isolation.
 */
export const MISSION_SCOPED_TABLES = [
  'model_versions',
  'app_models',
  'app_model_versions',
  'app_generations',
  'app_generation_tasks',
  'app_generation_checks',
  'app_generation_reviews',
  'app_generation_approvals',
  'app_recettes',
  'app_recette_scenarios',
  'app_recette_corrections',
  'app_packages',
  'app_version_plans',
  'model_version_elements',
  'change_proposals',
  'dialogue_messages',
  'app_proposals',
  'app_dialogue_messages',
  'app_mockups',
  'sources',
  'source_chunks',
  'analysis_runs',
  'questions',
  'validation_submissions',
  'optimisation_decisions',
  'post_validation_notices',
  'comments',
  'artifacts',
  'ai_calls',
  'yjs_documents',
] as const;

export type MissionScopedTable = (typeof MISSION_SCOPED_TABLES)[number];
