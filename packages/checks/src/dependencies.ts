import {
  outcome,
  type FileMap,
  type Finding,
  type FindingCode,
  type StaticCheckOutcome,
} from './types.js';

/**
 * Liste blanche des dépendances (spécification 3.2 et 3.4, ADR 0041) : même règle que
 * `checks/check-allowlist.mjs`, appliquée à la liste de RÉFÉRENCE de Processia (celle du squelette,
 * étendue seulement par une décision tracée). Une dépendance hors liste est un constat « haut » :
 * l'IA la retire ou la signale (`missingDependencies`), elle ne l'ajoute jamais.
 */

const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

export interface Allowlist {
  packages: Record<string, string>;
}

export function parseAllowlist(json: string): Allowlist {
  const parsed = JSON.parse(json) as { packages?: Record<string, string> };
  return { packages: parsed.packages ?? {} };
}

/** Chemins des `package.json` du projet (hors dépendances installées). */
export function manifestPaths(files: FileMap): string[] {
  return [...files.keys()]
    .filter(
      (path) => /(^|\/)package\.json$/.test(path) && !path.split('/').includes('node_modules'),
    )
    .sort();
}

export interface DependencyReport {
  outcome: StaticCheckOutcome;
  /** Paquets hors liste (nom -> version demandée) : signalés au consultant, qui peut décider. */
  missing: Record<string, string>;
}

export function checkDependencies(
  files: FileMap,
  allowlist: Allowlist,
  /** Décisions tracées du consultant : paquets autorisés pour ce projet. */
  extra: readonly string[] = [],
): DependencyReport {
  const findings: Finding[] = [];
  const missing: Record<string, string> = {};
  const allowedExtra = new Set(extra);
  for (const path of manifestPaths(files)) {
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(files.get(path) ?? '') as Record<string, unknown>;
    } catch {
      findings.push({
        check: 'dependencies',
        severity: 'high',
        code: 'PACKAGE_JSON_INVALID',
        path,
        message: 'package.json illisible',
      });
      continue;
    }
    const add = (
      code: FindingCode,
      message: string,
      params?: Record<string, string | number>,
    ): void => {
      findings.push({
        check: 'dependencies',
        severity: 'high',
        code,
        path,
        ...(params === undefined ? {} : { params }),
        message,
      });
    };
    for (const field of FIELDS) {
      const declared = (manifest[field] ?? {}) as Record<string, string>;
      for (const [name, version] of Object.entries(declared)) {
        if (name.startsWith('@processia/')) {
          add('DEPENDENCY_FORBIDDEN', `${name} est interdit (le projet est autonome)`, { name });
        } else if (name.startsWith('@app/') && String(version).startsWith('workspace:')) {
          continue;
        } else if (!(name in allowlist.packages)) {
          if (allowedExtra.has(name)) continue;
          add('DEPENDENCY_NOT_ALLOWED', `${name}@${version} n'est pas dans la liste blanche`, {
            name,
            version: String(version),
          });
          missing[name] = String(version);
        } else if (!EXACT.test(String(version))) {
          add('DEPENDENCY_VERSION_NOT_EXACT', `${name} doit avoir une version exacte`, {
            name,
            version: String(version),
          });
        } else if (allowlist.packages[name] !== version) {
          add(
            'DEPENDENCY_VERSION_DIFFERS',
            `${name}@${version} diffère de la liste blanche (${allowlist.packages[name] ?? ''})`,
            { name, version: String(version), expected: allowlist.packages[name] ?? '' },
          );
        }
      }
    }
    for (const field of ['overrides', 'resolutions']) {
      if (manifest[field] !== undefined) {
        add('DEPENDENCY_OVERRIDE', `« ${field} » est interdit`, { field });
      }
    }
    const pnpm = manifest['pnpm'] as { overrides?: unknown } | undefined;
    if (pnpm?.overrides !== undefined)
      add('DEPENDENCY_OVERRIDE', 'pnpm.overrides est interdit', { field: 'pnpm.overrides' });
  }
  return { outcome: outcome('dependencies', findings), missing };
}
