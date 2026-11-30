import type { BusinessModel } from '../../schema/business-model.js';
import type { AppModel } from '../schema/app-model.js';
import type { AppElement } from '../schema/element.js';
import type {
  AppBranding,
  AppException,
  AppIndicator,
  AppNotification,
  AppPermission,
  AppRule,
  AppScreen,
  AppWorkflow,
} from '../schema/elements.js';
import type { AppElementKind } from '../schema/kinds.js';
import { collectAppRefs } from './refs.js';
import { appElementsOfKind, compareAppElements, compareNatural } from './sort.js';

export type AppCoherenceCode =
  // Intégrité (erreurs)
  | 'DANGLING_REFERENCE'
  | 'REFERENCE_WRONG_KIND'
  | 'DUPLICATE_KEY'
  | 'UNKNOWN_FIELD_REFERENCE'
  | 'UNKNOWN_STATE_REFERENCE'
  | 'UNKNOWN_TRANSITION_REFERENCE'
  | 'FIELD_TYPE_MISMATCH'
  | 'ROLE_AUTH_MISMATCH'
  | 'WORKFLOW_INITIAL_STATE'
  | 'BRANDING_MISSING'
  | 'BRANDING_DUPLICATE'
  // Complétude (avertissements)
  | 'SCREEN_WITHOUT_ROLE'
  | 'SCREEN_WITHOUT_TARGET'
  | 'ENTITY_WITHOUT_FIELDS'
  | 'ENTITY_WITHOUT_SCREEN'
  | 'ENTITY_WITHOUT_PERMISSION'
  | 'ENTITY_WITHOUT_RETENTION'
  | 'ROLE_WITHOUT_SCREEN'
  | 'WORKFLOW_WITHOUT_FINAL_STATE'
  | 'STATE_UNREACHABLE'
  | 'STATE_DEAD_END'
  | 'TRANSITION_WITHOUT_ROLE'
  | 'TASK_WITHOUT_ASSIGNEE'
  | 'RULE_INCOMPLETE'
  | 'RULE_AMBIGUOUS'
  | 'RULE_TRANSITION_MISMATCH'
  | 'PERMISSION_DUPLICATE'
  | 'PERMISSION_WITHOUT_ACTIONS'
  | 'DELEGATION_INVALID'
  | 'NOTIFICATION_WITHOUT_RECIPIENT'
  | 'NOTIFICATION_WITHOUT_CHANNEL'
  | 'INDICATOR_INVALID'
  | 'INDICATOR_THRESHOLD_ORDER'
  | 'EXCEPTION_WITHOUT_CIRCUIT'
  | 'BRANDING_CONTRAST'
  // Lien avec le TO-BE
  | 'FROM_IDS_MISSING'
  | 'FROM_ID_UNKNOWN';

export interface AppCoherenceIssue {
  code: AppCoherenceCode;
  /** `error` : le modèle est inexploitable tel quel ; `warning` : à compléter ou à vérifier. */
  severity: 'error' | 'warning';
  elementId: string;
  /** Localisation précise dans l'élément (ex. `transitions[submit]`) : distingue deux constats d'un même code. */
  path?: string;
  message: string;
  relatedIds?: string[];
}

export interface AppCoherenceOptions {
  /** Modèle métier (TO-BE) : vérifie que chaque `fromIds` désigne un élément qui existe encore. */
  toBe?: BusinessModel;
}

/** Rapport minimal de contraste exigé par le RGAA pour du texte courant (AA). */
export const MIN_CONTRAST_RATIO = 4.5;

