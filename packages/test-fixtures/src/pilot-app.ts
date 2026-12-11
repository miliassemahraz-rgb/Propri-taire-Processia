import {
  CURRENT_APP_SCHEMA_VERSION,
  sequentialIdGenerator,
  type AppAction,
  type AppBranding,
  type AppDocumentType,
  type AppElement,
  type AppEntity,
  type AppException,
  type AppField,
  type AppIndicator,
  type AppModel,
  type AppNotification,
  type AppPermission,
  type AppRetention,
  type AppRole,
  type AppRule,
  type AppScreen,
  type AppWorkflow,
  type BusinessModel,
} from '@processia/model';

/**
 * Modèle de l'application du pilote (WP-28), écrit à la main : les processus P03 (portefeuille
 * clients), P04 (collecte documentaire), P05 (production comptable, suivi), P06 (révision) et P10
 * (validation et supervision) du cabinet d'expertise comptable [PO-300]. Il sert de référence aux
 * tests de cohérence, de différence et de persistance, et de point de comparaison pour la
 * proposition de l'IA (WP-29).
 *
 * Chaque élément porte `fromIds` vers le TO-BE : les identifiants sont retrouvés par code
 * (`P04.2`, `ACT-02`, `RG-029`, `OPT-02`...) dans le TO-BE passé à `buildPilotAppModel`, qui lève
 * une erreur si un code manque. Les identifiants du modèle sont déterministes.
 */

export const PILOT_APP_AT = '2026-12-01T09:00:00.000Z';
export const PILOT_APP_USER = 'user-1';
export const PILOT_APP_PROCESSES = ['P03', 'P04', 'P05', 'P06', 'P10'] as const;

type Action = AppAction;
const ALL_ROLES_KEYS = [
  'expert_comptable',
  'chef_de_mission',
  'collaborateur_comptable',
  'assistant_administratif',
  'client',
  'administrateur',
] as const;
type RoleKey = (typeof ALL_ROLES_KEYS)[number];

const f = (
  key: string,
  label: string,
  type: AppField['type'],
  required: boolean,
  extra: Partial<AppField> = {},
): AppField => ({ key, label, type, required, ...extra });

const choices = (...pairs: [string, string][]): { value: string; label: string }[] =>
  pairs.map(([value, label]) => ({ value, label }));

