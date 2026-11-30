import { beforeEach, describe, expect, it } from 'vitest';
import type { AppModel } from '../schema/app-model.js';
import type { AppElement } from '../schema/element.js';
import {
  appTestId,
  buildAppBranding,
  buildAppDocumentType,
  buildAppEntity,
  buildAppException,
  buildAppIndicator,
  buildAppModel,
  buildAppNotification,
  buildAppPermission,
  buildAppRetention,
  buildAppRole,
  buildAppRule,
  buildAppScreen,
  buildAppWorkflow,
  businessTestId,
  resetAppTestIds,
} from '../testing/factories.js';
import { BUSINESS_ID, smallModel } from '../testing/small-model.js';
import { checkAppCoherence, contrastRatio, type AppCoherenceCode } from './coherence.js';

beforeEach(() => resetAppTestIds());

/** Remplace un élément (ou en ajoute) et rend le nouveau modèle. */
function patched(model: AppModel, ...changes: AppElement[]): AppModel {
  const elements = { ...model.elements };
  for (const c of changes) elements[c.id] = c;
  return { ...model, elements };
}
function without(model: AppModel, ...ids: string[]): AppModel {
  const elements = { ...model.elements };
  for (const id of ids) delete elements[id];
  return { ...model, elements };
}
const codes = (
  model: AppModel,
  toBe?: Parameters<typeof checkAppCoherence>[1],
): AppCoherenceCode[] => checkAppCoherence(model, toBe).map((i) => i.code);
function get<K extends AppElement['kind']>(
  model: AppModel,
  id: string | undefined,
  kind: K,
): Extract<AppElement, { kind: K }> {
  const el = model.elements[id as string];
  if (el?.kind !== kind) throw new Error(`${kind} attendu`);
  return el as Extract<AppElement, { kind: K }>;
}

describe('checkAppCoherence : modèle cohérent', () => {
  it('ne signale rien sur un petit modèle complet', () => {
    expect(checkAppCoherence(smallModel().model)).toEqual([]);
  });

  it('est déterministe et indépendant de l’ordre d’insertion', () => {
    const { model } = smallModel();
    const broken = patched(model, {
      ...get(model, Object.keys(model.elements)[0], 'app_role'),
      authentication: 'password',
    });
    const reversed: AppModel = {
      ...broken,
      elements: Object.fromEntries(Object.entries(broken.elements).reverse()),
    };
    expect(checkAppCoherence(reversed)).toEqual(checkAppCoherence(broken));
    expect(checkAppCoherence(broken).length).toBeGreaterThan(0);
  });
});

