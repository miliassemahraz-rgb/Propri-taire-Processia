/** Types d'éléments du modèle de l'application (spécification increment-2, section 2). */
export const APP_ELEMENT_KINDS = [
  'app_entity',
  'app_role',
  'app_screen',
  'app_workflow',
  'app_rule',
  'app_permission',
  'app_notification',
  'app_document_type',
  'app_indicator',
  'app_exception',
  'app_retention',
  'app_branding',
] as const;
export type AppElementKind = (typeof APP_ELEMENT_KINDS)[number];

/**
 * Ordre de dépendance des types : un élément ne référence que des éléments des types qui le
 * précèdent (ou de son propre type). Il fixe l'ordre d'affichage des différences et celui de
 * l'écriture du code.
 */
export const APP_KIND_ORDER: readonly AppElementKind[] = [
  'app_branding',
  'app_role',
  'app_entity',
  'app_document_type',
  'app_retention',
  'app_workflow',
  'app_rule',
  'app_permission',
  'app_screen',
  'app_notification',
  'app_indicator',
  'app_exception',
];

export const appKindRank = (kind: AppElementKind): number => APP_KIND_ORDER.indexOf(kind);
