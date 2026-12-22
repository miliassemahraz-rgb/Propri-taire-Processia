import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BuildError, buildPackage, type PackageInput } from './build.js';
import type { Exec } from './cli/exec.js';
import {
  INFRA_IMAGES,
  appImageRefs,
  renderEnvExample,
  renderPackageCompose,
  type ComposeImages,
} from './compose.js';
import { IMAGES_ARCHIVE_PATH, type ManifestImage, type PackageManifest } from './manifest.js';
import { LEGACY_SOURCE_DIR, PLAN_PATH, SCRIPT_PATH, type VersionPlan } from './plan.js';
import { collectToolInputs } from './tool.js';

export class ImagesError extends Error {
  constructor(
    readonly code: 'IMAGE_BUILD_FAILED' | 'IMAGE_EXPORT_FAILED' | 'IMAGE_PULL_FAILED',
    detail: string,
  ) {
    super(`${code} : ${detail}`);
    this.name = 'ImagesError';
  }
}

const last = (text: string): string => text.trim().split('\n').slice(-6).join('\n');

/** Construit les trois images applicatives (cibles `api`, `worker`, `web` du Dockerfile de la source). */
export async function buildAppImages(options: {
  exec: Exec;
  sourceDir: string;
  slug: string;
  version: string;
  /** Suffixe unique du paquet (voir `appImageRefs`). */
  unique?: string;
  /** Dossier de certificats pour un proxy d'entreprise (facultatif). */
  extraCaDir?: string;
}): Promise<void> {
  const refs = appImageRefs(options.slug, options.version, options.unique);
  for (const target of ['api', 'worker', 'web'] as const) {
    const args = ['build', '--target', target, '-t', refs[target]];
    if (options.extraCaDir !== undefined)
      args.push('--build-context', `extra-ca=${options.extraCaDir}`);
    if (target === 'web') args.push('--build-arg', 'API_URL=http://api:53001');
    args.push(options.sourceDir);
    const result = await options.exec('docker', args);
    if (result.code !== 0)
      throw new ImagesError('IMAGE_BUILD_FAILED', `${target} : ${last(result.stderr)}`);
  }
}

/** Supprime des tags (`docker rmi`), sans jamais échouer : nettoyage après export ou échec. */
export async function removeImages(exec: Exec, refs: readonly string[]): Promise<void> {
  for (const ref of refs) {
    try {
      await exec('docker', ['rmi', ref]);
    } catch {
      /* nettoyage au mieux */
    }
  }
}

/**
 * Exporte les images dans une seule archive `docker save` (les couches communes sont partagées). */
export async function exportImages(
  exec: Exec,
  images: readonly { service: string; ref: string; pull?: boolean }[],
  outFile: string,
): Promise<ManifestImage[]> {
  const described: ManifestImage[] = [];
  for (const image of images) {
    const inspectArgs = ['image', 'inspect', '--format', '{{.Id}}', image.ref];
    let inspect = await exec('docker', inspectArgs);
    if (inspect.code !== 0 && image.pull === true) {
      // Image d'infrastructure absente en local : tirée avant l'export.
      const pulled = await exec('docker', ['pull', image.ref]);
      if (pulled.code !== 0)
        throw new ImagesError('IMAGE_PULL_FAILED', `${image.ref} : ${last(pulled.stderr)}`);
      inspect = await exec('docker', inspectArgs);
    }
    if (inspect.code !== 0)
      throw new ImagesError('IMAGE_EXPORT_FAILED', `image absente : ${image.ref}`);
    described.push({ service: image.service, ref: image.ref, id: inspect.stdout.trim() });
  }
  const saved = await exec('docker', ['save', '-o', outFile, ...images.map((i) => i.ref)]);
  if (saved.code !== 0) throw new ImagesError('IMAGE_EXPORT_FAILED', last(saved.stderr));
  return described;
}