describe('checkAppCoherence : références et clés', () => {
  it('signale une référence vers un élément absent, ou d’un mauvais type', () => {
    const { model, ids } = smallModel();
    const screen = get(model, ids.list, 'app_screen');
    expect(
      codes(patched(model, { ...screen, entityId: '01900000-0099-7000-8000-00000000ffff' })),
    ).toContain('DANGLING_REFERENCE');
    const wrong = checkAppCoherence(patched(model, { ...screen, entityId: ids.role })).filter(
      (i) => i.severity === 'error',
    );
    expect(wrong).toMatchObject([{ code: 'REFERENCE_WRONG_KIND', path: 'entityId' }]);
  });

  it('signale une clé dupliquée entre éléments et entre sous-éléments', () => {
    const { model, ids } = smallModel();
    const twin = buildAppRole({ id: appTestId(), key: 'chef', fromIds: [BUSINESS_ID] });
    expect(codes(patched(model, twin))).toContain('DUPLICATE_KEY');
    const entity = get(model, ids.entity, 'app_entity');
    const dup = patched(model, {
      ...entity,
      fields: [...entity.fields, { key: 'nom', label: 'Nom bis', type: 'text', required: false }],
    });
    expect(checkAppCoherence(dup)).toMatchObject([{ code: 'DUPLICATE_KEY', path: 'fields[nom]' }]);
  });

  it('signale un champ référencé inconnu (écran, droit, règle, contrainte)', () => {
    const { model, ids } = smallModel();
    const screen = get(model, ids.list, 'app_screen');
    const entity = get(model, ids.entity, 'app_entity');
    const permission = get(model, ids.permission, 'app_permission');
    const found = checkAppCoherence(
      patched(
        model,
        { ...screen, fields: [{ fieldKey: 'absent', mode: 'hidden' }] },
        { ...permission, fieldRestrictions: [{ fieldKey: 'absent', access: 'readonly' }] },
        {
          ...entity,
          constraints: [{ key: 'u', kind: 'unique', fieldKeys: ['absent'], description: 'Unique' }],
        },
      ),
    );
    expect(found.map((i) => i.code)).toEqual([
      'UNKNOWN_FIELD_REFERENCE',
      'UNKNOWN_FIELD_REFERENCE',
      'UNKNOWN_FIELD_REFERENCE',
    ]);
  });

  it('signale un champ de type incohérent', () => {
    const { model, ids } = smallModel();
    const entity = get(model, ids.entity, 'app_entity');
    const fields = [
      { key: 'statut', label: 'Statut', type: 'enum' as const, required: true },
      { key: 'client', label: 'Client', type: 'reference' as const, required: true },
      { key: 'piece', label: 'Pièce', type: 'document' as const, required: false },
    ];
    expect(codes(patched(model, { ...entity, fields }))).toEqual([
      'FIELD_TYPE_MISMATCH',
      'FIELD_TYPE_MISMATCH',
      'FIELD_TYPE_MISMATCH',
    ]);
  });
});

describe('checkAppCoherence : objets, rôles, écrans', () => {
  it('signale un objet sans champ, sans écran, sans droit de lecture', () => {
    const { model, ids } = smallModel();
    const lonely = buildAppEntity({
      id: appTestId(),
      key: 'vide',
      fields: [],
      fromIds: [BUSINESS_ID],
    });
    const found = codes(patched(model, lonely));
    expect(found).toEqual([
      'ENTITY_WITHOUT_FIELDS',
      'ENTITY_WITHOUT_PERMISSION',
      'ENTITY_WITHOUT_SCREEN',
    ]);
    // Retirer l'écran de l'objet de départ : l'objet et les deux rôles n'ont plus d'écran.
    expect(codes(without(model, ids.list as string))).toEqual([
      'ROLE_WITHOUT_SCREEN',
      'ROLE_WITHOUT_SCREEN',
      'ENTITY_WITHOUT_SCREEN',
    ]);
  });

  it('signale des données personnelles sans durée de conservation', () => {
    const { model, ids } = smallModel();
    const entity = get(model, ids.entity, 'app_entity');
    const personal = patched(model, {
      ...entity,
      fields: [{ key: 'nom', label: 'Nom', type: 'text', required: true, personalData: true }],
    });
    expect(codes(personal)).toEqual(['ENTITY_WITHOUT_RETENTION']);
    const retention = buildAppRetention({
      id: appTestId(),
      subject: { kind: 'entity', entityId: entity.id },
      fromIds: [BUSINESS_ID],
    });
    expect(codes(patched(personal, retention))).toEqual([]);
  });

  it('impose la connexion de PO-314 : double facteur en interne, mot de passe seul en externe', () => {
    const { model, ids } = smallModel();
    const internal = get(model, ids.role, 'app_role');
    const external = get(model, ids.client, 'app_role');
    expect(codes(patched(model, { ...internal, authentication: 'password' }))).toEqual([
      'ROLE_AUTH_MISMATCH',
    ]);
    expect(codes(patched(model, { ...external, authentication: 'password_totp' }))).toEqual([
      'ROLE_AUTH_MISMATCH',
    ]);
  });

  it('signale un rôle sans écran, sauf l’administrateur', () => {
    const { model } = smallModel();
    const role = buildAppRole({ id: appTestId(), key: 'observateur', fromIds: [BUSINESS_ID] });
    expect(codes(patched(model, role))).toEqual(['ROLE_WITHOUT_SCREEN']);
    expect(codes(patched(model, { ...role, administrator: true }))).toEqual([]);
  });

  it('signale un écran sans rôle ni cible', () => {
    const { model, ids } = smallModel();
    const screen = get(model, ids.list, 'app_screen');
    expect(codes(patched(model, { ...screen, roleIds: [] }))).toEqual([
      'ROLE_WITHOUT_SCREEN',
      'ROLE_WITHOUT_SCREEN',
      'SCREEN_WITHOUT_ROLE',
    ]);
    const { entityId: _entity, ...noEntity } = screen;
    expect(checkAppCoherence(patched(model, noEntity)).map((i) => i.code)).toEqual([
      'ENTITY_WITHOUT_SCREEN',
      'SCREEN_WITHOUT_TARGET',
    ]);
    const tasks = buildAppScreen({
      id: appTestId(),
      key: 't',
      type: 'tasks',
      roleIds: [ids.role as string],
      fromIds: [BUSINESS_ID],
    });
    const dash = buildAppScreen({
      id: appTestId(),
      key: 'd',
      type: 'dashboard',
      roleIds: [ids.role as string],
      fromIds: [BUSINESS_ID],
    });
    expect(checkAppCoherence(patched(model, tasks, dash)).map((i) => [i.code, i.path])).toEqual([
      ['SCREEN_WITHOUT_TARGET', 'workflowId'],
      ['SCREEN_WITHOUT_TARGET', 'indicatorIds'],
    ]);
  });
});

