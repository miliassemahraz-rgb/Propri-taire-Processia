/** @processia/checks : contrôles automatiques des applications générées (WP-34, ADR 0050). */
export const PACKAGE_NAME = '@processia/checks' as const;

export * from './types.js';
export * from './categories.js';
export * from './control-files.js';
export * from './secrets.js';
export * from './dependencies.js';
export * from './access-control.js';
export * from './conformity.js';
export * from './reference.js';
export * from './run.js';
