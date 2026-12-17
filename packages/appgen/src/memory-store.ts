import type { PlanTask } from '@processia/ai';
import type {
  CheckReport,
  GenerationState,
  GenerationStore,
  GenerationTask,
  ReviewRecord,
} from './types.js';

/** Persistance en mémoire : tests de l'agent et estimation sans base. */
export class MemoryGenerationStore implements GenerationStore {
  state: GenerationState;
  tasks: GenerationTask[] = [];
  reviews: ReviewRecord[] = [];
  checks: { round: number; report: CheckReport; revision: string }[] = [];
  private counter = 0;

  get checkRounds(): number {
    return this.checks.length;
  }

  constructor(state: Partial<GenerationState> & Pick<GenerationState, 'capEur'>) {
    this.state = {
      id: 'gen-1',
      missionId: 'mission-1',
      status: 'planning',
      spentEur: 0,
      branch: 'gen/v1',
      modelVersion: 1,
      previousModelVersion: 0,
      fixRounds: {},
      checksDue: false,
      planSummary: null,
      estimateEur: null,
      errorCode: null,
      errorDetail: null,
      correctionId: null,
      ...state,
    };
  }

  async patch(change: Partial<Omit<GenerationState, 'id' | 'missionId'>>): Promise<void> {
    this.state = { ...this.state, ...change };
  }

  async setPlan(summary: string, tasks: PlanTask[], estimateEur: number | null): Promise<void> {
    this.state = { ...this.state, planSummary: summary, estimateEur };
    this.tasks = tasks.map((plan, index) => ({
      id: `task-${++this.counter}`,
      seq: index + 1,
      key: plan.key,
      kind: 'write',
      title: plan.title,
      status: 'pending',
      plan,
      commit: null,
      costEur: 0,
      aiCallId: null,
      changedPaths: [],
      missingDependencies: [],
      error: null,
    }));
  }

  async saveTask(task: GenerationTask): Promise<void> {
    this.tasks = this.tasks.map((t) => (t.id === task.id ? task : t));
  }

  async addFixTask(title: string): Promise<GenerationTask> {
    const fixes = this.tasks.filter((t) => t.kind === 'fix').length + 1;
    const task: GenerationTask = {
      id: `task-${++this.counter}`,
      seq: this.tasks.length + 1,
      key: `F${String(fixes).padStart(2, '0')}`,
      kind: 'fix',
      title,
      status: 'pending',
      plan: null,
      commit: null,
      costEur: 0,
      aiCallId: null,
      changedPaths: [],
      missingDependencies: [],
      error: null,
    };
    this.tasks = [...this.tasks, task];
    return task;
  }

  async recordCheck(round: number, report: CheckReport, revision: string): Promise<void> {
    this.checks.push({ round, report, revision });
  }

  async recordReview(review: ReviewRecord): Promise<void> {
    this.reviews = [...this.reviews, review];
  }
}
