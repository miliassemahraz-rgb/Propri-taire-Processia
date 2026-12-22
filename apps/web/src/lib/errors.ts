import { t, type MessageKey } from '@processia/i18n';
import type { ClientErrorCode } from './api';
import { ApiRequestError } from './api';

/** Un message en français pour chaque code d'erreur de l'API (liste fermée : le typage la vérifie). */
export const ERROR_MESSAGE_KEYS: Record<ClientErrorCode, MessageKey> = {
  UNAUTHENTICATED: 'errors.UNAUTHENTICATED',
  MFA_REQUIRED: 'errors.MFA_REQUIRED',
  CSRF_INVALID: 'errors.CSRF_INVALID',
  INVALID_CREDENTIALS: 'errors.INVALID_CREDENTIALS',
  ACCOUNT_LOCKED: 'errors.ACCOUNT_LOCKED',
  RATE_LIMITED: 'errors.RATE_LIMITED',
  INVALID_CODE: 'errors.INVALID_CODE',
  MFA_ALREADY_ENROLLED: 'errors.MFA_ALREADY_ENROLLED',
  MFA_NOT_ENROLLED: 'errors.MFA_NOT_ENROLLED',
  INVITATION_INVALID: 'errors.INVITATION_INVALID',
  WEAK_PASSWORD: 'errors.WEAK_PASSWORD',
  ACCOUNT_EXISTS: 'errors.ACCOUNT_EXISTS',
  FORBIDDEN: 'errors.FORBIDDEN',
  VALIDATION_ERROR: 'errors.VALIDATION_ERROR',
  NOT_FOUND: 'errors.NOT_FOUND',
  CONFLICT: 'errors.CONFLICT',
  POLICY_NOT_ACCEPTED: 'errors.POLICY_NOT_ACCEPTED',
  STALE: 'errors.STALE',
  CHANGESET_INVALID: 'errors.CHANGESET_INVALID',
  PHASE_REGRESSION: 'errors.PHASE_REGRESSION',
  PHASE_LOCKED: 'errors.PHASE_LOCKED',
  FILE_TOO_LARGE: 'errors.FILE_TOO_LARGE',
  UNSUPPORTED_FILE_TYPE: 'errors.UNSUPPORTED_FILE_TYPE',
  NETWORK: 'errors.NETWORK',
  UNKNOWN: 'errors.UNKNOWN',
};

/** Raisons de conflit de la validation du TO-BE (WP-23) : un message précis pour chacune. */
const TOBE_REASON_KEYS = {
  CASCADE_CHANGED: 'errors.CASCADE_CHANGED',
  DEPENDENCY_REJECTED: 'errors.DEPENDENCY_REJECTED',
  ALTERNATIVE_EXCLUSIVE: 'errors.ALTERNATIVE_EXCLUSIVE',
  CLOSURE_BLOCKED: 'errors.CLOSURE_BLOCKED',
  TOBE_CLOSED: 'errors.TOBE_CLOSED',
  NOT_REJECTED_DIRECTLY: 'errors.NOT_REJECTED_DIRECTLY',
  ALTERNATIVE_EXISTS: 'errors.ALTERNATIVE_EXISTS',
  COMPOSITION_FAILED: 'errors.COMPOSITION_FAILED',
  ALTERNATIVE_IN_PROGRESS: 'errors.ALTERNATIVE_IN_PROGRESS',
  NOT_SUBMITTED: 'errors.NOT_SUBMITTED',
  SUBMISSION_CLOSED: 'errors.SUBMISSION_CLOSED',
  APP_PROPOSAL_IN_PROGRESS: 'errors.APP_PROPOSAL_IN_PROGRESS',
  APP_ALREADY_PROPOSED: 'errors.APP_ALREADY_PROPOSED',
} as const satisfies Record<string, MessageKey>;

/** Causes de `409 CONFLICT` propres à la génération du code (WP-33). */
const GENERATION_REASON_KEYS = {
  GENERATION_IN_PROGRESS: 'generation.errors.GENERATION_IN_PROGRESS',
  NO_APP_MODEL: 'generation.errors.NO_APP_MODEL',
  MODEL_INCOHERENT: 'generation.errors.MODEL_INCOHERENT',
  NOTHING_TO_GENERATE: 'generation.errors.NOTHING_TO_GENERATE',
  GENERATION_NOT_AWAITING_PLAN: 'generation.errors.GENERATION_NOT_AWAITING_PLAN',
  GENERATION_NOT_RESUMABLE: 'generation.errors.GENERATION_NOT_RESUMABLE',
  GENERATION_NOT_CANCELLABLE: 'generation.errors.GENERATION_NOT_CANCELLABLE',
  GENERATION_HAS_NO_PLAN: 'generation.errors.GENERATION_HAS_NO_PLAN',
  GENERATION_NOT_REVIEWABLE: 'generation.errors.GENERATION_NOT_REVIEWABLE',
  FINDINGS_NOT_ACKNOWLEDGED: 'generation.errors.FINDINGS_NOT_ACKNOWLEDGED',
  GENERATION_NOT_CORRECTABLE: 'generation.errors.GENERATION_NOT_CORRECTABLE',
  CODE_NOT_APPROVED: 'generation.errors.CODE_NOT_APPROVED',
  RECETTE_NOT_ALLOWED: 'generation.errors.RECETTE_NOT_ALLOWED',
  RECETTE_NOT_OPEN: 'generation.errors.RECETTE_NOT_OPEN',
  RECETTE_SCENARIOS_PENDING: 'generation.errors.RECETTE_SCENARIOS_PENDING',
  NO_OPEN_CORRECTION: 'generation.errors.NO_OPEN_CORRECTION',
  NO_GENERATION: 'generation.errors.NO_GENERATION',
} as const satisfies Record<string, MessageKey>;