export function buildPilotAppModel(
  toBe: BusinessModel,
  options: { missionId?: string; lenient?: boolean } = {},
): AppModel {
  const newId = sequentialIdGenerator(0x31);
  const counters = new Map<string, number>();
  const byCode = new Map(Object.values(toBe.elements).map((e) => [e.code, e.id]));
  const elements: Record<string, AppElement> = {};

  const from = (codes: readonly string[]): string[] =>
    codes.flatMap((code) => {
      const id = byCode.get(code);
      if (id === undefined) {
        // `lenient` : le scénario factice de `app.propose` ignore les codes absents du TO-BE reçu.
        if (options.lenient === true) return [];
        throw new Error(`Élément du TO-BE introuvable : ${code}`);
      }
      return [id];
    });

  /** Champs communs : code séquentiel par type, confirmé par le consultant. */
  function base(prefix: string, label: string, codes: readonly string[], why?: string) {
    const n = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, n);
    return {
      id: newId(),
      code: `${prefix}-${String(n).padStart(2, '0')}`,
      label,
      fromIds: from(codes),
      provenance: {
        origin: 'consultant' as const,
        refs: [],
        rationale: why ?? `Issu du TO-BE validé (${codes.join(', ')})`,
        author: { type: 'user' as const, userId: PILOT_APP_USER },
        at: PILOT_APP_AT,
      },
      status: { value: 'confirmed' as const, decidedBy: PILOT_APP_USER, decidedAt: PILOT_APP_AT },
      meta: { createdInVersion: 1, updatedInVersion: 1 },
    };
  }
  const put = <T extends AppElement>(el: T): T => {
    elements[el.id] = el;
    return el;
  };

  // ------------------------------------------------------------------ rôles
  const roleSpecs: Record<RoleKey, { label: string; actor: string; external?: boolean }> = {
    expert_comptable: { label: 'Expert-comptable', actor: 'ACT-01' },
    chef_de_mission: { label: 'Chef de mission', actor: 'ACT-02' },
    collaborateur_comptable: { label: 'Collaborateur comptable', actor: 'ACT-03' },
    assistant_administratif: { label: 'Assistant administratif', actor: 'ACT-05' },
    client: { label: 'Client du cabinet', actor: 'ACT-07', external: true },
    administrateur: { label: 'Administrateur du système', actor: 'ACT-08' },
  };
  const role = {} as Record<RoleKey, string>;
  for (const key of ALL_ROLES_KEYS) {
    const spec = roleSpecs[key];
    const external = spec.external === true;
    role[key] = put<AppRole>({
      ...base('ROL', spec.label, [spec.actor]),
      kind: 'app_role',
      key,
      external,
      // PO-314 : double facteur pour les collaborateurs, mot de passe seul pour les clients externes.
      authentication: external ? 'password' : 'password_totp',
      ...(key === 'administrateur' ? { administrator: true } : {}),
    }).id;
  }
  const internal: RoleKey[] = [
    'expert_comptable',
    'chef_de_mission',
    'collaborateur_comptable',
    'assistant_administratif',
  ];

  // ------------------------------------------------------------------ pièces (types de documents)
  const doc = {} as Record<'piece_comptable' | 'lettre_relance' | 'compte_rendu_controle', string>;
  // Les types de pièces référencent leur objet : créés après, puis rattachés (voir plus bas).

  // ------------------------------------------------------------------ objets
  interface EntitySpec {
    key: string;
    label: string;
    from: string[];
    fields: AppField[];
    constraints?: AppEntity['constraints'];
  }
  const entitySpecs: EntitySpec[] = [
    {
      key: 'client_cabinet',
      label: 'Client du cabinet',
      from: ['P03.1', 'ACT-07'],
      fields: [
        f('raison_sociale', 'Raison sociale', 'text', true, { unique: true, maxLength: 200 }),
        f('siren', 'SIREN', 'text', true, { unique: true, maxLength: 9 }),
        f('contact_nom', 'Nom du contact', 'text', true, { personalData: true }),
        f('contact_courriel', 'Courriel du contact', 'text', true, { personalData: true }),
        f('telephone', 'Téléphone', 'text', false, { personalData: true, maxLength: 20 }),
        f('statut', 'Statut', 'enum', true, {
          enumValues: choices(['actif', 'Actif'], ['suspendu', 'Suspendu'], ['archive', 'Archivé']),
        }),
        f('cloture_exercice', "Date de clôture de l'exercice", 'date', false),
      ],
      constraints: [
        {
          key: 'siren_unique',
          kind: 'unique',
          fieldKeys: ['siren'],
          description: 'Un SIREN ne peut apparaître qu’une fois dans le portefeuille.',
        },
      ],
    },
    {
      key: 'dossier',
      label: 'Dossier client',
      from: ['P03.1', 'P03.2', 'P03.3'],
      fields: [
        f('client', 'Client', 'reference', true),
        f('exercice', 'Exercice', 'number', true, { min: 2000, max: 2100 }),
        f('periodicite', 'Périodicité', 'enum', true, {
          enumValues: choices(
            ['mensuelle', 'Mensuelle'],
            ['trimestrielle', 'Trimestrielle'],
            ['annuelle', 'Annuelle'],
          ),
        }),
        f('chef_mission', 'Chef de mission affecté', 'text', true, { personalData: true }),
        f('collaborateur', 'Collaborateur affecté', 'text', false, { personalData: true }),
        f('date_echeance', "Date d'échéance", 'date', true),
        f('niveau_controle', 'Niveau de contrôle', 'enum', true, {
          enumValues: choices(['standard', 'Standard'], ['renforce', 'Renforcé']),
        }),
      ],
      constraints: [
        {
          key: 'client_exercice_unique',
          kind: 'unique',
          fieldKeys: ['client', 'exercice'],
          description: 'Un seul dossier par client et par exercice.',
        },
      ],
    },
    {
      key: 'piece',
      label: 'Pièce comptable',
      from: ['P04.1'],
      fields: [
        f('dossier', 'Dossier', 'reference', true),
        f('type_piece', 'Type de pièce', 'enum', true, {
          enumValues: choices(
            ['facture', 'Facture'],
            ['releve_bancaire', 'Relevé bancaire'],
            ['justificatif', 'Justificatif'],
          ),
        }),
        f('fichier', 'Fichier', 'document', true),
        f('date_piece', 'Date de la pièce', 'date', true),
        f('montant', 'Montant', 'amount', false),
        f('date_reception', 'Date de réception', 'date', true),
        f('commentaire', 'Commentaire', 'text', false),
      ],
    },
    {
      key: 'relance',
      label: 'Relance client',
      from: ['P04.2'],
      fields: [
        f('dossier', 'Dossier', 'reference', true),
        f('canal', 'Canal', 'enum', true, {
          enumValues: choices(['courriel', 'Courriel'], ['telephone', 'Téléphone']),
        }),
        f('numero', 'Numéro de la relance', 'number', true, { min: 1 }),
        f('destinataire_courriel', 'Courriel du destinataire', 'text', true, {
          personalData: true,
        }),
        f('motif', 'Pièces manquantes', 'text', true),
        f('date_envoi', "Date d'envoi", 'date', false),
        f('date_limite_reponse', 'Date limite de réponse', 'date', true),
      ],
    },
    {
      key: 'ecriture',
      label: 'Écriture à contrôler',
      from: ['P05.1', 'P05.2', 'P05.3', 'P05.4'],
      fields: [
        f('dossier', 'Dossier', 'reference', true),
        f('journal', 'Journal', 'enum', true, {
          enumValues: choices(
            ['achats', 'Achats'],
            ['ventes', 'Ventes'],
            ['banque', 'Banque'],
            ['od', 'Opérations diverses'],
          ),
        }),
        f('libelle', 'Libellé', 'text', true),
        f('montant', 'Montant', 'amount', true),
        f('date_ecriture', "Date de l'écriture", 'date', true),
        f('statut_rapprochement', 'Rapprochement bancaire', 'enum', true, {
          enumValues: choices(
            ['a_rapprocher', 'À rapprocher'],
            ['rapprochee', 'Rapprochée'],
            ['ecart', 'Écart'],
          ),
        }),
      ],
    },
    {
      key: 'anomalie',
      label: 'Anomalie',
      from: ['P06.2'],
      fields: [
        f('dossier', 'Dossier', 'reference', true),
        f('ecriture', 'Écriture concernée', 'reference', false),
        f('description', 'Description', 'text', true),
        f('gravite', 'Gravité', 'enum', true, {
          enumValues: choices(['mineure', 'Mineure'], ['majeure', 'Majeure']),
        }),
        f('resolution', 'Résolution', 'text', false),
      ],
    },
    {
      key: 'controle_qualite',
      label: 'Contrôle qualité',
      from: ['P10.1'],
      fields: [
        f('dossier', 'Dossier', 'reference', true),
        f('resultat', 'Résultat', 'enum', true, {
          enumValues: choices(['conforme', 'Conforme'], ['non_conforme', 'Non conforme']),
        }),
        f('remarques', 'Remarques', 'text', false),
        f('compte_rendu', 'Compte rendu', 'document', false),
      ],
    },
  ];
  const entity: Record<string, string> = {};
  const entityFrom: Record<string, string[]> = {};
  for (const spec of entitySpecs) {
    entityFrom[spec.key] = spec.from;
    entity[spec.key] = put<AppEntity>({
      ...base('ENT', spec.label, spec.from),
      kind: 'app_entity',
      key: spec.key,
      fields: spec.fields,
      constraints: spec.constraints ?? [],
    }).id;
  }
  const entityOf = (key: string): AppEntity => elements[entity[key] as string] as AppEntity;

  // Les champs de type référence et document visent des éléments créés plus haut : on les fixe ici.
  const setField = (entityKey: string, fieldKey: string, patch: Partial<AppField>): void => {
    const e = entityOf(entityKey);
    elements[e.id] = {
      ...e,
      fields: e.fields.map((x) => (x.key === fieldKey ? { ...x, ...patch } : x)),
    };
  };
  setField('dossier', 'client', { referenceEntityId: entity.client_cabinet as string });
  for (const key of ['piece', 'relance', 'ecriture', 'anomalie', 'controle_qualite']) {
    setField(key, 'dossier', { referenceEntityId: entity.dossier as string });
  }
  setField('anomalie', 'ecriture', { referenceEntityId: entity.ecriture as string });

  // ------------------------------------------------------------------ types de pièces
  const docSpecs: {
    key: keyof typeof doc;
    label: string;
    entity: string;
    classification: string[];
    mimes: string[];
    sizeMb: number;
    versioned: boolean;
    ocr: boolean;
    required: boolean;
    uploaders: RoleKey[];
    from: string[];
  }[] = [
    {
      key: 'piece_comptable',
      label: 'Pièce comptable',
      entity: 'piece',
      classification: ['Pièces', 'Comptabilité'],
      mimes: ['application/pdf', 'image/png', 'image/jpeg'],
      sizeMb: 20,
      versioned: true,
      ocr: true,
      required: true,
      uploaders: ['client', 'assistant_administratif', 'collaborateur_comptable'],
      from: ['P04.1'],
    },
    {
      key: 'lettre_relance',
      label: 'Lettre de relance',
      entity: 'relance',
      classification: ['Relances'],
      mimes: ['application/pdf'],
      sizeMb: 5,
      versioned: false,
      ocr: false,
      required: false,
      uploaders: ['assistant_administratif'],
      from: ['P04.2', 'DON-01'],
    },
    {
      key: 'compte_rendu_controle',
      label: 'Compte rendu de contrôle',
      entity: 'controle_qualite',
      classification: ['Contrôle qualité'],
      mimes: ['application/pdf'],
      sizeMb: 10,
      versioned: true,
      ocr: false,
      required: false,
      uploaders: ['chef_de_mission', 'expert_comptable'],
      from: ['P10.1'],
    },
  ];
  for (const spec of docSpecs) {
    doc[spec.key] = put<AppDocumentType>({
      ...base('DOC', spec.label, spec.from),
      kind: 'app_document_type',
      key: spec.key,
      entityId: entity[spec.entity] as string,
      classification: spec.classification,
      acceptedMimes: spec.mimes,
      maxSizeMb: spec.sizeMb,
      versioned: spec.versioned,
      ocr: spec.ocr,
      required: spec.required,
      uploadRoleIds: spec.uploaders.map((k) => role[k]),
    }).id;
  }
  setField('piece', 'fichier', { documentTypeId: doc.piece_comptable });
  setField('controle_qualite', 'compte_rendu', { documentTypeId: doc.compte_rendu_controle });

  // ------------------------------------------------------------------ conservation
  const retentionSpecs: {
    subject: AppRetention['subject'];
    label: string;
    months: number;
    legalBasis: string;
    onExpiry: AppRetention['onExpiry'];
    from: string[];
  }[] = [
    {
      subject: { kind: 'entity', entityId: entity.client_cabinet as string },
      label: 'Conservation des clients',
      months: 60,
      legalBasis:
        'Prescription civile de 5 ans après la fin de la relation (Code civil, art. 2224)',
      onExpiry: 'anonymise',
      from: ['P13.1'],
    },
    {
      subject: { kind: 'entity', entityId: entity.dossier as string },
      label: 'Conservation des dossiers',
      months: 120,
      legalBasis: 'Code de commerce, art. L123-22 : dix ans',
      onExpiry: 'archive',
      from: ['P13.1', 'P13.4'],
    },
    {
      subject: { kind: 'entity', entityId: entity.relance as string },
      label: 'Conservation des relances',
      months: 60,
      legalBasis:
        'Preuve des relances pendant la prescription civile de 5 ans (Code civil, art. 2224)',
      onExpiry: 'delete',
      from: ['P13.1'],
    },
    {
      subject: { kind: 'document_type', documentTypeId: doc.piece_comptable as string },
      label: 'Conservation des pièces comptables',
      months: 120,
      legalBasis: 'Code de commerce, art. L123-22 : dix ans',
      onExpiry: 'archive',
      from: ['P13.1', 'P13.4'],
    },
  ];
  for (const spec of retentionSpecs) {
    put<AppRetention>({
      ...base('RET', spec.label, spec.from),
      kind: 'app_retention',
      subject: spec.subject,
      months: spec.months,
      legalBasis: spec.legalBasis,
      onExpiry: spec.onExpiry,
    });
  }

  // ------------------------------------------------------------------ circuits
  const task = (
    label: string,
    assignee: RoleKey,
    dueDays: number,
    extra: { reminders?: number[]; escalation?: { afterDays: number; to: RoleKey } } = {},
  ) => ({
    label,
    assigneeRoleIds: [role[assignee]],
    dueDays,
    ...(extra.reminders === undefined ? {} : { reminderAfterDays: extra.reminders }),
    ...(extra.escalation === undefined
      ? {}
      : {
          escalation: {
            afterDays: extra.escalation.afterDays,
            toRoleId: role[extra.escalation.to],
          },
        }),
  });
  const tr = (
    key: string,
    label: string,
    fromState: string,
    to: string,
    roles: RoleKey[],
    codes: string[],
    extra: { condition?: string } = {},
  ): AppWorkflow['transitions'][number] => ({
    key,
    label,
    from: fromState,
    to,
    roleIds: roles.map((k) => role[k]),
    fromIds: from(codes),
    ...extra,
  });
  const st = (
    key: string,
    label: string,
    codes: string[],
    extra: Partial<AppWorkflow['states'][number]> = {},
  ): AppWorkflow['states'][number] => ({ key, label, fromIds: from(codes), ...extra });

  const wfDossier = put<AppWorkflow>({
    ...base('WFL', 'Cycle de vie du dossier', [
      'P03.1',
      'P03.2',
      'P04.1',
      'P05.1',
      'P06.1',
      'P10.1',
      'P10.2',
      'P10.3',
    ]),
    kind: 'app_workflow',
    key: 'cycle_dossier',
    entityId: entity.dossier as string,
    states: [
      st('cree', 'Créé', ['P03.1'], {
        initial: true,
        task: task('Affecter le dossier', 'chef_de_mission', 2),
      }),
      st('collecte', 'Collecte des pièces', ['P04.1'], {
        task: task('Collecter les pièces du dossier', 'assistant_administratif', 10, {
          reminders: [5, 8],
          escalation: { afterDays: 12, to: 'chef_de_mission' },
        }),
      }),
      st('production', 'Production comptable', ['P05.1'], {
        task: task('Produire la comptabilité du dossier', 'collaborateur_comptable', 15, {
          reminders: [10],
        }),
      }),
      st('revision', 'Révision', ['P06.1'], {
        task: task('Réviser les écritures', 'chef_de_mission', 5),
      }),
      st('controle', 'Contrôle qualité', ['P10.1'], {
        task: task('Contrôler la qualité du dossier', 'chef_de_mission', 3),
      }),
      st('validation', "Validation par l'expert-comptable", ['P10.2'], {
        task: task('Valider le dossier', 'expert_comptable', 3, { reminders: [2] }),
      }),
      st('corrections', 'Corrections', ['P10.3'], {
        task: task('Corriger le dossier', 'collaborateur_comptable', 3),
      }),
      st('clos', 'Clos', ['P10.2'], { final: true }),
    ],
    transitions: [
      tr('affecter', 'Affecter le dossier', 'cree', 'collecte', ['chef_de_mission'], ['P03.2']),
      tr(
        'completer_collecte',
        'Passer en production',
        'collecte',
        'production',
        ['assistant_administratif', 'collaborateur_comptable'],
        ['P04.1', 'RG-029'],
        { condition: 'Toutes les pièces sont reçues, ou le délai est dépassé' },
      ),
      tr(
        'terminer_production',
        'Terminer la production',
        'production',
        'revision',
        ['collaborateur_comptable'],
        ['P05.1'],
      ),
      tr(
        'valider_revision',
        'Valider la révision',
        'revision',
        'controle',
        ['chef_de_mission'],
        ['P06.1', 'OPT-07'],
        { condition: 'Le réviseur n’est pas celui qui a produit les écritures' },
      ),
      tr(
        'regulariser',
        'Renvoyer en production pour régularisation',
        'revision',
        'production',
        ['chef_de_mission'],
        ['P06.3'],
        { condition: 'Une anomalie majeure est ouverte' },
      ),
      tr(
        'approuver_controle',
        'Approuver le contrôle',
        'controle',
        'validation',
        ['chef_de_mission'],
        ['P10.1'],
      ),
      tr(
        'demander_corrections',
        'Demander des corrections',
        'controle',
        'corrections',
        ['chef_de_mission'],
        ['P10.3'],
      ),
      tr(
        'corriger',
        'Corrections effectuées',
        'corrections',
        'controle',
        ['collaborateur_comptable'],
        ['P10.3'],
      ),
      tr(
        'valider_dossier',
        'Valider et clore le dossier',
        'validation',
        'clos',
        ['expert_comptable'],
        ['P10.2'],
      ),
      tr(
        'refuser_validation',
        'Refuser la validation',
        'validation',
        'corrections',
        ['expert_comptable'],
        ['P10.2', 'P10.3'],
      ),
    ],
  });

  const wfRelance = put<AppWorkflow>({
    ...base('WFL', 'Cycle de la relance client', ['P04.2', 'OPT-02', 'OPT-03']),
    kind: 'app_workflow',
    key: 'cycle_relance',
    entityId: entity.relance as string,
    states: [
      st('a_envoyer', 'À envoyer', ['P04.2.2'], {
        initial: true,
        task: task('Envoyer la relance', 'assistant_administratif', 1),
      }),
      st('envoyee', 'Envoyée', ['P04.2.2'], {
        task: task('Suivre la réponse du client', 'assistant_administratif', 7, {
          reminders: [3, 5],
          escalation: { afterDays: 10, to: 'chef_de_mission' },
        }),
      }),
      st('escaladee', 'Escaladée', ['OPT-03'], {
        task: task("Traiter l'escalade", 'chef_de_mission', 3),
      }),
      st('repondue', 'Pièces reçues', ['P04.2.3'], { final: true }),
      st('abandonnee', 'Abandonnée', ['OPT-03'], { final: true }),
    ],
    transitions: [
      tr(
        'envoyer',
        'Envoyer la relance',
        'a_envoyer',
        'envoyee',
        ['assistant_administratif'],
        ['P04.2.2'],
      ),
      tr(
        'recevoir_reponse',
        'Enregistrer la réponse du client',
        'envoyee',
        'repondue',
        ['assistant_administratif', 'client'],
        ['P04.2.3'],
      ),
      tr(
        'escalader',
        'Escalader au chef de mission',
        'envoyee',
        'escaladee',
        ['assistant_administratif'],
        ['P04.2.2', 'RG-030', 'OPT-03'],
        {
          condition: 'Trois relances sans réponse',
        },
      ),
      tr(
        'reprendre',
        'Reprendre la collecte',
        'escaladee',
        'repondue',
        ['chef_de_mission'],
        ['OPT-03'],
      ),
      tr(
        'abandonner',
        'Abandonner la relance',
        'escaladee',
        'abandonnee',
        ['chef_de_mission'],
        ['OPT-03'],
      ),
    ],
  });

  const wfAnomalie = put<AppWorkflow>({
    ...base('WFL', "Cycle de traitement d'une anomalie", ['P06.2', 'P06.3']),
    kind: 'app_workflow',
    key: 'cycle_anomalie',
    entityId: entity.anomalie as string,
    states: [
      st('detectee', 'Détectée', ['P06.2'], {
        initial: true,
        task: task("Analyser l'anomalie", 'collaborateur_comptable', 3),
      }),
      st('en_regularisation', 'En régularisation', ['P06.3'], {
        task: task("Régulariser l'anomalie", 'collaborateur_comptable', 5),
      }),
      st('resolue', 'Résolue', ['P06.3'], { final: true }),
    ],
    transitions: [
      tr(
        'prendre_en_charge',
        'Prendre en charge',
        'detectee',
        'en_regularisation',
        ['collaborateur_comptable', 'chef_de_mission'],
        ['P06.2'],
      ),
      tr(
        'regulariser',
        'Marquer comme régularisée',
        'en_regularisation',
        'resolue',
        ['collaborateur_comptable'],
        ['P06.3'],
      ),
      tr(
        'classer_sans_suite',
        'Classer sans suite',
        'detectee',
        'resolue',
        ['chef_de_mission'],
        ['P06.2'],
      ),
    ],
  });

  // ------------------------------------------------------------------ règles (tables de décision)
  const rulePieces = put<AppRule>({
    ...base('RUL', 'Passage de la collecte à la production', ['RG-029', 'P04.1']),
    kind: 'app_rule',
    key: 'regle_pieces_completes',
    attachedTo: {
      kind: 'transition',
      workflowId: wfDossier.id,
      transitionKey: 'completer_collecte',
    },
    hitPolicy: 'first',
    inputs: [
      { key: 'pieces_manquantes', label: 'Pièces manquantes', type: 'number' },
      { key: 'delai_depasse', label: 'Délai de collecte dépassé', type: 'boolean' },
    ],
    outputs: [
      { key: 'passage_autorise', label: 'Passage autorisé', type: 'boolean' },
      { key: 'relance_requise', label: 'Relance requise', type: 'boolean' },
    ],
    rows: [
      { when: { pieces_manquantes: 0 }, then: { passage_autorise: true, relance_requise: false } },
      { when: { delai_depasse: true }, then: { passage_autorise: true, relance_requise: false } },
      { when: {}, then: { passage_autorise: false, relance_requise: true } },
    ],
  });
  const ruleSeparation = put<AppRule>({
    ...base('RUL', 'Séparation de la production et de la révision', ['OPT-07', 'P06.1']),
    kind: 'app_rule',
    key: 'regle_separation_taches',
    attachedTo: { kind: 'transition', workflowId: wfDossier.id, transitionKey: 'valider_revision' },
    hitPolicy: 'unique',
    inputs: [
      {
        key: 'reviseur_est_producteur',
        label: 'Le réviseur a produit les écritures',
        type: 'boolean',
      },
    ],
    outputs: [{ key: 'validation_autorisee', label: 'Validation autorisée', type: 'boolean' }],
    rows: [
      { when: { reviseur_est_producteur: true }, then: { validation_autorisee: false } },
      { when: { reviseur_est_producteur: false }, then: { validation_autorisee: true } },
    ],
  });
  const ruleEscalade = put<AppRule>({
    ...base('RUL', "Escalade d'une relance sans réponse", ['RG-030', 'IND-02', 'OPT-03']),
    kind: 'app_rule',
    key: 'regle_escalade_relance',
    attachedTo: { kind: 'transition', workflowId: wfRelance.id, transitionKey: 'escalader' },
    hitPolicy: 'unique',
    inputs: [
      { key: 'numero_relance', label: 'Numéro de la relance', type: 'number', fieldKey: 'numero' },
    ],
    outputs: [
      { key: 'escalade', label: 'Escalade', type: 'boolean' },
      {
        key: 'delai_prochaine_relance_jours',
        label: 'Délai avant la relance suivante (jours)',
        type: 'number',
      },
    ],
    rows: [
      { when: { numero_relance: 1 }, then: { escalade: false, delai_prochaine_relance_jours: 5 } },
      { when: { numero_relance: 2 }, then: { escalade: false, delai_prochaine_relance_jours: 3 } },
      { when: { numero_relance: 3 }, then: { escalade: true, delai_prochaine_relance_jours: 0 } },
    ],
  });
  const ruleAnomalie = put<AppRule>({
    ...base('RUL', 'Détection automatique des écarts de rapprochement', ['OPT-06', 'P05.3']),
    kind: 'app_rule',
    key: 'regle_controle_ecriture',
    attachedTo: { kind: 'entity', entityId: entity.ecriture as string },
    hitPolicy: 'unique',
    inputs: [
      {
        key: 'statut_rapprochement',
        label: 'Rapprochement',
        type: 'enum',
        fieldKey: 'statut_rapprochement',
      },
      { key: 'ecart_eleve', label: 'Écart supérieur au seuil', type: 'boolean' },
    ],
    outputs: [
      { key: 'anomalie_a_creer', label: 'Créer une anomalie', type: 'boolean' },
      { key: 'gravite', label: 'Gravité', type: 'text' },
    ],
    rows: [
      {
        when: { statut_rapprochement: 'ecart', ecart_eleve: true },
        then: { anomalie_a_creer: true, gravite: 'majeure' },
      },
      {
        when: { statut_rapprochement: 'ecart', ecart_eleve: false },
        then: { anomalie_a_creer: true, gravite: 'mineure' },
      },
      {
        when: { statut_rapprochement: 'rapprochee' },
        then: { anomalie_a_creer: false, gravite: 'aucune' },
      },
      {
        when: { statut_rapprochement: 'a_rapprocher' },
        then: { anomalie_a_creer: false, gravite: 'aucune' },
      },
    ],
  });
  // Les transitions pointent leur règle.
  const withRule = (wf: AppWorkflow, transitionKey: string, ruleId: string): void => {
    const current = elements[wf.id] as AppWorkflow;
    elements[wf.id] = {
      ...current,
      transitions: current.transitions.map((t) => (t.key === transitionKey ? { ...t, ruleId } : t)),
    };
  };
  withRule(wfDossier, 'completer_collecte', rulePieces.id);
  withRule(wfDossier, 'valider_revision', ruleSeparation.id);
  withRule(wfRelance, 'escalader', ruleEscalade.id);
  void ruleAnomalie;

  // ------------------------------------------------------------------ droits et délégations
  type Grant = [
    RoleKey,
    string,
    Action[],
    AppPermission['scope'],
    AppPermission['fieldRestrictions']?,
    AppPermission['delegations']?,
  ];
  const grants: Grant[] = [
    [
      'expert_comptable',
      'client_cabinet',
      ['read', 'update', 'export'],
      'all',
      [],
      [
        {
          toRoleId: role.chef_de_mission,
          actions: ['read', 'update'],
          maxDays: 30,
          requiresApproval: false,
        },
      ],
    ],
    ['chef_de_mission', 'client_cabinet', ['create', 'read', 'update', 'export'], 'all'],
    ['collaborateur_comptable', 'client_cabinet', ['read'], 'assigned'],
    ['assistant_administratif', 'client_cabinet', ['read'], 'assigned'],
    ['client', 'client_cabinet', ['read'], 'owned', [{ fieldKey: 'statut', access: 'hidden' }]],

    ['expert_comptable', 'dossier', ['read', 'update', 'export'], 'all'],
    [
      'chef_de_mission',
      'dossier',
      ['create', 'read', 'update', 'export', 'import'],
      'all',
      [],
      [
        {
          toRoleId: role.collaborateur_comptable,
          actions: ['update'],
          maxDays: 15,
          requiresApproval: true,
        },
      ],
    ],
    [
      'collaborateur_comptable',
      'dossier',
      ['read', 'update'],
      'assigned',
      [{ fieldKey: 'niveau_controle', access: 'readonly' }],
    ],
    ['assistant_administratif', 'dossier', ['read'], 'assigned'],
    [
      'client',
      'dossier',
      ['read'],
      'owned',
      [
        { fieldKey: 'chef_mission', access: 'hidden' },
        { fieldKey: 'collaborateur', access: 'hidden' },
        { fieldKey: 'niveau_controle', access: 'hidden' },
      ],
    ],

    ['client', 'piece', ['create', 'read'], 'owned'],
    ['assistant_administratif', 'piece', ['create', 'read', 'update'], 'assigned'],
    ['collaborateur_comptable', 'piece', ['read', 'update'], 'assigned'],
    ['chef_de_mission', 'piece', ['read', 'update', 'delete'], 'all'],
    ['expert_comptable', 'piece', ['read'], 'all'],

    ['assistant_administratif', 'relance', ['create', 'read', 'update'], 'assigned'],
    ['chef_de_mission', 'relance', ['read', 'update'], 'all'],
    [
      'client',
      'relance',
      ['read'],
      'owned',
      [{ fieldKey: 'destinataire_courriel', access: 'hidden' }],
    ],
    ['expert_comptable', 'relance', ['read'], 'all'],

    ['collaborateur_comptable', 'ecriture', ['create', 'read', 'update', 'import'], 'assigned'],
    ['chef_de_mission', 'ecriture', ['read', 'update'], 'all'],
    ['expert_comptable', 'ecriture', ['read'], 'all'],

    ['collaborateur_comptable', 'anomalie', ['create', 'read', 'update'], 'assigned'],
    ['chef_de_mission', 'anomalie', ['create', 'read', 'update'], 'all'],
    ['expert_comptable', 'anomalie', ['read'], 'all'],

    ['chef_de_mission', 'controle_qualite', ['create', 'read', 'update'], 'all'],
    ['expert_comptable', 'controle_qualite', ['read', 'update'], 'all'],
  ];
  const readers: Record<string, RoleKey[]> = {};
  const writers: Record<string, RoleKey[]> = {};
  for (const [roleKey, entityKey, actions, scope, restrictions, delegations] of grants) {
    const roleLabel = roleSpecs[roleKey].label;
    put<AppPermission>({
      ...base('PRM', `${roleLabel} sur ${entityOf(entityKey).label}`, [
        ...(entityFrom[entityKey as string] as string[]),
        roleSpecs[roleKey].actor,
      ]),
      kind: 'app_permission',
      roleId: role[roleKey],
      entityId: entity[entityKey] as string,
      actions,
      scope,
      fieldRestrictions: restrictions ?? [],
      delegations: delegations ?? [],
    });
    if (actions.includes('read')) (readers[entityKey] ??= []).push(roleKey);
    if (actions.includes('create') || actions.includes('update')) {
      (writers[entityKey] ??= []).push(roleKey);
    }
  }

  // ------------------------------------------------------------------ écrans
  const rolesOf = (keys: RoleKey[] | undefined): string[] => (keys ?? []).map((k) => role[k]);
  const screenFieldModes: Record<string, AppScreen['fields']> = {
    'piece:liste': [{ fieldKey: 'commentaire', mode: 'hidden' }],
    'relance:formulaire': [{ fieldKey: 'date_envoi', mode: 'readonly' }],
    'ecriture:formulaire': [{ fieldKey: 'statut_rapprochement', mode: 'readonly' }],
  };
  for (const spec of entitySpecs) {
    for (const [suffix, type, label, users] of [
      ['liste', 'list', 'Liste', readers[spec.key]],
      ['fiche', 'detail', 'Fiche', readers[spec.key]],
      ['formulaire', 'form', 'Formulaire', writers[spec.key]],
    ] as const) {
      put<AppScreen>({
        ...base('SCR', `${label} : ${spec.label}`, spec.from),
        kind: 'app_screen',
        key: `${spec.key}_${suffix}`,
        type,
        entityId: entity[spec.key] as string,
        roleIds: rolesOf(users),
        fields: screenFieldModes[`${spec.key}:${suffix}`] ?? [],
      });
    }
  }
  for (const [key, label, wf, roles, codes] of [
    [
      'taches_dossiers',
      'Mes tâches : dossiers',
      wfDossier,
      internal,
      ['P03.2', 'P04.1', 'P05.1', 'P06.1', 'P10.1'],
    ],
    [
      'taches_relances',
      'Mes tâches : relances',
      wfRelance,
      ['assistant_administratif', 'chef_de_mission'],
      ['P04.2'],
    ],
    [
      'taches_anomalies',
      'Mes tâches : anomalies',
      wfAnomalie,
      ['collaborateur_comptable', 'chef_de_mission'],
      ['P06.2'],
    ],
  ] as const) {
    put<AppScreen>({
      ...base('SCR', label, codes),
      kind: 'app_screen',
      key,
      type: 'tasks',
      roleIds: rolesOf([...roles]),
      fields: [],
      workflowId: wf.id,
    });
  }

  // ------------------------------------------------------------------ indicateurs
  const indicatorSpecs: (Omit<
    AppIndicator,
    keyof ReturnType<typeof base> | 'kind' | 'roleIds' | 'workflowId'
  > & {
    label: string;
    workflow: AppWorkflow;
    roles: RoleKey[];
    from: string[];
  })[] = [
    {
      label: 'Délai moyen de collecte des pièces',
      key: 'delai_collecte',
      workflow: wfDossier,
      measure: 'avg_duration',
      fromStateKey: 'collecte',
      toStateKey: 'production',
      unit: 'days',
      thresholds: { warning: 10, critical: 15 },
      roles: ['chef_de_mission', 'expert_comptable'],
      from: ['P04.1', 'IND-01'],
    },
    {
      label: 'Dossiers en retard de production',
      key: 'dossiers_en_retard',
      workflow: wfDossier,
      measure: 'overdue_count',
      stateKey: 'production',
      unit: 'count',
      thresholds: { warning: 3, critical: 8 },
      roles: ['chef_de_mission', 'expert_comptable'],
      from: ['P05.1'],
    },
    {
      label: 'Taux de refus à la validation',
      key: 'taux_rejet_validation',
      workflow: wfDossier,
      measure: 'rejection_rate',
      stateKey: 'validation',
      unit: 'percent',
      thresholds: { warning: 10, critical: 25 },
      roles: ['chef_de_mission', 'expert_comptable'],
      from: ['P10.2'],
    },
    {
      label: 'Charge par collaborateur',
      key: 'charge_collaborateur',
      workflow: wfDossier,
      measure: 'load_per_assignee',
      unit: 'count',
      thresholds: {},
      roles: ['chef_de_mission', 'expert_comptable'],
      from: ['ACT-03', 'P05.1'],
    },
    {
      label: 'Délai de réponse du client',
      key: 'delai_reponse_client',
      workflow: wfRelance,
      measure: 'avg_duration',
      fromStateKey: 'envoyee',
      toStateKey: 'repondue',
      unit: 'days',
      thresholds: { warning: 7, critical: 10 },
      roles: ['assistant_administratif', 'chef_de_mission'],
      from: ['IND-01', 'P04.2'],
    },
    {
      label: 'Relances escaladées',
      key: 'relances_escaladees',
      workflow: wfRelance,
      measure: 'count_in_state',
      stateKey: 'escaladee',
      unit: 'count',
      thresholds: { warning: 5 },
      roles: ['assistant_administratif', 'chef_de_mission'],
      from: ['IND-02', 'OPT-03'],
    },
  ];
  const kpi: Record<string, string> = {};
  for (const spec of indicatorSpecs) {
    const { label, workflow, roles, from: codes, ...rest } = spec;
    kpi[spec.key] = put<AppIndicator>({
      ...base('KPI', label, codes),
      kind: 'app_indicator',
      ...rest,
      workflowId: workflow.id,
      roleIds: rolesOf(roles),
    }).id;
  }
  for (const [key, label, roles, indicators, codes] of [
    [
      'tableau_de_bord_cabinet',
      'Tableau de bord du cabinet',
      ['expert_comptable', 'chef_de_mission'],
      ['delai_collecte', 'dossiers_en_retard', 'taux_rejet_validation', 'charge_collaborateur'],
      ['P04.1', 'P05.1', 'P10.2'],
    ],
    [
      'tableau_de_bord_relances',
      'Tableau de bord des relances',
      ['assistant_administratif', 'chef_de_mission'],
      ['delai_reponse_client', 'relances_escaladees'],
      ['P04.2', 'IND-01', 'IND-02'],
    ],
  ] as const) {
    put<AppScreen>({
      ...base('SCR', label, codes),
      kind: 'app_screen',
      key,
      type: 'dashboard',
      roleIds: rolesOf([...roles]),
      fields: [],
      indicatorIds: indicators.map((k) => kpi[k] as string),
    });
  }

  // ------------------------------------------------------------------ notifications
  const notif = (
    key: string,
    label: string,
    event: AppNotification['event'],
    recipients: AppNotification['recipients'],
    channels: AppNotification['channels'],
    subject: string,
    body: string,
    codes: string[],
  ): void => {
    put<AppNotification>({
      ...base('NTF', label, codes),
      kind: 'app_notification',
      key,
      event,
      recipients,
      channels,
      template: { subject, body },
    });
  };
  const toRole = (k: RoleKey): AppNotification['recipients'][number] => ({
    kind: 'role',
    roleId: role[k],
  });
  notif(
    'relance_client',
    'Relance des pièces manquantes envoyée au client',
    { kind: 'transition', workflowId: wfRelance.id, transitionKey: 'envoyer' },
    [{ kind: 'field', entityId: entity.relance as string, fieldKey: 'destinataire_courriel' }],
    ['email'],
    'Pièces manquantes pour votre dossier',
    'Bonjour, il nous manque des pièces pour votre dossier : {{motif}}. Merci de les déposer avant le {{date_limite_reponse}}.',
    ['DON-01', 'OPT-02', 'P04.2.2'],
  );
  notif(
    'dossier_affecte',
    'Dossier affecté',
    { kind: 'transition', workflowId: wfDossier.id, transitionKey: 'affecter' },
    [toRole('assistant_administratif'), toRole('collaborateur_comptable')],
    ['in_app', 'email'],
    'Un dossier vous est affecté',
    'Le dossier de l’exercice {{exercice}} vous est affecté. Échéance : {{date_echeance}}.',
    ['P03.2'],
  );
  notif(
    'rappel_collecte',
    'Rappel de collecte',
    { kind: 'reminder', workflowId: wfDossier.id, stateKey: 'collecte' },
    [toRole('assistant_administratif')],
    ['in_app'],
    'Collecte en attente',
    'Des pièces manquent encore pour le dossier de l’exercice {{exercice}}.',
    ['P04.1', 'OPT-02'],
  );
  notif(
    'escalade_collecte',
    'Escalade de la collecte',
    { kind: 'escalation', workflowId: wfDossier.id, stateKey: 'collecte' },
    [toRole('chef_de_mission')],
    ['in_app', 'email'],
    'Collecte sans réponse du client',
    'Le dossier de l’exercice {{exercice}} reste en collecte au-delà du délai prévu.',
    ['OPT-03', 'RG-030'],
  );
  notif(
    'retard_production',
    'Retard de production',
    { kind: 'overdue', workflowId: wfDossier.id, stateKey: 'production' },
    [toRole('chef_de_mission')],
    ['in_app'],
    'Production en retard',
    'La production du dossier de l’exercice {{exercice}} dépasse le délai prévu.',
    ['P05.1', 'OPT-08'],
  );
  notif(
    'corrections_demandees',
    'Corrections demandées',
    { kind: 'transition', workflowId: wfDossier.id, transitionKey: 'demander_corrections' },
    [toRole('collaborateur_comptable')],
    ['in_app'],
    'Corrections demandées',
    'Le contrôle qualité du dossier de l’exercice {{exercice}} demande des corrections.',
    ['P10.3'],
  );
  notif(
    'validation_requise',
    'Validation requise',
    { kind: 'state_entered', workflowId: wfDossier.id, stateKey: 'validation' },
    [toRole('expert_comptable')],
    ['in_app', 'email'],
    'Dossier à valider',
    'Le dossier de l’exercice {{exercice}} attend votre validation.',
    ['P10.2'],
  );
  notif(
    'piece_recue',
    'Pièce reçue',
    { kind: 'document_received', documentTypeId: doc.piece_comptable as string },
    [toRole('assistant_administratif')],
    ['in_app'],
    'Nouvelle pièce reçue',
    'Une pièce a été déposée : {{type_piece}}.',
    ['P04.1'],
  );
  notif(
    'escalade_relance',
    'Escalade d’une relance',
    { kind: 'escalation', workflowId: wfRelance.id, stateKey: 'envoyee' },
    [toRole('chef_de_mission')],
    ['in_app', 'email'],
    'Relance sans réponse',
    'La relance numéro {{numero}} reste sans réponse du client.',
    ['OPT-03', 'RG-030', 'IND-02'],
  );

  // ------------------------------------------------------------------ exceptions
  put<AppException>({
    ...base('EXC', 'Pièces non fournies dans le délai', ['RG-030', 'OPT-03', 'P04.2.2.4']),
    kind: 'app_exception',
    key: 'pieces_non_fournies',
    workflowId: wfDossier.id,
    trigger: { kind: 'state_overdue', stateKey: 'collecte', afterDays: 12 },
    circuit: [
      { label: 'Prévenir le chef de mission', roleId: role.chef_de_mission, action: 'notify' },
      {
        label: 'Escalader à l’expert-comptable',
        roleId: role.expert_comptable,
        action: 'escalate',
      },
    ],
    resumeStateKey: 'collecte',
  });
  put<AppException>({
    ...base('EXC', 'Anomalie majeure détectée', ['P06.2', 'OPT-07']),
    kind: 'app_exception',
    key: 'anomalie_majeure',
    workflowId: wfDossier.id,
    trigger: { kind: 'event', event: 'anomalie_majeure_detectee' },
    circuit: [
      { label: 'Bloquer le passage en contrôle', roleId: role.chef_de_mission, action: 'block' },
      {
        label: 'Régulariser les écritures',
        roleId: role.collaborateur_comptable,
        action: 'reassign',
      },
      { label: 'Reprendre la révision', roleId: role.chef_de_mission, action: 'resume' },
    ],
    resumeStateKey: 'revision',
  });
  put<AppException>({
    ...base(
      'EXC',
      'Situation imprévue',
      [],
      'Signalement générique prévu pour toute application : le TO-BE ne modélise pas toutes les exceptions',
    ),
    kind: 'app_exception',
    key: 'situation_imprevue',
    workflowId: wfDossier.id,
    trigger: { kind: 'manual' },
    circuit: [
      { label: 'Signaler au chef de mission', roleId: role.chef_de_mission, action: 'notify' },
      {
        label: 'Décision de l’expert-comptable',
        roleId: role.expert_comptable,
        action: 'escalate',
      },
    ],
    generic: true,
  });

  // ------------------------------------------------------------------ charte
  put<AppBranding>({
    ...base(
      'BRD',
      'Charte de l’application',
      [],
      'Charte par défaut, à personnaliser par le client',
    ),
    kind: 'app_branding',
    appName: 'Suivi des dossiers du cabinet',
    colors: {
      primary: '#1d3557',
      onPrimary: '#ffffff',
      background: '#ffffff',
      text: '#1a1a1a',
      accent: '#a4161a',
    },
  });

  return {
    schemaVersion: CURRENT_APP_SCHEMA_VERSION,
    missionId: options.missionId ?? toBe.missionId,
    version: 1,
    toBeVersion: toBe.version,
    elements,
    rejectedHypotheses: [],
  };
}
