import { readSourceArchive, type SourceFile } from '@processia/apppack';
import type { Env } from '@processia/config/env';
import { generationSkeletonDir } from '../generation/generation.service.js';
import { openMissionWorkspace } from '../generation/workspace-store.js';
import type { StorageService } from '../storage/storage.service.js';

/** Fichiers du code approuvé d'une révision (branche de la génération) : lecture seule. */
export async function readRevisionFiles(
  storage: StorageService,
  env: Env,
  missionId: string,
  branch: string,
  revision: string,
): Promise<SourceFile[]> {
  const workspace = await openMissionWorkspace(storage, missionId, {
    branch,
    baseBranch: null,
    skeletonDir: generationSkeletonDir(env),
    fresh: false,
  });
  try {
    return await readSourceArchive(await workspace.archive(revision));
  } finally {
    await workspace.dispose();
  }
}
