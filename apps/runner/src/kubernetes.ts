import type { RunnerConfig } from './config.js';
import type { SandboxDriver } from './driver.js';
import { DockerDriver } from './docker/driver.js';

/**
 * Pilote Kubernetes : prévu pour WP-41 (Scaleway), non implémenté ici (ADR 0042).
 *
 * Correspondance prévue avec le pilote Docker :
 *
 * - session : un pod par tâche dans l'espace de noms `runner-jobs`, `restartPolicy: Never`,
 *   `activeDeadlineSeconds`, `securityContext` (`runAsNonRoot`, `readOnlyRootFilesystem`,
 *   `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`, profil seccomp `RuntimeDefault`),
 *   `resources.limits`, espace de travail en `emptyDir` avec `sizeLimit` (`medium: Memory`) ;
 * - réseau : `NetworkPolicy` « tout refuser » sur l'espace de noms ; le pod du miroir npm est le
 *   seul autorisé à sortir (vers le registre) et à recevoir les connexions des pods de tâche ;
 * - sidecars (PostgreSQL, MinIO) : conteneurs du même pod, joints sur `localhost` ;
 * - environnements de recette : un espace de noms par environnement, détruit à l'expiration.
 */
export function createDriver(config: RunnerConfig): SandboxDriver {
  if (config.driver === 'kubernetes') {
    throw new Error(
      'Le pilote Kubernetes sera ajouté avec WP-41 (voir docs/adr/0042). Utiliser RUNNER_DRIVER=docker.',
    );
  }
  return new DockerDriver(config);
}
