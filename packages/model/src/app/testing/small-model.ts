import type { AppModel } from '../schema/app-model.js';
import type { AppElement } from '../schema/element.js';
import {
  appTestId,
  buildAppBranding,
  buildAppEntity,
  buildAppModel,
  buildAppPermission,
  buildAppRole,
  buildAppScreen,
  buildAppWorkflow,
  businessTestId,
} from './factories.js';

export const BUSINESS_ID = businessTestId(1);

/** Petit modèle d'application cohérent : un objet, deux rôles, un circuit, des écrans et des droits. */
export function smallModel(): { model: AppModel; ids: Record<string, string> } {
  const role = buildAppRole({
    id: appTestId(),
    key: 'chef',
    label: 'Chef de mission',
    fromIds: [BUSINESS_ID],
  });
  const client = buildAppRole({
    id: appTestId(),
    key: 'client',
    label: 'Client',
    external: true,
    authentication: 'password',
    fromIds: [BUSINESS_ID],
  });
  const entity = buildAppEntity({
    id: appTestId(),
    key: 'dossier',
    label: 'Dossier',
    fromIds: [BUSINESS_ID],
    fields: [
      { key: 'nom', label: 'Nom', type: 'text', required: true },
      { key: 'montant', label: 'Montant', type: 'amount', required: false },
    ],
  });
  const workflow = buildAppWorkflow({
    id: appTestId(),
    key: 'cycle',
    label: 'Cycle du dossier',
    entityId: entity.id,
    fromIds: [BUSINESS_ID],
    states: [
      {
        key: 'ouvert',
        label: 'Ouvert',
        initial: true,
        task: { label: 'Instruire', assigneeRoleIds: [role.id], dueDays: 5 },
      },
      { key: 'clos', label: 'Clos', final: true },
    ],
    transitions: [{ key: 'clore', label: 'Clore', from: 'ouvert', to: 'clos', roleIds: [role.id] }],
  });
  const list = buildAppScreen({
    id: appTestId(),
    key: 'dossiers',
    label: 'Dossiers',
    type: 'list',
    entityId: entity.id,
    roleIds: [role.id, client.id],
    fromIds: [BUSINESS_ID],
  });
  const permission = buildAppPermission({
    id: appTestId(),
    roleId: role.id,
    entityId: entity.id,
    actions: ['create', 'read', 'update'],
    fromIds: [BUSINESS_ID],
  });
  const clientPermission = buildAppPermission({
    id: appTestId(),
    roleId: client.id,
    entityId: entity.id,
    actions: ['read'],
    scope: 'owned',
    fromIds: [BUSINESS_ID],
  });
  const branding = buildAppBranding({ id: appTestId(), appName: 'Application test' });
  const elements: AppElement[] = [
    role,
    client,
    entity,
    workflow,
    list,
    permission,
    clientPermission,
    branding,
  ];
  return {
    model: buildAppModel(elements),
    ids: {
      role: role.id,
      client: client.id,
      entity: entity.id,
      workflow: workflow.id,
      list: list.id,
      permission: permission.id,
      clientPermission: clientPermission.id,
      branding: branding.id,
    },
  };
}