describe('checkAppCoherence : circuits', () => {
  const states = [
    { key: 'a', label: 'A', initial: true },
    { key: 'b', label: 'B' },
    { key: 'c', label: 'C', final: true },
  ];

  it('exige un état initial unique, un état final, des états joignables et sans impasse', () => {
    const { model, ids } = smallModel();
    const wf = get(model, ids.workflow, 'app_workflow');
    const role = ids.role as string;
    const t = (key: string, from: string, to: string) => ({
      key,
      label: key,
      from,
      to,
      roleIds: [role],
    });

    const noInitial = checkAppCoherence(
      patched(model, { ...wf, states: wf.states.map((s) => ({ ...s, initial: false })) }),
    );
    expect(noInitial.map((i) => i.code)).toContain('WORKFLOW_INITIAL_STATE');
    const two = checkAppCoherence(
      patched(model, { ...wf, states: wf.states.map((s) => ({ ...s, initial: true })) }),
    );
    expect(two.map((i) => i.code)).toContain('WORKFLOW_INITIAL_STATE');

    const noFinal = codes(
      patched(model, { ...wf, states: wf.states.map((s) => ({ ...s, final: false })) }),
    );
    expect(noFinal).toContain('WORKFLOW_WITHOUT_FINAL_STATE');

    // b est un état sans sortie non final ; c est inatteignable.
    const dead = checkAppCoherence(
      patched(model, { ...wf, states, transitions: [t('x', 'a', 'b')] }),
    );
    expect(dead.map((i) => [i.code, i.path])).toEqual([
      ['STATE_DEAD_END', 'states[b]'],
      ['STATE_UNREACHABLE', 'states[c]'],
    ]);
    // Un circuit complet ne produit rien.
    expect(
      checkAppCoherence(
        patched(model, { ...wf, states, transitions: [t('x', 'a', 'b'), t('y', 'b', 'c')] }),
      ),
    ).toEqual([]);
  });

  it('signale une transition sans rôle ou vers un état inconnu, une tâche sans responsable', () => {
    const { model, ids } = smallModel();
    const wf = get(model, ids.workflow, 'app_workflow');
    const found = checkAppCoherence(
      patched(model, {
        ...wf,
        states: [
          {
            key: 'ouvert',
            label: 'Ouvert',
            initial: true,
            task: { label: 'Faire', assigneeRoleIds: [] },
          },
          { key: 'clos', label: 'Clos', final: true },
        ],
        transitions: [
          { key: 'clore', label: 'Clore', from: 'ouvert', to: 'clos', roleIds: [] },
          {
            key: 'perdu',
            label: 'Perdu',
            from: 'ouvert',
            to: 'inconnu',
            roleIds: [ids.role as string],
          },
        ],
      }),
    );
    expect(found.map((i) => i.code)).toEqual([
      'TASK_WITHOUT_ASSIGNEE',
      'TRANSITION_WITHOUT_ROLE',
      'UNKNOWN_STATE_REFERENCE',
    ]);
  });

  it('signale une règle de transition qui n’est pas rattachée à la transition', () => {
    const { model, ids } = smallModel();
    const wf = get(model, ids.workflow, 'app_workflow');
    const rule = buildAppRule({
      id: appTestId(),
      key: 'r',
      attachedTo: { kind: 'entity', entityId: ids.entity as string },
      fromIds: [BUSINESS_ID],
    });
    const found = checkAppCoherence(
      patched(model, rule, {
        ...wf,
        transitions: wf.transitions.map((t) => ({ ...t, ruleId: rule.id })),
      }),
    );
    expect(found.map((i) => i.code)).toEqual(['RULE_TRANSITION_MISMATCH']);
  });
});