export interface AssembleOptions {
  outFile: string;
  privateKeyPem: string;
  app: { slug: string; name: string; version: string };
  model: { version: number; revision: string };
  createdAt: Date;
  /** Fichiers de la source, chemins relatifs à la racine du projet (rangés sous `source/`). */
  sourceFiles: { path: string; data: Buffer; executable?: boolean }[];
  /** Fichiers supplémentaires (documentation, modèle de l'application), déjà préfixés. */
  extraFiles?: PackageInput[];
  /** Images à exporter ; `null` : paquet sans images, construites à l'installation. */
  images: null | {
    exec: Exec;
    /** Dossier de travail où écrire l'archive d'images (supprimée après la construction). */
    workDir: string;
    /** Inclure PostgreSQL, MinIO et Mailpit (paquet hors ligne) ; tirées si absentes. */
    includeInfra: boolean;
    /** Suffixe unique du paquet pour les tags (mission et paquet). */
    unique?: string;
    /** Si présent, les images applicatives sont construites ici puis leurs tags supprimés. */
    sourceDir?: string;
    /** Source de l'ancienne version (versions parallèles), construite de la même manière. */
    legacySourceDir?: string;
    extraCaDir?: string;
  };
  composeProject: string;
  toolLibDir?: string;
  /**
   * Sort des dossiers en cours (WP-39). Sans lui, les migrations de l'application au démarrage
   * suffisent. `script` : SQL de migration déjà généré et testé. `legacy` : en mode `parallel`, la
   * source de la version N (rangée sous `previous/source`) pour que le paquet contienne les deux
   * applications.
   */
  versionPlan?: {
    plan: VersionPlan;
    script: string | null;
    legacy?: { sourceFiles: { path: string; data: Buffer; executable?: boolean }[] };
  };
}

function installGuide(app: AssembleOptions['app']): string {
  return `# ${app.name} ${app.version}

Paquet signé produit par Processia. Prérequis : Docker et Docker Compose v2.

1. Récupérez la clé publique de la plateforme (\`platform.pub\`, fournie avec l'outil) et vérifiez son empreinte auprès de Processia.
2. Installation : \`processia-app install <paquet.tar> --public-key platform.pub --dir <dossier>\`
   Les secrets sont créés sur la machine (fichier \`.env\`, lecture réservée) ; aucun secret ne figure dans ce paquet.
3. Mise à jour : \`processia-app update <nouveau-paquet.tar> --dir <dossier>\` (sauvegarde, démarrage, contrôle de santé, restauration automatique en cas d'échec).
4. Autres commandes : \`rollback --yes\`, \`backup\`, \`status\` (dossiers ouverts par version).
5. Si ce paquet contient \`migration/plan.json\`, la mise à jour migre les dossiers en cours (script testé sur une copie de la base, restauration en cas d'échec). En versions parallèles, l'ancienne version reste active pour ses dossiers ouverts jusqu'à \`processia-app retire <version> --yes\`.
6. Documentation : \`docs/README.md\` (un guide par rôle et la documentation technique).
`;
}

/**
 * Assemble le paquet : source, fichier compose, images exportées, outil \`processia-app\`, exemple
 * de configuration et guide d'installation, puis le signe. Aucun \`.env\` n'est jamais ajouté.
 */
