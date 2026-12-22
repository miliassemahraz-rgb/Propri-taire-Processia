/** @processia/appgen : agent de génération du code des applications (WP-33, ADR 0046). */
export const PACKAGE_NAME = '@processia/appgen' as const;

export * from './types.js';
export * from './workspace.js';
export * from './context.js';
export * from './checks.js';
export * from './engine.js';
export * from './memory-store.js';
export * from './pilot-scenario.js';
export * from './estimate.js';
export * from './docs/index.js';
