import { z } from 'zod';
import { LabelSchema } from '../../schema/ids.js';
import { withBaseRules } from '../../schema/base.js';
import { AppRefSchema, appBaseShape, FromIdsSchema, KeySchema } from './base.js';

/** Valeur d'une cellule d'une table de décision. */
export const AppScalarSchema = z.union([z.string(), z.number(), z.boolean()]);
export type AppScalar = z.infer<typeof AppScalarSchema>;

const posInt = z.number().int().positive();
const nonNegInt = z.number().int().nonnegative();

// ---------------------------------------------------------------------------- Objets (AppEntity)

export const APP_FIELD_TYPES = [
  'text',
  'number',
  'amount',
  'date',
  'enum',
  'reference',
  'document',
] as const;
export type AppFieldType = (typeof APP_FIELD_TYPES)[number];

export const AppFieldSchema = z
  .strictObject({
    key: KeySchema,
    label: LabelSchema,
    type: z.enum(APP_FIELD_TYPES),
    required: z.boolean(),
    unique: z.boolean().optional(),
    /** Donnée à caractère personnel : exportée et effacée avec la personne (RGPD). */
    personalData: z.boolean().optional(),
    maxLength: posInt.optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    enumValues: z.array(z.strictObject({ value: KeySchema, label: LabelSchema })).optional(),
    /** Type `reference` : l'objet visé. */
    referenceEntityId: AppRefSchema.optional(),
    /** Type `document` : le type de pièce attendu. */
    documentTypeId: AppRefSchema.optional(),
    fromIds: FromIdsSchema.optional(),
  })
  .meta({ id: 'AppField' });
export type AppField = z.infer<typeof AppFieldSchema>;

export const AppConstraintSchema = z
  .strictObject({
    key: KeySchema,
    kind: z.enum(['unique', 'check']),
    fieldKeys: z.array(KeySchema).min(1),
    description: z.string().min(1),
  })
  .meta({ id: 'AppConstraint' });
export type AppConstraint = z.infer<typeof AppConstraintSchema>;

export const AppEntitySchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_entity'),
    key: KeySchema,
    fields: z.array(AppFieldSchema),
    constraints: z.array(AppConstraintSchema),
  }),
).meta({ id: 'AppEntity' });
export type AppEntity = z.infer<typeof AppEntitySchema>;

// ---------------------------------------------------------------------------- Rôles (AppRole)

/** Connexion (PO-314) : double facteur pour les collaborateurs, mot de passe seul pour les externes. */
export const APP_AUTHENTICATIONS = ['password_totp', 'password'] as const;

export const AppRoleSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_role'),
    key: KeySchema,
    external: z.boolean(),
    authentication: z.enum(APP_AUTHENTICATIONS),
    /** Administre l'application (utilisateurs, rôles, configuration). */
    administrator: z.boolean().optional(),
  }),
).meta({ id: 'AppRole' });
export type AppRole = z.infer<typeof AppRoleSchema>;

// ---------------------------------------------------------------------------- Écrans (AppScreen)

export const APP_SCREEN_TYPES = ['list', 'detail', 'form', 'dashboard', 'tasks'] as const;
export type AppScreenType = (typeof APP_SCREEN_TYPES)[number];

export const SCREEN_FIELD_MODES = ['shown', 'hidden', 'readonly'] as const;

export const AppScreenSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_screen'),
    key: KeySchema,
    type: z.enum(APP_SCREEN_TYPES),
    /** Objet affiché (listes, fiches, formulaires). */
    entityId: AppRefSchema.optional(),
    roleIds: z.array(AppRefSchema),
    /** Exceptions à l'affichage par défaut (tous les champs affichés et modifiables). */
    fields: z.array(
      z.strictObject({ fieldKey: KeySchema, mode: z.enum(SCREEN_FIELD_MODES) }),
    ),
    /** Tableau de tâches : le circuit dont il liste les tâches. */
    workflowId: AppRefSchema.optional(),
    /** Tableau de bord : les indicateurs affichés. */
    indicatorIds: z.array(AppRefSchema).optional(),
  }),
).meta({ id: 'AppScreen' });
export type AppScreen = z.infer<typeof AppScreenSchema>;

// ---------------------------------------------------------------------------- Circuits (AppWorkflow)

export const AppWorkflowStateSchema = z
  .strictObject({
    key: KeySchema,
    label: LabelSchema,
    initial: z.boolean().optional(),
    final: z.boolean().optional(),
    /** Tâche affectée à l'entrée dans l'état : délai, relances, escalade. */
    task: z
      .strictObject({
        label: LabelSchema,
        assigneeRoleIds: z.array(AppRefSchema),
        dueDays: posInt.optional(),
        reminderAfterDays: z.array(posInt).optional(),
        escalation: z.strictObject({ afterDays: posInt, toRoleId: AppRefSchema }).optional(),
      })
      .optional(),
    fromIds: FromIdsSchema.optional(),
  })
  .meta({ id: 'AppWorkflowState' });