function luminance(hex: string): number {
  const channel = (i: number): number => {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

/** Rapport de contraste WCAG entre deux couleurs `#rrggbb` (de 1 à 21). */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const KEYED_KINDS: readonly AppElementKind[] = [
  'app_entity',
  'app_role',
  'app_screen',
  'app_workflow',
  'app_rule',
  'app_notification',
  'app_document_type',
  'app_indicator',
  'app_exception',
];

/** Éléments qui portent une clé technique. */
type Keyed = Extract<AppElement, { key: string }>;

/**
 * Contrôles de cohérence du modèle de l'application (spécification increment-2, section 2).
 * Fonction pure et déterministe : ce sont des constats affichés au consultant, ils n'empêchent
 * jamais l'enregistrement. Un modèle qui ne produit aucun constat est prêt à être soumis au
 * validateur.
 */
export function checkAppCoherence(
  model: AppModel,
  options: AppCoherenceOptions = {},
): AppCoherenceIssue[] {
  const issues: AppCoherenceIssue[] = [];
  const add = (
    el: AppElement,
    code: AppCoherenceCode,
    severity: 'error' | 'warning',
    message: string,
    path?: string,
    relatedIds?: string[],
  ): void => {
    issues.push({
      code,
      severity,
      elementId: el.id,
      message,
      ...(path === undefined ? {} : { path }),
      ...(relatedIds === undefined ? {} : { relatedIds }),
    });
  };
  const error = (el: AppElement, code: AppCoherenceCode, message: string, path?: string): void =>
    add(el, code, 'error', message, path);
  const warn = (el: AppElement, code: AppCoherenceCode, message: string, path?: string): void =>
    add(el, code, 'warning', message, path);

  const all = Object.values(model.elements);
  const get = (id: string | undefined): AppElement | undefined =>
    id === undefined ? undefined : model.elements[id];
  const label = (el: AppElement): string => `${el.code} « ${el.label} »`;

  const entities = appElementsOfKind(model, 'app_entity');
  const roles = appElementsOfKind(model, 'app_role');
  const screens = appElementsOfKind(model, 'app_screen');
  const workflows = appElementsOfKind(model, 'app_workflow');
  const rules = appElementsOfKind(model, 'app_rule');
  const permissions = appElementsOfKind(model, 'app_permission');
  const notifications = appElementsOfKind(model, 'app_notification');
  const indicators = appElementsOfKind(model, 'app_indicator');
  const exceptions = appElementsOfKind(model, 'app_exception');
  const retentions = appElementsOfKind(model, 'app_retention');
  const brandings = appElementsOfKind(model, 'app_branding');

  // ------------------------------------------------------------------ références entre éléments
  const expected: Record<string, { kinds: readonly AppElementKind[]; what: string }> = {
    entityId: { kinds: ['app_entity'], what: 'un objet' },
    referenceEntityId: { kinds: ['app_entity'], what: 'un objet' },
    documentTypeId: { kinds: ['app_document_type'], what: 'un type de pièce' },
    roleIds: { kinds: ['app_role'], what: 'un rôle' },
    roleId: { kinds: ['app_role'], what: 'un rôle' },
    toRoleId: { kinds: ['app_role'], what: 'un rôle' },
    assigneeRoleIds: { kinds: ['app_role'], what: 'un rôle' },
    uploadRoleIds: { kinds: ['app_role'], what: 'un rôle' },
    workflowId: { kinds: ['app_workflow'], what: 'un circuit' },
    ruleId: { kinds: ['app_rule'], what: 'une règle' },
    indicatorIds: { kinds: ['app_indicator'], what: 'un indicateur' },
  };
  for (const el of all) {
    for (const ref of collectAppRefs(el)) {
      const target = get(ref.targetId);
      if (target === undefined) {
        error(
          el,
          'DANGLING_REFERENCE',
          `${label(el)} référence un élément qui n'existe pas (${ref.path}).`,
          ref.path,
        );
        continue;
      }
      const prop = ref.path.split('.').at(-1)?.replace('[]', '') ?? '';
      const rule = expected[prop];
      if (rule !== undefined && !rule.kinds.includes(target.kind)) {
        error(
          el,
          'REFERENCE_WRONG_KIND',
          `${label(el)} : ${ref.path} doit désigner ${rule.what}, pas ${label(target)}.`,
          ref.path,
        );
      }
    }
  }

  // ------------------------------------------------------------------ clés uniques
  for (const kind of KEYED_KINDS) {
    const seen = new Map<string, Keyed>();
    for (const el of appElementsOfKind(model, kind) as Keyed[]) {
      const first = seen.get(el.key);
      if (first === undefined) seen.set(el.key, el);
      else {
        error(
          el,
          'DUPLICATE_KEY',
          `${label(el)} : la clé « ${el.key} » est déjà portée par ${label(first)}.`,
          'key',
        );
      }
    }
  }
  const duplicateItems = (el: AppElement, collection: string, keys: readonly string[]): void => {
    const seen = new Set<string>();
    for (const k of keys) {
      if (seen.has(k)) {
        error(
          el,
          'DUPLICATE_KEY',
          `${label(el)} : « ${k} » est répété dans ${collection}.`,
          `${collection}[${k}]`,
        );
      }
      seen.add(k);
    }
  };

  // ------------------------------------------------------------------ objets
  const fieldKeysOf = (entityId: string | undefined): ReadonlySet<string> | undefined => {
    const e = get(entityId);
    return e?.kind === 'app_entity' ? new Set(e.fields.map((f) => f.key)) : undefined;
  };
  const unknownField = (
    el: AppElement,
    entityId: string | undefined,
    key: string,
    path: string,
  ) => {
    const keys = fieldKeysOf(entityId);
    if (keys === undefined || keys.has(key)) return;
    error(
      el,
      'UNKNOWN_FIELD_REFERENCE',
      `${label(el)} : le champ « ${key} » n'existe pas dans ${label(get(entityId) as AppElement)}.`,
      path,
    );
  };

  for (const entity of entities) {
    duplicateItems(
      entity,
      'fields',
      entity.fields.map((f) => f.key),
    );
    duplicateItems(
      entity,
      'constraints',
      entity.constraints.map((c) => c.key),
    );
    if (entity.fields.length === 0) {
      warn(entity, 'ENTITY_WITHOUT_FIELDS', `${label(entity)} n'a aucun champ.`);
    }
    for (const f of entity.fields) {
      const where = `fields[${f.key}]`;
      if (f.type === 'enum' && (f.enumValues === undefined || f.enumValues.length === 0)) {
        error(
          entity,
          'FIELD_TYPE_MISMATCH',
          `${label(entity)} : le champ « ${f.key} » est une énumération sans valeur.`,
          where,
        );
      }
      if (f.type === 'reference' && f.referenceEntityId === undefined) {
        error(
          entity,
          'FIELD_TYPE_MISMATCH',
          `${label(entity)} : le champ « ${f.key} » est une référence sans objet visé.`,
          where,
        );
      }
      if (f.type === 'document' && f.documentTypeId === undefined) {
        error(
          entity,
          'FIELD_TYPE_MISMATCH',
          `${label(entity)} : le champ « ${f.key} » est un document sans type de pièce.`,
          where,
        );
      }
    }
    for (const c of entity.constraints) {
      for (const k of c.fieldKeys) unknownField(entity, entity.id, k, `constraints[${c.key}]`);
    }
    const hasScreen = screens.some((s) => s.entityId === entity.id);
    if (!hasScreen) {
      warn(entity, 'ENTITY_WITHOUT_SCREEN', `${label(entity)} n'a aucun écran.`);
    }
    const readable = permissions.some(
      (p) => p.entityId === entity.id && p.actions.includes('read'),
    );
    if (!readable) {
      warn(
        entity,
        'ENTITY_WITHOUT_PERMISSION',
        `${label(entity)} : aucun rôle n'a le droit de le lire.`,
      );
    }
    const personal = entity.fields.some((f) => f.personalData === true);
    const retained = retentions.some(
      (r) => r.subject.kind === 'entity' && r.subject.entityId === entity.id,
    );
    if (personal && !retained) {
      warn(
        entity,
        'ENTITY_WITHOUT_RETENTION',
        `${label(entity)} contient des données personnelles sans durée de conservation.`,
      );
    }
  }

  // ------------------------------------------------------------------ rôles
  for (const role of roles) {
    const expectedAuth = role.external ? 'password' : 'password_totp';
    if (role.authentication !== expectedAuth) {
      error(
        role,
        'ROLE_AUTH_MISMATCH',
        role.external
          ? `${label(role)} : un rôle externe se connecte par mot de passe seul.`
          : `${label(role)} : un rôle interne se connecte avec le double facteur.`,
        'authentication',
      );
    }
    if (role.administrator !== true && !screens.some((s) => s.roleIds.includes(role.id))) {
      warn(role, 'ROLE_WITHOUT_SCREEN', `${label(role)} n'a accès à aucun écran.`);
    }
  }

  // ------------------------------------------------------------------ écrans
  for (const screen of screens as AppScreen[]) {
    if (screen.roleIds.length === 0) {
      warn(screen, 'SCREEN_WITHOUT_ROLE', `${label(screen)} n'est accessible à aucun rôle.`);
    }
    const needsEntity =
      screen.type === 'list' || screen.type === 'detail' || screen.type === 'form';
    if (needsEntity && screen.entityId === undefined) {
      warn(screen, 'SCREEN_WITHOUT_TARGET', `${label(screen)} n'affiche aucun objet.`, 'entityId');
    }
    if (screen.type === 'tasks' && screen.workflowId === undefined) {
      warn(
        screen,
        'SCREEN_WITHOUT_TARGET',
        `${label(screen)} n'indique aucun circuit.`,
        'workflowId',
      );
    }
    if (screen.type === 'dashboard' && (screen.indicatorIds ?? []).length === 0) {
      warn(
        screen,
        'SCREEN_WITHOUT_TARGET',
        `${label(screen)} n'affiche aucun indicateur.`,
        'indicatorIds',
      );
    }
    duplicateItems(
      screen,
      'fields',
      screen.fields.map((f) => f.fieldKey),
    );
    for (const f of screen.fields)
      unknownField(screen, screen.entityId, f.fieldKey, `fields[${f.fieldKey}]`);
  }

  // ------------------------------------------------------------------ circuits
  const stateKeys = (wf: AppElement | undefined): ReadonlySet<string> | undefined =>
    wf?.kind === 'app_workflow' ? new Set(wf.states.map((s) => s.key)) : undefined;
  const unknownState = (
    el: AppElement,
    workflowId: string | undefined,
    key: string,
    path: string,
  ) => {
    const keys = stateKeys(get(workflowId));
    if (keys === undefined || keys.has(key)) return;
    error(
      el,
      'UNKNOWN_STATE_REFERENCE',
      `${label(el)} : l'état « ${key} » n'existe pas dans ${label(get(workflowId) as AppElement)}.`,
      path,
    );
  };

  for (const wf of workflows as AppWorkflow[]) {
    duplicateItems(
      wf,
      'states',
      wf.states.map((s) => s.key),
    );
    duplicateItems(
      wf,
      'transitions',
      wf.transitions.map((t) => t.key),
    );
    const keys = new Set(wf.states.map((s) => s.key));
    const initial = wf.states.filter((s) => s.initial === true);
    if (initial.length !== 1) {
      error(
        wf,
        'WORKFLOW_INITIAL_STATE',
        `${label(wf)} doit avoir exactement un état initial (${initial.length} trouvé(s)).`,
        'states',
      );
    }
    if (!wf.states.some((s) => s.final === true)) {
      warn(wf, 'WORKFLOW_WITHOUT_FINAL_STATE', `${label(wf)} n'a aucun état final.`, 'states');
    }
    for (const t of wf.transitions) {
      const where = `transitions[${t.key}]`;
      for (const end of [t.from, t.to]) {
        if (!keys.has(end)) {
          error(
            wf,
            'UNKNOWN_STATE_REFERENCE',
            `${label(wf)} : la transition « ${t.key} » vise l'état inconnu « ${end} ».`,
            where,
          );
        }
      }
      if (t.roleIds.length === 0) {
        warn(
          wf,
          'TRANSITION_WITHOUT_ROLE',
          `${label(wf)} : la transition « ${t.key} » n'est autorisée à aucun rôle.`,
          where,
        );
      }
      if (t.ruleId !== undefined) {
        const rule = get(t.ruleId);
        if (
          rule?.kind === 'app_rule' &&
          !(
            rule.attachedTo.kind === 'transition' &&
            rule.attachedTo.workflowId === wf.id &&
            rule.attachedTo.transitionKey === t.key
          )
        ) {
          warn(
            wf,
            'RULE_TRANSITION_MISMATCH',
            `${label(wf)} : la règle ${label(rule)} de la transition « ${t.key} » n'est pas rattachée à cette transition.`,
            where,
          );
        }
      }
    }
    // Atteignabilité depuis l'état initial, impasses.
    const next = new Map<string, string[]>();
    for (const t of wf.transitions) next.set(t.from, [...(next.get(t.from) ?? []), t.to]);
    const reached = new Set<string>();
    const stack = initial.map((s) => s.key);
    while (stack.length > 0) {
      const k = stack.pop() as string;
      if (reached.has(k)) continue;
      reached.add(k);
      stack.push(...(next.get(k) ?? []));
    }
    for (const s of wf.states) {
      if (initial.length === 1 && !reached.has(s.key)) {
        warn(
          wf,
          'STATE_UNREACHABLE',
          `${label(wf)} : l'état « ${s.key} » n'est atteignable depuis aucune transition.`,
          `states[${s.key}]`,
        );
      }
      if (s.final !== true && (next.get(s.key) ?? []).length === 0) {
        warn(
          wf,
          'STATE_DEAD_END',
          `${label(wf)} : l'état « ${s.key} » n'a aucune sortie et n'est pas final.`,
          `states[${s.key}]`,
        );
      }
      if (s.task !== undefined && s.task.assigneeRoleIds.length === 0) {
        warn(
          wf,
          'TASK_WITHOUT_ASSIGNEE',
          `${label(wf)} : la tâche de l'état « ${s.key} » n'est affectée à aucun rôle.`,
          `states[${s.key}]`,
        );
      }
    }
  }

  // ------------------------------------------------------------------ règles
  for (const rule of rules as AppRule[]) {
    const target = rule.attachedTo;
    let entityId: string | undefined;
    if (target.kind === 'transition') {
      const wf = get(target.workflowId);
      if (wf?.kind === 'app_workflow') {
        entityId = wf.entityId;
        if (!wf.transitions.some((t) => t.key === target.transitionKey)) {
          error(
            rule,
            'UNKNOWN_TRANSITION_REFERENCE',
            `${label(rule)} : la transition « ${target.transitionKey} » n'existe pas dans ${label(wf)}.`,
            'attachedTo',
          );
        }
      }
    } else {
      entityId = target.entityId;
      if (target.kind === 'field')
        unknownField(rule, target.entityId, target.fieldKey, 'attachedTo');
    }
    duplicateItems(
      rule,
      'inputs',
      rule.inputs.map((c) => c.key),
    );
    duplicateItems(
      rule,
      'outputs',
      rule.outputs.map((c) => c.key),
    );
    for (const c of rule.inputs) {
      if (c.fieldKey !== undefined) unknownField(rule, entityId, c.fieldKey, `inputs[${c.key}]`);
    }
    const inKeys = new Set(rule.inputs.map((c) => c.key));
    const outKeys = new Set(rule.outputs.map((c) => c.key));
    const incomplete = (message: string, path?: string): void =>
      warn(rule, 'RULE_INCOMPLETE', `${label(rule)} : ${message}`, path);
    if (rule.inputs.length === 0) incomplete("aucune entrée n'est définie.", 'inputs');
    if (rule.outputs.length === 0) incomplete("aucune sortie n'est définie.", 'outputs');
    if (rule.rows.length === 0) incomplete("aucune ligne n'est définie.", 'rows');
    const seenWhen = new Set<string>();
    rule.rows.forEach((row, i) => {
      const where = `rows[${i + 1}]`;
      for (const k of Object.keys(row.when)) {
        if (!inKeys.has(k))
          incomplete(`la ligne ${i + 1} teste l'entrée inconnue « ${k} ».`, where);
      }
      for (const k of Object.keys(row.then)) {
        if (!outKeys.has(k))
          incomplete(`la ligne ${i + 1} renseigne la sortie inconnue « ${k} ».`, where);
      }
      for (const k of outKeys) {
        if (!(k in row.then))
          incomplete(`la ligne ${i + 1} ne renseigne pas la sortie « ${k} ».`, where);
      }
      const signature = JSON.stringify(
        [...inKeys].sort(compareNatural).map((k) => row.when[k] ?? null),
      );
      if (rule.hitPolicy === 'unique' && seenWhen.has(signature)) {
        warn(
          rule,
          'RULE_AMBIGUOUS',
          `${label(rule)} : la ligne ${i + 1} répète des conditions déjà utilisées (politique « unique »).`,
          where,
        );
      }
      seenWhen.add(signature);
    });
  }

  // ------------------------------------------------------------------ droits
  const pairs = new Map<string, AppPermission>();
  for (const p of permissions as AppPermission[]) {
    const pair = `${p.roleId}|${p.entityId}`;
    const first = pairs.get(pair);
    if (first === undefined) pairs.set(pair, p);
    else {
      warn(
        p,
        'PERMISSION_DUPLICATE',
        `${label(p)} répète le droit ${label(first)} (même rôle, même objet).`,
      );
    }
    if (p.actions.length === 0) {
      warn(p, 'PERMISSION_WITHOUT_ACTIONS', `${label(p)} n'accorde aucune action.`, 'actions');
    }
    for (const r of p.fieldRestrictions) {
      unknownField(p, p.entityId, r.fieldKey, `fieldRestrictions[${r.fieldKey}]`);
    }
    for (const d of p.delegations) {
      const where = `delegations[${d.toRoleId}]`;
      if (d.toRoleId === p.roleId) {
        warn(
          p,
          'DELEGATION_INVALID',
          `${label(p)} : un rôle ne peut pas se déléguer ses droits.`,
          where,
        );
      }
      const extra = d.actions.filter((a) => !p.actions.includes(a));
      if (extra.length > 0) {
        warn(
          p,
          'DELEGATION_INVALID',
          `${label(p)} : la délégation dépasse les droits du rôle (${extra.join(', ')}).`,
          where,
        );
      }
    }
  }

  // ------------------------------------------------------------------ notifications
  for (const n of notifications as AppNotification[]) {
    if (n.recipients.length === 0) {
      warn(
        n,
        'NOTIFICATION_WITHOUT_RECIPIENT',
        `${label(n)} n'a aucun destinataire.`,
        'recipients',
      );
    }
    if (n.channels.length === 0) {
      warn(n, 'NOTIFICATION_WITHOUT_CHANNEL', `${label(n)} n'a aucun canal d'envoi.`, 'channels');
    }
    const ev = n.event;
    if (ev.kind === 'transition') {
      const wf = get(ev.workflowId);
      if (wf?.kind === 'app_workflow' && !wf.transitions.some((t) => t.key === ev.transitionKey)) {
        error(
          n,
          'UNKNOWN_TRANSITION_REFERENCE',
          `${label(n)} : la transition « ${ev.transitionKey} » n'existe pas dans ${label(wf)}.`,
          'event',
        );
      }
    } else if (ev.kind !== 'document_received') {
      unknownState(n, ev.workflowId, ev.stateKey, 'event');
    }
    for (const r of n.recipients) {
      if (r.kind === 'field') unknownField(n, r.entityId, r.fieldKey, 'recipients');
    }
  }

  // ------------------------------------------------------------------ indicateurs
  for (const ind of indicators as AppIndicator[]) {
    for (const [prop, key] of [
      ['stateKey', ind.stateKey],
      ['fromStateKey', ind.fromStateKey],
      ['toStateKey', ind.toStateKey],
    ] as const) {
      if (key !== undefined) unknownState(ind, ind.workflowId, key, prop);
    }
    const needs: Record<AppIndicator['measure'], (keyof AppIndicator)[]> = {
      count_in_state: ['stateKey'],
      overdue_count: ['stateKey'],
      rejection_rate: ['stateKey'],
      avg_duration: ['fromStateKey', 'toStateKey'],
      load_per_assignee: [],
    };
    for (const prop of needs[ind.measure]) {
      if (ind[prop] === undefined) {
        warn(
          ind,
          'INDICATOR_INVALID',
          `${label(ind)} : la mesure « ${ind.measure} » exige ${prop}.`,
          prop,
        );
      }
    }
    const { warning, critical } = ind.thresholds;
    if (warning !== undefined && critical !== undefined && warning > critical) {
      warn(
        ind,
        'INDICATOR_THRESHOLD_ORDER',
        `${label(ind)} : le seuil d'alerte dépasse le seuil critique.`,
        'thresholds',
      );
    }
  }

  // ------------------------------------------------------------------ exceptions
  for (const ex of exceptions as AppException[]) {
    if (ex.circuit.length === 0) {
      warn(
        ex,
        'EXCEPTION_WITHOUT_CIRCUIT',
        `${label(ex)} n'a aucune étape de traitement.`,
        'circuit',
      );
    }
    if (ex.trigger.kind === 'state_overdue')
      unknownState(ex, ex.workflowId, ex.trigger.stateKey, 'trigger');
    if (ex.resumeStateKey !== undefined)
      unknownState(ex, ex.workflowId, ex.resumeStateKey, 'resumeStateKey');
  }

  // ------------------------------------------------------------------ charte
  if (brandings.length === 0) {
    const anchor = [...all].sort(compareAppElements)[0];
    if (anchor !== undefined) {
      error(anchor, 'BRANDING_MISSING', "Le modèle n'a pas de charte (nom, logo, couleurs).");
    }
  }
  brandings.slice(1).forEach((b) => {
    error(b, 'BRANDING_DUPLICATE', `${label(b)} : une seule charte est admise par application.`);
  });
  for (const b of brandings as AppBranding[]) {
    const { primary, onPrimary, background, text } = b.colors;
    for (const [fg, bg, name] of [
      [text, background, 'texte sur fond'],
      [onPrimary, primary, 'texte sur couleur principale'],
    ] as const) {
      const ratio = contrastRatio(fg, bg);
      if (ratio < MIN_CONTRAST_RATIO) {
        warn(
          b,
          'BRANDING_CONTRAST',
          `${label(b)} : contraste insuffisant (${name} : ${ratio.toFixed(2)}, minimum ${MIN_CONTRAST_RATIO}).`,
          `colors.${name}`,
        );
      }
    }
  }

  // ------------------------------------------------------------------ lien avec le TO-BE
  for (const el of all) {
    if (el.kind === 'app_branding') continue;
    if (el.fromIds.length === 0 && el.provenance.rationale === undefined) {
      warn(
        el,
        'FROM_IDS_MISSING',
        `${label(el)} ne découle d'aucun élément du TO-BE et n'a pas de justification.`,
        'fromIds',
      );
    }
  }
  const toBe = options.toBe;
  if (toBe !== undefined) {
    for (const el of all) {
      const sources: [string, readonly string[]][] = [['fromIds', el.fromIds]];
      if (el.kind === 'app_entity') {
        for (const f of el.fields) sources.push([`fields[${f.key}]`, f.fromIds ?? []]);
      }
      if (el.kind === 'app_workflow') {
        for (const s of el.states) sources.push([`states[${s.key}]`, s.fromIds ?? []]);
        for (const t of el.transitions) sources.push([`transitions[${t.key}]`, t.fromIds ?? []]);
      }
      for (const [path, ids] of sources) {
        const missing = ids.filter((id) => !(id in toBe.elements));
        if (missing.length > 0) {
          add(
            el,
            'FROM_ID_UNKNOWN',
            'warning',
            `${label(el)} (${path}) découle d'éléments qui ne sont plus dans le TO-BE.`,
            path,
            missing,
          );
        }
      }
    }
  }

  return issues.sort((a, b) => {
    const ea = model.elements[a.elementId] as AppElement;
    const eb = model.elements[b.elementId] as AppElement;
    return (
      compareAppElements(ea, eb) ||
      compareNatural(a.code, b.code) ||
      compareNatural(a.path ?? '', b.path ?? '') ||
      compareNatural(a.message, b.message)
    );
  });
}

/** Constats bloquants (`error`) : le modèle ne peut pas être soumis ni servir à générer du code. */
export const appCoherenceErrors = (issues: readonly AppCoherenceIssue[]): AppCoherenceIssue[] =>
  issues.filter((i) => i.severity === 'error');
