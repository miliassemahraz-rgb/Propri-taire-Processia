import { beforeEach, describe, expect, it } from 'vitest';
import {
  appTestId,
  buildAppNotification,
  buildAppPermission,
  businessTestId,
  resetAppTestIds,
} from '../testing/factories.js';
import { BUSINESS_ID, smallModel } from '../testing/small-model.js';
import {
  appElementsAffectedBy,
  appReferrersOf,
  collectAppRefs,
  danglingAppReferences,
} from './refs.js';

beforeEach(() => resetAppTestIds());

describe('références du modèle de l’application', () => {
  it('collecte les références directes et celles des sous-éléments', () => {
    const { model, ids } = smallModel();
    const workflow = model.elements[ids.workflow as string];
    if (workflow === undefined) throw new Error('circuit attendu');
    expect(collectAppRefs(workflow).map((r) => [r.path, r.targetId])).toEqual([
      ['entityId', ids.entity],
      ['states[].task.assigneeRoleIds', ids.role],
      ['transitions[].roleIds', ids.role],
    ]);
    const permission = buildAppPermission({
      id: appTestId(),
      roleId: ids.role as string,
      entityId: ids.entity as string,
      delegations: [
        { toRoleId: ids.client as string, actions: ['read'], maxDays: 3, requiresApproval: false },
      ],
    });
    expect(collectAppRefs(permission).map((r) => r.path)).toEqual([
      'roleId',
      'entityId',
      'delegations[].toRoleId',
    ]);
    const notification = buildAppNotification({
      id: appTestId(),
      recipients: [{ kind: 'role', roleId: ids.role as string }, { kind: 'assignee' }],
      event: { kind: 'transition', workflowId: ids.workflow as string, transitionKey: 'clore' },
    });
    expect(collectAppRefs(notification).map((r) => r.path)).toEqual([
      'event.workflowId',
      'recipients[].roleId',
    ]);
  });

  it('trouve les références pendantes et les éléments qui en référencent un autre', () => {
    const { model, ids } = smallModel();
    expect(danglingAppReferences(model)).toEqual([]);
    const { [ids.entity as string]: _gone, ...rest } = model.elements;
    const dangling = danglingAppReferences({ ...model, elements: rest });
    expect(dangling.map((d) => d.targetId)).toEqual(Array(dangling.length).fill(ids.entity));
    expect(dangling.length).toBeGreaterThanOrEqual(3);
    expect(
      appReferrersOf(model, ids.entity as string)
        .map((e) => e.id)
        .sort(),
    ).toEqual([ids.workflow, ids.list, ids.permission, ids.clientPermission].sort());
  });

  it('retrouve les éléments qui découlent d’éléments du TO-BE, dans l’ordre stable', () => {
    const { model, ids } = smallModel();
    const affected = appElementsAffectedBy(model, [BUSINESS_ID]);
    expect(affected.map((e) => e.kind)).toEqual([
      'app_role',
      'app_role',
      'app_entity',
      'app_workflow',
      'app_permission',
      'app_permission',
      'app_screen',
    ]);
    expect(appElementsAffectedBy(model, new Set([businessTestId(99)]))).toEqual([]);
    // Les fromIds des champs, états et transitions comptent aussi.
    const entity = model.elements[ids.entity as string];
    if (entity?.kind !== 'app_entity') throw new Error('objet attendu');
    const deep = {
      ...model,
      elements: {
        ...model.elements,
        [entity.id]: {
          ...entity,
          fromIds: [],
          fields: [{ ...entity.fields[0], fromIds: [businessTestId(5)] } as never],
        },
      },
    };
    expect(appElementsAffectedBy(deep, [businessTestId(5)]).map((e) => e.id)).toEqual([entity.id]);
  });
});
