import { HttpException } from '@nestjs/common';

/**
 * Erreur métier : un statut HTTP et un code stable (`INVALID_CREDENTIALS`…). Le web traduit le code
 * par la clé `errors.<code>` ; l'API ne renvoie jamais de texte d'interface.
 */
export class AppError extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    details?: Record<string, unknown>,
  ) {
    super({ code, ...(details === undefined ? {} : { details }) }, status);
  }
}

export const badRequest = (code: string, details?: Record<string, unknown>) =>
  new AppError(400, code, details);
export const unauthorized = (code = 'UNAUTHENTICATED') => new AppError(401, code);
export const forbidden = (code = 'FORBIDDEN') => new AppError(403, code);
/** 404 aussi pour « existe mais invisible » : on ne révèle jamais l'existence d'un dossier. */
export const notFound = (code = 'NOT_FOUND') => new AppError(404, code);
export const conflict = (code: string) => new AppError(409, code);
export const tooMany = () => new AppError(429, 'TOO_MANY_REQUESTS');
