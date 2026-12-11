import { randomUUID } from 'node:crypto';
import type { RunnerChecksReport, RunnerChecksTask } from '@processia/contracts';
import { AVAILABLE_CHECKS, type CheckReport, type CheckStepSummary } from './types.js';
import { tailOutput } from './context.js';

/** Tâche du runner pour les contrôles déjà disponibles, à partir d'une archive déposée dans S3. */
export function buildChecksTask(input: {
  missionId: string;
  taskId?: string;
  revision: string;
  sourceKey: string;
}): RunnerChecksTask {
  return {
    kind: 'checks',
    taskId: input.taskId ?? randomUUID(),
    missionId: input.missionId,
    revision: input.revision.slice(0, 80),
    source: { kind: 's3', key: input.sourceKey },
    steps: AVAILABLE_CHECKS.map((command) => ({ command, reports: [] })),
    // Tous les contrôles d'un coup : le rapport complet sert à la correction.
    keepGoing: true,
    collect: [],
    services: [],
    buckets: [],
    allowDependencies: [],
    // Un squelette Next.js + NestJS dépasse les 3 Go par défaut (PO-360) : demande bornée par le runner.
    limits: { memoryMb: 6144, cpus: 2, diskMb: 3072, taskTimeoutSeconds: 3000 },
  };
}

/** Rapport du runner réduit à ce dont la génération a besoin (sorties tronquées). */
export function summariseRunnerReport(report: RunnerChecksReport, reportKey: string): CheckReport {
  const steps: CheckStepSummary[] = report.steps.map((step) => ({
    command: step.command,
    ...(step.script === undefined ? {} : { script: step.script }),
    status: step.status,
    durationMs: step.durationMs,
    output: tailOutput(`${step.stdout}\n${step.stderr}`.trim()),
  }));
  return {
    status: report.status,
    steps,
    refusals: report.refusals,
    reportKey,
    simulated: false,
    ...(report.error === undefined ? {} : { error: report.error }),
  };
}

/** Premier contrôle en échec, dans l'ordre des étapes. */
export function firstFailure(report: CheckReport): CheckStepSummary | undefined {
  return report.steps.find((step) => step.status !== 'passed' && step.status !== 'skipped');
}

/**
 * Vérificateur simulé : pas de conteneur, une analyse statique du seul défaut du pilote (propriété
 * `fiscal_year` lue sur l'entrée). Il sert à la démonstration et aux E2E, avec le fournisseur
 * factice ; les rapports sont marqués `simulated` et la configuration le refuse en production.
 */
export class SimulatedCheckRunner {
  constructor(private readonly read: (path: string) => Promise<string | null>) {}

  async check(): Promise<CheckReport> {
    const service = await this.read('apps/api/src/dossier-clients/dossier-clients.service.ts');
    const broken = service?.includes('input.fiscal_year') === true;
    const steps: CheckStepSummary[] = AVAILABLE_CHECKS.map((command) => ({
      command,
      status: broken && command === 'typecheck' ? 'failed' : 'passed',
      durationMs: 1,
      output:
        broken && command === 'typecheck'
          ? "src/dossier-clients/dossier-clients.service.ts(54,36): error TS2551: Property 'fiscal_year' does not exist on type 'CreateDossierClientInput'. Did you mean 'fiscalYear'?"
          : '',
    }));
    return {
      status: broken ? 'failed' : 'passed',
      steps,
      refusals: [],
      reportKey: null,
      simulated: true,
    };
  }
}
