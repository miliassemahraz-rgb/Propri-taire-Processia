/**
 * Catégories de contrôle de la spécification 3.2, telles que la page « Génération » les montre.
 * Les contrôles du runner (étapes du catalogue fermé) et ceux de Processia (fichiers) y sont
 * classés ensemble.
 */
export const CHECK_CATEGORIES = [
  'control_files',
  'dependencies',
  'install',
  'typecheck',
  'lint',
  'tests',
  'e2e',
  'accessibility',
  'security',
  'secrets',
  'access_control',
  'conformity',
  'build',
] as const;
export type CheckCategory = (typeof CHECK_CATEGORIES)[number];

/** Script du projet lancé par le runner pour l'analyse statique de sécurité (règles OWASP). */
export const SAST_SCRIPT = 'check:sast';
/** Script du projet qui lance les scénarios Playwright (et donc axe-core sur chaque écran). */
export const E2E_SCRIPT = 'e2e';

/** Message de `checks/axe.ts` du squelette quand une violation `serious` ou `critical` existe. */
const AXE_MESSAGE = /Violations d'accessibilité|violations? d.accessibilit/i;

/** Catégorie d'une étape du runner ; une étape `e2e` qui échoue sur axe est classée accessibilité. */
export function categoryOfStep(step: {
  command: string;
  script?: string | undefined;
  status?: string;
  output?: string;
}): CheckCategory {
  switch (step.command) {
    case 'install':
      return 'install';
    case 'typecheck':
      return 'typecheck';
    case 'lint':
      return 'lint';
    case 'test':
      return 'tests';
    case 'build':
      return 'build';
    case 'a11y':
      return 'accessibility';
    case 'e2e':
      return step.status === 'failed' && AXE_MESSAGE.test(step.output ?? '')
        ? 'accessibility'
        : 'e2e';
    case 'script':
      if (step.script === SAST_SCRIPT) return 'security';
      if (step.script === E2E_SCRIPT) {
        return step.status === 'failed' && AXE_MESSAGE.test(step.output ?? '')
          ? 'accessibility'
          : 'e2e';
      }
      return 'tests';
    default:
      // Contrôles de Processia : le nom de l'étape est l'identifiant du contrôle.
      return (CHECK_CATEGORIES as readonly string[]).includes(step.command)
        ? (step.command as CheckCategory)
        : 'tests';
  }
}
