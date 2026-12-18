import { describe, expect, it } from 'vitest';
import { codePlanPipeline, type CodePlanInput } from './code.js';

const input = (kind: string): CodePlanInput => ({
  diff: {},
  elements: [{ kind, code: 'WFL-01' }],
  tree: [],
  conventions: '',
});
const task = (key: string, path: string, covers: string[]) => ({
  key,
  title: key,
  description: key,
  covers,
  files: [{ path, action: 'create' as const }],
  readFiles: [],
  tests: [],
});

describe('code.plan : scénarios de bout en bout exigés par le plan', () => {
  const check = (tasks: ReturnType<typeof task>[], elements: CodePlanInput) =>
    codePlanPipeline.semanticCheck?.({ summary: 's', tasks }, elements, {} as never) ?? [];

  it('un plan qui couvre un circuit sans tâche e2e est refusé', () => {
    const issues = check([task('T01', 'apps/api/src/a.ts', ['WFL-01'])], input('app_workflow'));
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('e2e/tests/');
  });

  it('une tâche qui crée un test sous e2e/tests/ satisfait la règle', () => {
    const tasks = [
      task('T01', 'apps/api/src/a.ts', ['WFL-01']),
      task('T02', 'e2e/tests/cycle.spec.ts', []),
    ];
    expect(check(tasks, input('app_workflow'))).toEqual([]);
  });

  it('sans circuit ni exception dans le plan, aucune tâche e2e n’est exigée', () => {
    expect(check([task('T01', 'apps/api/src/a.ts', ['WFL-01'])], input('app_entity'))).toEqual([]);
  });
});