describe('checkAppCoherence : règles', () => {
  function ruleOn(
    model: AppModel,
    entityId: string,
    over: NonNullable<Parameters<typeof buildAppRule>[0]>,
  ) {
    return buildAppRule({
      id: appTestId(),
      key: 'r',
      attachedTo: { kind: 'entity', entityId },
      fromIds: [BUSINESS_ID],
      ...over,
    });
  }

  it('accepte une table complète', () => {
    const { model, ids } = smallModel();
    expect(checkAppCoherence(patched(model, ruleOn(model, ids.entity as string, {})))).toEqual([]);
  });

  it('signale une table incomplète : sans entrée, sans sortie, sans ligne, ligne bancale', () => {
    const { model, ids } = smallModel();
    const entity = ids.entity as string;
    const empty = checkAppCoherence(
      patched(model, ruleOn(model, entity, { inputs: [], outputs: [], rows: [] })),
    );
    expect(empty.map((i) => [i.code, i.path])).toEqual([
      ['RULE_INCOMPLETE', 'inputs'],
      ['RULE_INCOMPLETE', 'outputs'],
      ['RULE_INCOMPLETE', 'rows'],
    ]);
    const bad = checkAppCoherence(
      patched(
        model,
        ruleOn(model, entity, { rows: [{ when: { inconnu: 1 }, then: { autre: true } }] }),
      ),
    );
    expect(bad.map((i) => i.message).join('\n')).toMatch(/entrée inconnue « inconnu »/);
    expect(bad.map((i) => i.message).join('\n')).toMatch(/sortie inconnue « autre »/);
    expect(bad.map((i) => i.message).join('\n')).toMatch(
      /ne renseigne pas la sortie « validation »/,
    );
  });

  it('signale des lignes ambiguës en politique « unique »', () => {
    const { model, ids } = smallModel();
    const row = { when: { montant: 10 }, then: { validation: true } };
    const found = checkAppCoherence(
      patched(
        model,
        ruleOn(model, ids.entity as string, { hitPolicy: 'unique', rows: [row, row] }),
      ),
    );
    expect(found.map((i) => i.code)).toEqual(['RULE_AMBIGUOUS']);
  });

  it('signale une cible inexistante : transition, champ', () => {
    const { model, ids } = smallModel();
    const found = checkAppCoherence(
      patched(
        model,
        ruleOn(model, ids.entity as string, {
          attachedTo: {
            kind: 'transition',
            workflowId: ids.workflow as string,
            transitionKey: 'absente',
          },
        }),
        ruleOn(model, ids.entity as string, {
          key: 's',
          attachedTo: { kind: 'field', entityId: ids.entity as string, fieldKey: 'absent' },
          inputs: [{ key: 'montant', label: 'Montant', type: 'number', fieldKey: 'inconnu' }],
        }),
      ),
    );
    expect(found.map((i) => i.code).sort()).toEqual([
      'UNKNOWN_FIELD_REFERENCE',
      'UNKNOWN_FIELD_REFERENCE',
      'UNKNOWN_TRANSITION_REFERENCE',
    ]);
  });
});

