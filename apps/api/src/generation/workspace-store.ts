import { workspaceKeyPrefix } from '@processia/contracts';
import { GitWorkspace } from '@processia/appgen';
import type { StorageService } from '../storage/storage.service.js';

/** Clé du dépôt Git d'une mission (un bundle, toutes les branches), sous le préfixe du runner. */
export const repoBundleKey = (missionId: string): string =>
  `${workspaceKeyPrefix(missionId)}repo.bundle`;

/** Ouvre l'espace de travail d'une mission depuis son bundle S3 (ou le crée à partir du squelette). */
export async function openMissionWorkspace(
  storage: StorageService,
  missionId: string,
  options: { branch: string; baseBranch: string | null; skeletonDir: string; fresh?: boolean },
): Promise<GitWorkspace> {
  const bundle = await storage.getArtifactOrNull(repoBundleKey(missionId));
  return GitWorkspace.open({
    bundle,
    branch: options.branch,
    baseBranch: options.baseBranch,
    skeletonDir: options.skeletonDir,
    ...(options.fresh === undefined ? {} : { fresh: options.fresh }),
  });
}

/** Point de reprise : le dépôt entier est réécrit dans S3 après chaque commit. */
export async function saveMissionWorkspace(
  storage: StorageService,
  missionId: string,
  workspace: GitWorkspace,
): Promise<void> {
  await storage.putArtifact(
    repoBundleKey(missionId),
    await workspace.bundle(),
    'application/octet-stream',
  );
}

/** Clé S3 de la différence d'une révision relue (page « Génération », relecture du consultant). */
export const diffKey = (missionId: string, generationId: string, revision: string): string =>
  `${workspaceKeyPrefix(missionId)}diffs/${generationId}/${revision}.json`;
