import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { RunnerRefusal } from '@processia/contracts';

/** Liste blanche versionnée des dépendances directes (spécification increment-2, 3.4). */
const allowlistFileSchema = z.object({
  version: z.literal(1),
  description: z.string().optional(),
  dependencies: z.array(z.string().min(1)),
});

export interface Allowlist {
  names: ReadonlySet<string>;
}

export async function loadAllowlist(path: string): Promise<Allowlist> {
  const parsed = allowlistFileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  return { names: new Set(parsed.dependencies) };
}

/** Une liste blanche étendue par les décisions du consultant (tracées dans le rapport). */
export function extendAllowlist(base: Allowlist, extra: readonly string[]): Allowlist {
  return { names: new Set([...base.names, ...extra]) };
}

/** Sections de `package.json` qui déclarent des dépendances installées. */
const DEPENDENCY_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

/** Version npm ordinaire : intervalle semver, étiquette de distribution ou jeu de comparateurs. */
const REGISTRY_SPEC = /^(?:[~^<>=v0-9.*xX|\s-]+|latest|next|canary|beta|rc)$/;

/**
 * Examine les `package.json` d'un espace de travail. Retourne les refus (liste vide : accepté) et
 * les dépendances effectivement hors liste mais admises par décision du consultant.
 *
 * - tout nom déclaré doit être dans la liste blanche, ou être un paquet local de l'espace de
 *   travail (`workspace:`) ;
 * - une spécification ne peut viser que le registre (pas de dépôt Git, d'URL, de fichier, de lien
 *   ni d'alias `npm:`) : ces formes contournent le miroir et sa liste ;
 * - `overrides`, `resolutions` et `pnpm.overrides` sont soumis à la même règle de forme.
 */
export function checkManifests(
  manifests: readonly { path: string; json: unknown }[],
  allowlist: Allowlist,
  consultantAllowed: readonly string[],
): { refusals: RunnerRefusal[]; extraDependencies: string[] } {
  const refusals: RunnerRefusal[] = [];
  const extra = new Set<string>();
  const localNames = new Set<string>();
  for (const { json } of manifests) {
    const name = (json as { name?: unknown } | null)?.name;
    if (typeof name === 'string') localNames.add(name);
  }
  const consultant = new Set(consultantAllowed);

  const checkSpec = (path: string, name: string, spec: unknown): void => {
    if (typeof spec !== 'string') {
      refusals.push({
        code: 'DEPENDENCY_SPEC_FORBIDDEN',
        subject: name,
        detail: `${path} : la version de « ${name} » doit être une chaîne.`,
      });
      return;
    }
    if (spec.startsWith('workspace:')) {
      if (!localNames.has(name)) {
        refusals.push({
          code: 'DEPENDENCY_SPEC_FORBIDDEN',
          subject: name,
          detail: `${path} : « ${name} » est déclaré « workspace: » mais n'est pas un paquet de l'espace de travail.`,
        });
      }
      return;
    }
    if (spec.startsWith('catalog:')) return;
    if (!REGISTRY_SPEC.test(spec)) {
      refusals.push({
        code: 'DEPENDENCY_SPEC_FORBIDDEN',
        subject: name,
        detail: `${path} : la version « ${spec.slice(0, 80)} » vise autre chose que le registre (Git, URL, fichier, lien ou alias).`,
      });
    }
  };

  for (const { path, json } of manifests) {
    if (typeof json !== 'object' || json === null || Array.isArray(json)) {
      refusals.push({
        code: 'PACKAGE_JSON_INVALID',
        subject: path,
        detail: `${path} n'est pas un objet JSON.`,
      });
      continue;
    }
    const manifest = json as Record<string, unknown>;
    for (const section of DEPENDENCY_SECTIONS) {
      const deps = manifest[section];
      if (deps === undefined) continue;
      if (typeof deps !== 'object' || deps === null || Array.isArray(deps)) {
        refusals.push({
          code: 'PACKAGE_JSON_INVALID',
          subject: path,
          detail: `${path} : « ${section} » doit être un objet.`,
        });
        continue;
      }
      for (const [name, spec] of Object.entries(deps)) {
        const isLocal = typeof spec === 'string' && spec.startsWith('workspace:');
        if (!isLocal && !allowlist.names.has(name)) {
          if (consultant.has(name)) extra.add(name);
          else
            refusals.push({
              code: 'DEPENDENCY_NOT_ALLOWED',
              subject: name,
              detail: `${path} : « ${name} » n'est pas dans la liste blanche des dépendances.`,
            });
        }
        checkSpec(`${path} (${section})`, name, spec);
      }
    }
    const pnpm = manifest.pnpm;
    const overrideSets: [string, unknown][] = [
      ['overrides', manifest.overrides],
      ['resolutions', manifest.resolutions],
      [
        'pnpm.overrides',
        typeof pnpm === 'object' && pnpm !== null
          ? (pnpm as { overrides?: unknown }).overrides
          : undefined,
      ],
    ];
    for (const [label, set] of overrideSets) {
      if (typeof set !== 'object' || set === null) continue;
      for (const [name, spec] of Object.entries(set)) {
        if (typeof spec === 'string' && /^(?:\$|-$)/.test(spec)) continue;
        if (typeof spec !== 'string' || !REGISTRY_SPEC.test(spec)) {
          refusals.push({
            code: 'DEPENDENCY_SPEC_FORBIDDEN',
            subject: name.slice(0, 100),
            detail: `${path} (${label}) : substitution de version qui ne vise pas le registre.`,
          });
        }
      }
    }
  }
  // Une même cause n'est signalée qu'une fois par nom et par code.
  const seen = new Set<string>();
  const unique = refusals.filter((refusal) => {
    const key = `${refusal.code}|${refusal.subject}|${refusal.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { refusals: unique, extraDependencies: [...extra].sort() };
}