describe('checkAppCoherence : droits', () => {
  it('signale un droit en double, sans action, et une délégation invalide', () => {
    const { model, ids } = smallModel();
    const permission = get(model, ids.permission, 'app_permission');
    const twin = buildAppPermission({
      id: appTestId(),
      roleId: permission.roleId,
      entityId: permission.entityId,
      actions: [],
      fromIds: [BUSINESS_ID],
    });
    expect(codes(patched(model, twin))).toEqual([
      'PERMISSION_DUPLICATE',
      'PERMISSION_WITHOUT_ACTIONS',
    ]);

    const delegating = {
      ...permission,
      delegations: [
        {
          toRoleId: permission.roleId,
          actions: ['read' as const],
          maxDays: 5,
          requiresApproval: false,
        },
        {
          toRoleId: ids.client as string,
          actions: ['delete' as const],
          maxDays: 5,
          requiresApproval: true,
        },
      ],
    };
    expect(codes(patched(model, delegating))).toEqual(['DELEGATION_INVALID', 'DELEGATION_INVALID']);
    const fine = {
      ...permission,
      delegations: [
        {
          toRoleId: ids.client as string,
          actions: ['read' as const],
          maxDays: 5,
          requiresApproval: true,
        },
      ],
    };
    expect(codes(patched(model, fine))).toEqual([]);
  });
});

describe('checkAppCoherence : notifications, indicateurs, exceptions', () => {
  it('signale une notification sans destinataire ni canal, ou vers un état ou une transition inconnus', () => {
    const { model, ids } = smallModel();
    const workflowId = ids.workflow as string;
    const n = (key: string, over: NonNullable<Parameters<typeof buildAppNotification>[0]>) =>
      buildAppNotification({ id: appTestId(), key, fromIds: [BUSINESS_ID], ...over });
    const found = checkAppCoherence(
      patched(
        model,
        n('a', { event: { kind: 'transition', workflowId, transitionKey: 'absente' } }),
        n('b', {
          event: { kind: 'state_entered', workflowId, stateKey: 'absent' },
          recipients: [],
          channels: [],
        }),
        n('c', {
          event: { kind: 'overdue', workflowId, stateKey: 'ouvert' },
          recipients: [{ kind: 'field', entityId: ids.entity as string, fieldKey: 'absent' }],
        }),
      ),
    );
    expect(found.map((i) => i.code).sort()).toEqual([
      'NOTIFICATION_WITHOUT_CHANNEL',
      'NOTIFICATION_WITHOUT_RECIPIENT',
      'UNKNOWN_FIELD_REFERENCE',
      'UNKNOWN_STATE_REFERENCE',
      'UNKNOWN_TRANSITION_REFERENCE',
    ]);
    const doc = buildAppDocumentType({
      id: appTestId(),
      key: 'p',
      fromIds: [BUSINESS_ID],
      uploadRoleIds: [ids.role as string],
    });
    const ok = buildAppNotification({
      id: appTestId(),
      key: 'd',
      event: { kind: 'document_received', documentTypeId: doc.id },
      fromIds: [BUSINESS_ID],
    });
    expect(codes(patched(model, doc, ok))).toEqual([]);
  });

  it('signale un indicateur dont la mesure est incomplète, un état inconnu, des seuils inversés', () => {
    const { model, ids } = smallModel();
    const workflowId = ids.workflow as string;
    const kpi = (key: string, over: NonNullable<Parameters<typeof buildAppIndicator>[0]>) =>
      buildAppIndicator({ id: appTestId(), key, workflowId, fromIds: [BUSINESS_ID], ...over });
    const found = checkAppCoherence(
      patched(
        model,
        kpi('a', { measure: 'avg_duration', fromStateKey: 'ouvert' }),
        kpi('b', { measure: 'count_in_state', stateKey: 'absent' }),
        kpi('c', {
          measure: 'overdue_count',
          stateKey: 'ouvert',
          thresholds: { warning: 9, critical: 3 },
        }),
      ),
    );
    expect(found.map((i) => i.code).sort()).toEqual([
      'INDICATOR_INVALID',
      'INDICATOR_THRESHOLD_ORDER',
      'UNKNOWN_STATE_REFERENCE',
    ]);
  });

  it('signale une exception sans circuit, ou qui vise un état inconnu', () => {
    const { model, ids } = smallModel();
    const ex = buildAppException({
      id: appTestId(),
      key: 'e',
      workflowId: ids.workflow as string,
      trigger: { kind: 'state_overdue', stateKey: 'absent', afterDays: 3 },
      resumeStateKey: 'perdu',
      circuit: [],
      fromIds: [BUSINESS_ID],
    });
    expect(codes(patched(model, ex)).sort()).toEqual([
      'EXCEPTION_WITHOUT_CIRCUIT',
      'UNKNOWN_STATE_REFERENCE',
      'UNKNOWN_STATE_REFERENCE',
    ]);
  });
});

