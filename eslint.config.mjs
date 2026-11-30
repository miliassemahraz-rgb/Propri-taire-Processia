import { createConfig } from '@processia/config/eslint';

export default [
  // Le squelette des applications générées est un projet autonome, avec ses propres contrôles
  // (templates/app-skeleton/checks, ADR 0040) : il est hors du lint de Processia.
  { name: 'processia/templates', ignores: ['templates/**'] },
  ...createConfig(),
];
