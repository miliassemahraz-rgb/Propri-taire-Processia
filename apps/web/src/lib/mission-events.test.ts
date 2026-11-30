import { describe, expect, it } from 'vitest';
import { shouldRefreshMission } from './mission-events';

describe('shouldRefreshMission', () => {
  it('relit la mission quand une soumission de cette mission change d’état', () => {
    expect(
      shouldRefreshMission(
        { type: 'submission.updated', missionId: 'm1', submissionId: 's1', status: 'validated' },
        'm1',
      ),
    ).toBe(true);
  });

  it('ignore une soumission d’une autre mission et les autres messages', () => {
    expect(
      shouldRefreshMission(
        { type: 'submission.updated', missionId: 'm2', submissionId: 's1', status: 'validated' },
        'm1',
      ),
    ).toBe(false);
    expect(shouldRefreshMission({ type: 'model.version', missionId: 'm1', version: 3 }, 'm1')).toBe(
      false,
    );
  });
});