export type AppWorkflowState = z.infer<typeof AppWorkflowStateSchema>;

export const AppWorkflowTransitionSchema = z
  .strictObject({
    key: KeySchema,
    label: LabelSchema,
    from: KeySchema,
    to: KeySchema,
    /** Rôles autorisés à déclencher la transition. */
    roleIds: z.array(AppRefSchema),
    /** Condition lisible (ex. « montant supérieur à 1 000 € »), appliquée par la règle `ruleId`. */
    condition: z.string().min(1).optional(),
    ruleId: AppRefSchema.optional(),
    fromIds: FromIdsSchema.optional(),
  })
  .meta({ id: 'AppWorkflowTransition' });
export type AppWorkflowTransition = z.infer<typeof AppWorkflowTransitionSchema>;

export const AppWorkflowSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_workflow'),
    key: KeySchema,
    /** L'objet dont le circuit pilote l'état. */
    entityId: AppRefSchema,
    states: z.array(AppWorkflowStateSchema),
    transitions: z.array(AppWorkflowTransitionSchema),
  }),
).meta({ id: 'AppWorkflow' });
export type AppWorkflow = z.infer<typeof AppWorkflowSchema>;

// ---------------------------------------------------------------------------- Règles (AppRule)

export const RULE_VALUE_TYPES = ['text', 'number', 'boolean', 'date', 'enum'] as const;

const RuleColumnSchema = z.strictObject({
  key: KeySchema,
  label: LabelSchema,
  type: z.enum(RULE_VALUE_TYPES),
  /** Champ de l'objet dont la valeur alimente l'entrée. */
  fieldKey: KeySchema.optional(),
});

export const AppRuleTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('transition'),
    workflowId: AppRefSchema,
    transitionKey: KeySchema,
  }),
  z.strictObject({ kind: z.literal('field'), entityId: AppRefSchema, fieldKey: KeySchema }),
  z.strictObject({ kind: z.literal('entity'), entityId: AppRefSchema }),
]);
export type AppRuleTarget = z.infer<typeof AppRuleTargetSchema>;

export const AppRuleSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_rule'),
    key: KeySchema,
    attachedTo: AppRuleTargetSchema,
    /** `first` : la première ligne qui correspond s'applique ; `unique` : une seule doit correspondre. */
    hitPolicy: z.enum(['first', 'unique']),
    inputs: z.array(RuleColumnSchema),
    outputs: z.array(RuleColumnSchema),
    /** `when` : valeur attendue par entrée (absente : toute valeur) ; `then` : valeur de chaque sortie. */
    rows: z.array(
      z.strictObject({
        when: z.record(KeySchema, AppScalarSchema),
        then: z.record(KeySchema, AppScalarSchema),
      }),
    ),
    legalReference: z.string().optional(),
  }),
).meta({ id: 'AppRule' });
export type AppRule = z.infer<typeof AppRuleSchema>;

// ---------------------------------------------------------------------------- Droits (AppPermission)

export const APP_ACTIONS = ['create', 'read', 'update', 'delete', 'export', 'import'] as const;
export type AppAction = (typeof APP_ACTIONS)[number];

/** Portée sur les enregistrements : tous, ceux qui sont affectés au rôle (« mes dossiers »), les siens. */
export const APP_SCOPES = ['all', 'assigned', 'owned'] as const;

export const AppPermissionSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_permission'),
    roleId: AppRefSchema,
    entityId: AppRefSchema,
    actions: z.array(z.enum(APP_ACTIONS)),
    scope: z.enum(APP_SCOPES),
    fieldRestrictions: z.array(
      z.strictObject({ fieldKey: KeySchema, access: z.enum(['hidden', 'readonly']) }),
    ),
    /** Délégation temporaire de ces droits à un autre rôle. */
    delegations: z.array(
      z.strictObject({
        toRoleId: AppRefSchema,
        actions: z.array(z.enum(APP_ACTIONS)),
        maxDays: posInt,
        requiresApproval: z.boolean(),
      }),
    ),
  }),
).meta({ id: 'AppPermission' });
export type AppPermission = z.infer<typeof AppPermissionSchema>;

// ---------------------------------------------------------------------------- Notifications

export const APP_CHANNELS = ['in_app', 'email'] as const;

export const AppNotificationEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('transition'),
    workflowId: AppRefSchema,
    transitionKey: KeySchema,
  }),
  z.strictObject({
    kind: z.enum(['state_entered', 'reminder', 'escalation', 'overdue']),
    workflowId: AppRefSchema,
    stateKey: KeySchema,
  }),
  z.strictObject({ kind: z.literal('document_received'), documentTypeId: AppRefSchema }),
]);
export type AppNotificationEvent = z.infer<typeof AppNotificationEventSchema>;

export const AppRecipientSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('role'), roleId: AppRefSchema }),
  /** Adresse portée par un champ de l'objet (ex. courriel du client). */
  z.strictObject({ kind: z.literal('field'), entityId: AppRefSchema, fieldKey: KeySchema }),
  z.strictObject({ kind: z.literal('assignee') }),
]);
export type AppRecipient = z.infer<typeof AppRecipientSchema>;