describe('checkAppCoherence : charte', () => {
  it('exige une charte unique, aux contrastes lisibles', () => {
    const { model, ids } = smallModel();
    expect(codes(without(model, ids.branding as string))).toEqual(['BRANDING_MISSING']);
    const twin = buildAppBranding({ id: appTestId(), appName: 'Autre' });
    expect(codes(patched(model, twin))).toEqual(['BRANDING_DUPLICATE']);
    const branding = get(model, ids.branding, 'app_branding');
    const pale = patched(model, {
      ...branding,
      colors: { ...branding.colors, text: '#aaaaaa', primary: '#999999', onPrimary: '#ffffff' },
    });
    expect(codes(pale)).toEqual(['BRANDING_CONTRAST', 'BRANDING_CONTRAST']);
  });

  it('calcule le rapport de contraste WCAG', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
    expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThan(4.5);
  });
});

describe('checkAppCoherence : lien avec le TO-BE', () => {
  it('signale un élément sans origine dans le TO-BE et sans justification', () => {
    const { model, ids } = smallModel();
    const role = get(model, ids.role, 'app_role');
    const { rationale: _r, ...provenance } = role.provenance;
    expect(codes(patched(model, { ...role, fromIds: [], provenance }))).toEqual([
      'FROM_IDS_MISSING',
    ]);
    expect(codes(patched(model, { ...role, fromIds: [] }))).toEqual([]);
  });

  it('signale les fromIds qui ne sont plus dans le TO-BE', () => {
    const { model, ids } = smallModel();
    const toBe = {
      schemaVersion: 1 as const,
      missionId: model.missionId,
      version: 3,
      elements: {},
      rejectedHypotheses: [],
      layout: {},
    };
    const found = checkAppCoherence(model, { toBe });
    expect(found.filter((i) => i.code === 'FROM_ID_UNKNOWN')).toHaveLength(
      Object.keys(model.elements).length - 1,
    );
    const withGone = checkAppCoherence(
      patched(model, { ...get(model, ids.role, 'app_role'), fromIds: [businessTestId(7)] }),
      { toBe },
    );
    expect(withGone.find((i) => i.elementId === ids.role)?.relatedIds).toEqual([businessTestId(7)]);
    // Le modèle fourni sans TO-BE ne vérifie pas cette existence.
    expect(checkAppCoherence(model).some((i) => i.code === 'FROM_ID_UNKNOWN')).toBe(false);
    void buildAppModel;
  });
});