export async function assemblePackage(options: AssembleOptions): Promise<PackageManifest> {
  const { app } = options;
  const appRefs = appImageRefs(app.slug, app.version, options.images?.unique);
  const all: ComposeImages = { ...appRefs, ...INFRA_IMAGES };
  const versionPlan = options.versionPlan;
  const parallel = versionPlan?.plan.mode === 'parallel';
  if (parallel && versionPlan?.legacy === undefined) {
    throw new BuildError('INPUT_INVALID', 'versions parallèles sans source de l’ancienne version');
  }
  const legacyRefs = parallel
    ? appImageRefs(app.slug, versionPlan.plan.from, options.images?.unique)
    : null;
  const compose = renderPackageCompose({
    version: app.version,
    images: all,
    ...(parallel && legacyRefs !== null && versionPlan !== undefined
      ? {
          parallel: {
            legacyVersion: versionPlan.plan.from,
            legacyImages: legacyRefs,
            registryTables: versionPlan.plan.registry.tables.map((t) => t.table),
            versionColumn: versionPlan.plan.registry.versionColumn,
          },
        }
      : {}),
  });

  const inputs: PackageInput[] = [
    { path: 'compose.yaml', data: Buffer.from(compose) },
    { path: '.env.example', data: Buffer.from(renderEnvExample()) },
    { path: 'INSTALL.md', data: Buffer.from(installGuide(app)) },
    ...(await collectToolInputs('tool', options.toolLibDir)),
    ...(options.extraFiles ?? []),
  ];
  for (const file of options.sourceFiles) {
    inputs.push({
      path: `source/${file.path}`,
      data: file.data,
      ...(file.executable === true ? { executable: true } : {}),
    });
  }
  if (versionPlan !== undefined) {
    inputs.push({
      path: PLAN_PATH,
      data: Buffer.from(`${JSON.stringify(versionPlan.plan, null, 2)}\n`),
    });
    if (versionPlan.script !== null) {
      inputs.push({ path: SCRIPT_PATH, data: Buffer.from(versionPlan.script) });
    }
    for (const file of versionPlan.legacy?.sourceFiles ?? []) {
      inputs.push({
        path: `${LEGACY_SOURCE_DIR}/${file.path}`,
        data: file.data,
        ...(file.executable === true ? { executable: true } : {}),
      });
    }
  }

  let images: ManifestImage[] = [];
  let workDir: string | null = null;
  let built = false;
  try {
    if (options.images !== null) {
      workDir = join(options.images.workDir, `images-${app.slug}-${app.version}`);
      await rm(workDir, { recursive: true, force: true });
      await mkdir(workDir, { recursive: true, mode: 0o700 });
      if (options.images.sourceDir !== undefined) {
        built = true;
        await buildAppImages({
          exec: options.images.exec,
          sourceDir: options.images.sourceDir,
          slug: app.slug,
          version: app.version,
          ...(options.images.unique === undefined ? {} : { unique: options.images.unique }),
          ...(options.images.extraCaDir === undefined
            ? {}
            : { extraCaDir: options.images.extraCaDir }),
        });
        if (legacyRefs !== null && options.images.legacySourceDir !== undefined) {
          await buildAppImages({
            exec: options.images.exec,
            sourceDir: options.images.legacySourceDir,
            slug: app.slug,
            version: versionPlan?.plan.from ?? '',
            ...(options.images.unique === undefined ? {} : { unique: options.images.unique }),
            ...(options.images.extraCaDir === undefined
              ? {}
              : { extraCaDir: options.images.extraCaDir }),
          });
        }
      }
      const wanted: { service: string; ref: string; pull?: boolean }[] = Object.entries(
        appRefs,
      ).map(([service, ref]) => ({ service, ref }));
      if (legacyRefs !== null) {
        for (const [service, ref] of Object.entries(legacyRefs))
          wanted.push({ service: `legacy-${service}`, ref });
      }
      if (options.images.includeInfra) {
        for (const [service, ref] of Object.entries(INFRA_IMAGES))
          wanted.push({ service, ref, pull: true });
      }
      const archive = join(workDir, 'images.tar');
      images = await exportImages(options.images.exec, wanted, archive);
      inputs.push({ path: IMAGES_ARCHIVE_PATH, file: archive });
    }
    return await buildPackage({
      outFile: options.outFile,
      privateKeyPem: options.privateKeyPem,
      app,
      model: options.model,
      createdAt: options.createdAt,
      composeFile: 'compose.yaml',
      composeProject: options.composeProject,
      images,
      inputs,
      ...(versionPlan === undefined
        ? {}
        : { migration: { strategy: parallel ? 'parallel' : 'script', plan: PLAN_PATH } as const }),
    });
  } finally {
    // Tags temporaires propres au paquet : retirés après l'export, y compris en cas d'échec.
    if (built && options.images !== null)
      await removeImages(options.images.exec, [
        ...Object.values(appRefs),
        ...(legacyRefs === null ? [] : Object.values(legacyRefs)),
      ]);
    if (workDir !== null) await rm(workDir, { recursive: true, force: true });
  }
}