export const AppNotificationSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_notification'),
    key: KeySchema,
    event: AppNotificationEventSchema,
    recipients: z.array(AppRecipientSchema),
    channels: z.array(z.enum(APP_CHANNELS)),
    /** Gabarit : les valeurs de l'objet s'écrivent `{{cle_du_champ}}`. */
    template: z.strictObject({ subject: z.string().min(1), body: z.string().min(1) }),
  }),
).meta({ id: 'AppNotification' });
export type AppNotification = z.infer<typeof AppNotificationSchema>;

// ---------------------------------------------------------------------------- Documents

export const AppDocumentTypeSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_document_type'),
    key: KeySchema,
    /** L'objet auquel la pièce se rattache. */
    entityId: AppRefSchema.optional(),
    /** Chemin de classement dans la GED. */
    classification: z.array(z.string().min(1)),
    acceptedMimes: z.array(z.string().min(1)),
    maxSizeMb: posInt,
    versioned: z.boolean(),
    /** Lecture du texte par l'IA du client (PO-312). */
    ocr: z.boolean(),
    required: z.boolean(),
    uploadRoleIds: z.array(AppRefSchema),
  }),
).meta({ id: 'AppDocumentType' });
export type AppDocumentType = z.infer<typeof AppDocumentTypeSchema>;

// ---------------------------------------------------------------------------- Indicateurs

export const APP_INDICATOR_MEASURES = [
  'count_in_state',
  'avg_duration',
  'overdue_count',
  'rejection_rate',
  'load_per_assignee',
] as const;
export type AppIndicatorMeasure = (typeof APP_INDICATOR_MEASURES)[number];

export const AppIndicatorSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_indicator'),
    key: KeySchema,
    workflowId: AppRefSchema,
    measure: z.enum(APP_INDICATOR_MEASURES),
    /** `avg_duration` : de l'entrée dans `fromStateKey` à l'entrée dans `toStateKey`. */
    fromStateKey: KeySchema.optional(),
    toStateKey: KeySchema.optional(),
    /** `count_in_state`, `overdue_count`, `rejection_rate` : l'état observé. */
    stateKey: KeySchema.optional(),
    unit: z.enum(['days', 'percent', 'count']),
    /** Seuils d'alerte : au-delà de `warning` puis de `critical`. */
    thresholds: z.strictObject({ warning: z.number().optional(), critical: z.number().optional() }),
    roleIds: z.array(AppRefSchema),
  }),
).meta({ id: 'AppIndicator' });
export type AppIndicator = z.infer<typeof AppIndicatorSchema>;

// ---------------------------------------------------------------------------- Exceptions

export const EXCEPTION_ACTIONS = ['notify', 'escalate', 'reassign', 'block', 'resume'] as const;

export const AppExceptionSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_exception'),
    key: KeySchema,
    workflowId: AppRefSchema,
    trigger: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('state_overdue'), stateKey: KeySchema, afterDays: posInt }),
      z.strictObject({ kind: z.literal('event'), event: z.string().min(1) }),
      z.strictObject({ kind: z.literal('manual') }),
    ]),
    circuit: z.array(
      z.strictObject({
        label: LabelSchema,
        roleId: AppRefSchema,
        action: z.enum(EXCEPTION_ACTIONS),
      }),
    ),
    /** État dans lequel le dossier reprend quand l'exception est levée. */
    resumeStateKey: KeySchema.optional(),
    /** Signalement générique d'une situation imprévue (non modélisée). */
    generic: z.boolean().optional(),
  }),
).meta({ id: 'AppException' });
export type AppException = z.infer<typeof AppExceptionSchema>;

// ---------------------------------------------------------------------------- Conservation

export const AppRetentionSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_retention'),
    subject: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('entity'), entityId: AppRefSchema }),
      z.strictObject({ kind: z.literal('document_type'), documentTypeId: AppRefSchema }),
    ]),
    months: nonNegInt,
    legalBasis: z.string().min(1),
    onExpiry: z.enum(['delete', 'anonymise', 'archive']),
  }),
).meta({ id: 'AppRetention' });
export type AppRetention = z.infer<typeof AppRetentionSchema>;

// ---------------------------------------------------------------------------- Charte

const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Couleur attendue : #rrggbb');

export const AppBrandingSchema = withBaseRules(
  z.strictObject({
    ...appBaseShape,
    kind: z.literal('app_branding'),
    appName: z.string().min(1),
    /** Clé de l'image du logo dans le stockage de la mission ; absente : le nom tient lieu de logo. */
    logoAssetKey: z.string().min(1).optional(),
    colors: z.strictObject({
      primary: HexColorSchema,
      onPrimary: HexColorSchema,
      background: HexColorSchema,
      text: HexColorSchema,
      accent: HexColorSchema,
    }),
  }),
).meta({ id: 'AppBranding' });
export type AppBranding = z.infer<typeof AppBrandingSchema>;
