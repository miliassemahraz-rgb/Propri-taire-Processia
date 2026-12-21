/** Erreur attendue de l'outil : un code stable et, au plus, un détail sans secret. */
export class CliError extends Error {
  constructor(
    readonly code: string,
    readonly detail?: string,
    readonly exitCode = 1,
  ) {
    super(detail === undefined ? code : `${code} : ${detail}`);
    this.name = 'CliError';
  }
}
