import { z } from 'zod';
import {
  AppBrandingSchema,
  AppDocumentTypeSchema,
  AppEntitySchema,
  AppExceptionSchema,
  AppIndicatorSchema,
  AppNotificationSchema,
  AppPermissionSchema,
  AppRetentionSchema,
  AppRoleSchema,
  AppRuleSchema,
  AppScreenSchema,
  AppWorkflowSchema,
} from './elements.js';

export const AppElementSchema = z.union([
  AppEntitySchema,
  AppRoleSchema,
  AppScreenSchema,
  AppWorkflowSchema,
  AppRuleSchema,
  AppPermissionSchema,
  AppNotificationSchema,
  AppDocumentTypeSchema,
  AppIndicatorSchema,
  AppExceptionSchema,
  AppRetentionSchema,
  AppBrandingSchema,
]);
export type AppElement = z.infer<typeof AppElementSchema>;

/** Schéma de chaque type : les messages d'erreur d'un élément mal formé restent lisibles. */
export const APP_ELEMENT_SCHEMAS = {
  app_entity: AppEntitySchema,
  app_role: AppRoleSchema,
  app_screen: AppScreenSchema,
  app_workflow: AppWorkflowSchema,
  app_rule: AppRuleSchema,
  app_permission: AppPermissionSchema,
  app_notification: AppNotificationSchema,
  app_document_type: AppDocumentTypeSchema,
  app_indicator: AppIndicatorSchema,
  app_exception: AppExceptionSchema,
  app_retention: AppRetentionSchema,
  app_branding: AppBrandingSchema,
} as const;