/** Causes de conflit des versions de l'application et des paquets (WP-38, WP-39). */
const VERSIONS_REASON_KEYS = {
  NO_BASELINE: 'versions.errors.NO_BASELINE',
  NO_TARGET: 'versions.errors.NO_TARGET',
  PLAN_EXISTS: 'versions.errors.PLAN_EXISTS',
  REVISION_CONFLICT: 'versions.errors.REVISION_CONFLICT',
  PLAN_INVALID: 'versions.errors.PLAN_INVALID',
  PLAN_STALE: 'versions.errors.PLAN_STALE',
  VERSION_PLAN_REQUIRED: 'versions.errors.VERSION_PLAN_REQUIRED',
  PACKAGE_NOT_ALLOWED: 'versions.errors.PACKAGE_NOT_ALLOWED',
  PACKAGE_BUILDING: 'versions.errors.PACKAGE_BUILDING',
  PACKAGE_UP_TO_DATE: 'versions.errors.PACKAGE_UP_TO_DATE',
  SIGNING_KEY_MISSING: 'versions.errors.SIGNING_KEY_MISSING',
  DOCUMENTATION_NOT_AVAILABLE: 'versions.errors.DOCUMENTATION_NOT_AVAILABLE',
  PACKAGE_NOT_READY: 'versions.errors.PACKAGE_NOT_READY',
} as const satisfies Record<string, MessageKey>;

/** Message affichable pour une erreur quelconque (jamais le texte brut du serveur). */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    // Une analyse est déjà en cours : le conflit a une cause précise (WP-12).
    const reason = (error.details as { reason?: unknown } | undefined)?.reason;
    if (error.code === 'CONFLICT' && reason === 'RUNS_IN_PROGRESS') {
      return t('errors.RUNS_IN_PROGRESS');
    }
    if (error.code === 'VALIDATION_ERROR' && reason === 'CONFIRMATION_MISMATCH') {
      return t('errors.CONFIRMATION_MISMATCH');
    }
    if (error.code === 'CONFLICT' && reason === 'ANALYSIS_IN_PROGRESS') {
      return t('errors.ANALYSIS_IN_PROGRESS');
    }
    if (error.code === 'CONFLICT' && reason === 'ALREADY_DECIDED') {
      return t('errors.ALREADY_DECIDED');
    }
    if (error.code === 'CONFLICT' && reason === 'QUESTION_NOT_OPEN') {
      return t('errors.QUESTION_NOT_OPEN');
    }
    if (error.code === 'CONFLICT' && reason === 'GUIDED_IN_PROGRESS') {
      return t('errors.GUIDED_IN_PROGRESS');
    }
    if (error.code === 'CONFLICT' && reason === 'FLOW_IN_PROGRESS') {
      return t('errors.FLOW_IN_PROGRESS');
    }
    if (error.code === 'CONFLICT' && reason === 'NOTHING_TO_BUILD') {
      return t('errors.NOTHING_TO_BUILD');
    }
    if (error.code === 'CONFLICT' && reason === 'DIAGNOSTIC_IN_PROGRESS') {
      return t('errors.DIAGNOSTIC_IN_PROGRESS');
    }
    if (error.code === 'CONFLICT' && reason === 'NOTHING_TO_DIAGNOSE') {
      return t('errors.NOTHING_TO_DIAGNOSE');
    }
    if (error.code === 'CONFLICT' && reason === 'OPTIMISATIONS_IN_PROGRESS') {
      return t('errors.OPTIMISATIONS_IN_PROGRESS');
    }
    if (error.code === 'CONFLICT' && reason === 'NOTHING_TO_OPTIMISE') {
      return t('errors.NOTHING_TO_OPTIMISE');
    }
    if (error.code === 'CONFLICT' && reason === 'DEPENDENCY_CYCLE') {
      return t('errors.DEPENDENCY_CYCLE');
    }
    if (error.code === 'CONFLICT' && reason === 'NOTHING_TO_DECIDE') {
      return t('errors.NOTHING_TO_DECIDE');
    }
    if (
      error.code === 'CONFLICT' &&
      typeof reason === 'string' &&
      reason in GENERATION_REASON_KEYS
    ) {
      return t(GENERATION_REASON_KEYS[reason as keyof typeof GENERATION_REASON_KEYS]);
    }
    if (error.code === 'CONFLICT' && typeof reason === 'string' && reason in VERSIONS_REASON_KEYS) {
      return t(VERSIONS_REASON_KEYS[reason as keyof typeof VERSIONS_REASON_KEYS]);
    }
    if (error.code === 'CONFLICT' && typeof reason === 'string' && reason in TOBE_REASON_KEYS) {
      return t(TOBE_REASON_KEYS[reason as keyof typeof TOBE_REASON_KEYS]);
    }
    return t(ERROR_MESSAGE_KEYS[error.code]);
  }
  return t('errors.UNKNOWN');
}
