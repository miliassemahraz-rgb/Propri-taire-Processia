/** @processia/apppack : paquet signé de l'application générée et commande processia-app (WP-38, ADR 0054). */
export const PACKAGE_NAME = '@processia/apppack' as const;

export * from './tar.js';
export * from './sign.js';
export * from './manifest.js';
export * from './build.js';
export * from './verify.js';
export * from './compose.js';
export * from './tool.js';
export * from './assemble.js';
export * from './cli/exec.js';
export { backupId } from './cli/backup.js';
export * from './source.js';
export * from './plan.js';
