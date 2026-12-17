import { describe, expect, it } from 'vitest';
import { DIFF_LIMITS, parseUnifiedDiff, reviewFiles } from './diff.js';
import type { DiffFile } from './types.js';

const deletedGuard = `diff --git a/apps/api/src/policy/guard.service.ts b/apps/api/src/policy/guard.service.ts
deleted file mode 100644
index 1234567..0000000
--- a/apps/api/src/policy/guard.service.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const guard = true;
-export const other = 1;
`;

describe('différence soumise à la relecture IA', () => {
  it('conserve les fichiers supprimés (chemin, état, début du contenu supprimé)', () => {
    const files = parseUnifiedDiff(deletedGuard);
    expect(files[0]).toMatchObject({
      status: 'deleted',
      path: 'apps/api/src/policy/guard.service.ts',
    });
    const review = reviewFiles(files);
    expect(review).toHaveLength(1);
    expect(review[0]).toMatchObject({
      path: 'apps/api/src/policy/guard.service.ts',
      status: 'deleted',
      truncated: false,
    });
    expect(review[0]?.patch).toContain('-export const guard = true;');
  });

  it('un fichier supprimé reste listé quand le plafond est atteint (coupé, jamais perdu)', () => {
    const big: DiffFile = {
      path: 'a.ts',
      status: 'added',
      additions: 1,
      deletions: 0,
      binary: false,
      patch: 'x'.repeat(100),
      truncated: false,
    };
    const deleted: DiffFile = {
      path: 'z/migrations/0001-rls.ts',
      status: 'deleted',
      additions: 0,
      deletions: 1,
      binary: false,
      patch: '-' + 'y'.repeat(50),
      truncated: false,
    };
    const review = reviewFiles([big, deleted], 10);
    expect(review.map((f) => f.path).sort()).toEqual(['a.ts', 'z/migrations/0001-rls.ts']);
    const gone = review.find((f) => f.status === 'deleted');
    expect(gone?.patch.length).toBeLessThanOrEqual(10);
    expect(gone?.truncated).toBe(true);
  });

  it('borne le contenu supprimé et garde un binaire supprimé sans différence', () => {
    const huge: DiffFile = {
      path: 'apps/api/src/x.controller.ts',
      status: 'deleted',
      additions: 0,
      deletions: 9000,
      binary: false,
      patch: '-'.repeat(DIFF_LIMITS.patchChars),
      truncated: true,
    };
    const bin: DiffFile = { ...huge, path: 'logo.png', binary: true, patch: '', truncated: false };
    const review = reviewFiles([huge, bin]);
    expect(review.find((f) => f.path === huge.path)?.patch).toHaveLength(
      DIFF_LIMITS.deletedPatchChars,
    );
    expect(review.find((f) => f.path === 'logo.png')).toMatchObject({
      status: 'deleted',
      patch: '',
    });
  });
});
