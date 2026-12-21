import type { ManifestImage } from './manifest.js';
import { LEGACY_PROFILE, LEGACY_SOURCE_DIR, ROUTER_SERVICE } from './plan.js';

/** Images d'infrastructure du paquet ; à tenir alignées sur `templates/app-skeleton/compose.yaml`. */
export const INFRA_IMAGES = {
  postgres: 'postgres:17',
  minio: 'pgsty/minio:RELEASE.2026-08-04T00-00-00Z',
  mailpit: 'axllent/mailpit:v1.34.0',
} as const;

export interface ComposeImages {
  api: string;
  worker: string;
  web: string;
  postgres: string;
  minio: string;
  mailpit: string;
}

/**
 * Références des images applicatives : une par cible du Dockerfile, étiquetées par la version.
 * `unique` (mission et paquet) s'intercale dans le nom du dépôt : deux missions qui nomment leur
 * application pareil ne partagent jamais un tag, donc jamais le code de l'une dans le paquet de
 * l'autre (ADR 0003, ADR 0054). Sans `unique`, le nom ne dépend que du slug (outil, tests).
 */
export function appImageRefs(
  slug: string,
  version: string,
  unique?: string,
): Pick<ComposeImages, 'api' | 'worker' | 'web'> {
  const base = `processia-app/${slug}${unique === undefined ? '' : `-${unique}`}`;
  return {
    api: `${base}-api:${version}`,
    worker: `${base}-worker:${version}`,
    web: `${base}-web:${version}`,
  };
}

/** Suffixe unique d'un paquet : début des identifiants de mission et de paquet (hexadécimal). */
export function packageImageUnique(missionId: string, packageId: string): string {
  const short = (id: string): string =>
    id
      .replace(/[^0-9a-f]/gi, '')
      .toLowerCase()
      .slice(0, 12);
  return `${short(missionId)}-${short(packageId)}`;
}

export function manifestImages(images: ComposeImages): Omit<ManifestImage, 'id'>[] {
  return (Object.keys(images) as (keyof ComposeImages)[]).map((service) => ({
    service,
    ref: images[service],
  }));
}

/**
 * Fichier compose du paquet. Il ne contient aucun secret : les valeurs viennent du `.env` créé par
 * `processia-app install` (`env_file` et interpolation). Chaque image applicative est nommée et
 * possède aussi une section `build` : sans images exportées, `docker compose up` les construit
 * depuis `source/`. Seul le web est publié, par défaut sur l'interface locale.
 */
export interface ParallelCompose {
  /** Version N, qui termine ses dossiers ouverts. */
  legacyVersion: string;
  legacyImages: Pick<ComposeImages, 'api' | 'worker' | 'web'>;
  /** Tables de dossiers lues par l'aiguillage (registre). */
  registryTables: string[];
  versionColumn: string;
}

export function renderPackageCompose(options: {
  version: string;
  images: ComposeImages;
  /** Versions parallèles (WP-39) : ancienne version, service commun et aiguillage. */
  parallel?: ParallelCompose;
}): string {
  const { images, version, parallel } = options;
  const health = (url: string): string =>
    `["CMD", "node", "-e", "fetch('${url}').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]`;
  return `# Fichier compose du paquet (généré par Processia). Aucun secret : voir ../../.env.
# Lancé par \`processia-app\` avec \`--project-directory\` sur ce dossier.
x-app: &app
  restart: unless-stopped
  env_file: ../../.env
  environment:
    NODE_ENV: production
    APP_VERSION: '${version}'
    API_PORT: '53001'

services:
  postgres:
    image: ${images.postgres}
    restart: unless-stopped
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?POSTGRES_PASSWORD absent du .env}
      POSTGRES_DB: app
    volumes:
      - postgres-data:/var/lib/postgresql/data
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U app -d app']
      interval: 5s
      timeout: 5s
      retries: 20

  minio:
    image: ${images.minio}
    restart: unless-stopped
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: \${S3_ACCESS_KEY:?S3_ACCESS_KEY absent du .env}
      MINIO_ROOT_PASSWORD: \${S3_SECRET_KEY:?S3_SECRET_KEY absent du .env}
    volumes:
      - minio-data:/data
    healthcheck:
      test: ['CMD', 'mc', 'ready', 'local']
      interval: 5s
      timeout: 5s
      retries: 20

  minio-init:
    image: ${images.minio}
    depends_on:
      minio:
        condition: service_healthy
    environment:
      S3_ACCESS_KEY: \${S3_ACCESS_KEY}
      S3_SECRET_KEY: \${S3_SECRET_KEY}
      S3_BUCKET_DOCUMENTS: \${S3_BUCKET_DOCUMENTS:-app-documents}
    entrypoint: ['/bin/sh', '-c']
    command:
      - |
        set -e
        mc alias set local http://minio:9000 "$$S3_ACCESS_KEY" "$$S3_SECRET_KEY"
        mc mb --ignore-existing "local/$$S3_BUCKET_DOCUMENTS"
        mc anonymous set none "local/$$S3_BUCKET_DOCUMENTS"
        touch /tmp/buckets-ready
        exec sleep infinity
    healthcheck:
      test: ['CMD', 'test', '-f', '/tmp/buckets-ready']
      interval: 2s
      timeout: 2s
      retries: 30

  # Courriels captés (profil « mailpit », activé par défaut à l'installation sans SMTP).
  mailpit:
    image: ${images.mailpit}
    restart: unless-stopped
    profiles: ['mailpit']
    healthcheck:
      test: ['CMD', '/mailpit', 'readyz']
      interval: 5s
      timeout: 5s
      retries: 20

  api:
    <<: *app
    image: ${images.api}
    build:
      context: ./source
      target: api
    depends_on:
      postgres:
        condition: service_healthy
      minio-init:
        condition: service_healthy
    healthcheck:
      test: ${health('http://localhost:53001/health')}
      interval: 10s
      timeout: 5s
      retries: 12

  worker:
    <<: *app
    image: ${images.worker}
    build:
      context: ./source
      target: worker
    depends_on:
      api:
        condition: service_healthy
    healthcheck:
      test: ${health('http://localhost:53002')}
      interval: 10s
      timeout: 5s
      retries: 12

  web:
    image: ${images.web}
    restart: unless-stopped
    build:
      context: ./source
      target: web
      args:
        API_URL: http://api:53001
    environment:
      API_URL: http://api:53001
${parallel === undefined ? WEB_PORTS : ''}    depends_on:
      api:
        condition: service_healthy
    healthcheck:
      test: ${health('http://localhost:53000/connexion')}
      interval: 10s
      timeout: 5s
      retries: 12
${parallel === undefined ? '' : renderParallelServices(parallel, version, images, health)}
volumes:
  postgres-data:
  minio-data:
${parallel === undefined ? '' : NETWORKS}`;
}

const WEB_PORTS = `    ports:
      - '\${WEB_BIND:-127.0.0.1}:\${WEB_HOST_PORT:-53000}:53000'
`;

/**
 * Deux réseaux : `default` (données communes, aiguillage, nouvelle version) et `legacy`, où le nom
 * `api` désigne l'API de l'ancienne version : l'ancien web, construit pour joindre `api`, la trouve
 * sans reconstruction.
 */
const NETWORKS = `
networks:
  default: {}
  legacy: {}
`;

/**
 * Ancienne version (profil \`legacy\`, retirable) et aiguillage. Le service commun est la base
 * PostgreSQL, le stockage et le courrier ci-dessus, partagés avec les mêmes secrets : utilisateurs,
 * rôles, sessions et documents sont donc communs aux deux versions.
 */
function renderParallelServices(
  parallel: ParallelCompose,
  version: string,
  images: ComposeImages,
  health: (url: string) => string,
): string {
  const { legacyImages: old } = parallel;
  return `
  # ----- Versions parallèles (WP-39) : ancienne version ${parallel.legacyVersion} pour ses dossiers ouverts -----
  legacy-api:
    image: ${old.api}
    restart: unless-stopped
    profiles: ['${LEGACY_PROFILE}']
    env_file: ../../.env
    environment:
      NODE_ENV: production
      APP_VERSION: '${parallel.legacyVersion}'
      API_PORT: '53001'
    build:
      context: ./${LEGACY_SOURCE_DIR}
      target: api
    networks:
      default: {}
      legacy:
        aliases: [api]
    depends_on:
      postgres:
        condition: service_healthy
      minio-init:
        condition: service_healthy
    healthcheck:
      test: ${health('http://localhost:53001/health')}
      interval: 10s
      timeout: 5s
      retries: 12

  legacy-worker:
    image: ${old.worker}
    restart: unless-stopped
    profiles: ['${LEGACY_PROFILE}']
    env_file: ../../.env
    environment:
      NODE_ENV: production
      APP_VERSION: '${parallel.legacyVersion}'
      API_PORT: '53001'
    build:
      context: ./${LEGACY_SOURCE_DIR}
      target: worker
    depends_on:
      legacy-api:
        condition: service_healthy
    healthcheck:
      test: ${health('http://localhost:53002')}
      interval: 10s
      timeout: 5s
      retries: 12

  legacy-web:
    image: ${old.web}
    restart: unless-stopped
    profiles: ['${LEGACY_PROFILE}']
    build:
      context: ./${LEGACY_SOURCE_DIR}
      target: web
      args:
        API_URL: http://api:53001
    environment:
      API_URL: http://api:53001
    networks:
      - legacy
    depends_on:
      legacy-api:
        condition: service_healthy
    healthcheck:
      test: ${health('http://localhost:53000/connexion')}
      interval: 10s
      timeout: 5s
      retries: 12

  # Aiguillage : seul point d'entrée publié. Image de la nouvelle API (qui porte \`pg\`), programme livré
  # dans l'outil du paquet. Vide, \`ROUTER_LEGACY_URL\` retire l'ancienne version de l'aiguillage.
  ${ROUTER_SERVICE}:
    image: ${images.api}
    restart: unless-stopped
    build:
      context: ./source
      target: api
    pull_policy: never
    env_file: ../../.env
    command: ['node', '/opt/processia/router/router.js']
    environment:
      NODE_ENV: production
      ROUTER_PORT: '53000'
      ROUTER_DEFAULT_VERSION: '${version}'
      ROUTER_UPSTREAMS: '{"${version}":"http://web:53000","${parallel.legacyVersion}":"\${ROUTER_LEGACY_URL-http://legacy-web:53000}"}'
      ROUTER_REGISTRY_TABLES: '${parallel.registryTables.join(',')}'
      ROUTER_REGISTRY_COLUMN: '${parallel.versionColumn}'
    volumes:
      - ./tool/lib:/opt/processia:ro
    ports:
      - '\${WEB_BIND:-127.0.0.1}:\${WEB_HOST_PORT:-53000}:53000'
    networks:
      - default
      - legacy
    depends_on:
      web:
        condition: service_healthy
      legacy-web:
        condition: service_healthy
        required: false
    healthcheck:
      test: ${health('http://localhost:53000/__router/health')}
      interval: 10s
      timeout: 5s
      retries: 12
`;
}

/** Valeurs de développement (jamais de secret réel) : l'installation génère les vraies. */
export function renderEnvExample(): string {
  return `# Exemple de configuration (valeurs de développement). \`processia-app install\` crée un .env
# avec des secrets aléatoires propres à la machine ; ne jamais committer ni partager ce .env.
APP_NAME=Application
POSTGRES_PASSWORD=exemple-a-remplacer
DATABASE_URL=postgres://app:exemple-a-remplacer@postgres:5432/app
S3_ENDPOINT=http://minio:9000
S3_REGION=us-east-1
S3_ACCESS_KEY=exemple
S3_SECRET_KEY=exemple-a-remplacer
S3_FORCE_PATH_STYLE=true
S3_BUCKET_DOCUMENTS=app-documents
SMTP_HOST=mailpit
SMTP_PORT=1025
SMTP_SECURE=false
SMTP_USER=
SMTP_PASSWORD=
MAIL_FROM=Application <no-reply@application.local>
SESSION_SECRET=exemple-a-remplacer-sur-au-moins-32-caracteres
MASTER_KEY=exemple-a-remplacer-sur-au-moins-32-caracteres
BOOTSTRAP_ADMIN_EMAIL=admin@application.local
BOOTSTRAP_ADMIN_PASSWORD=exemple-a-remplacer
WEB_PUBLIC_URL=http://localhost:53000
COOKIE_SECURE=false
WEB_BIND=127.0.0.1
WEB_HOST_PORT=53000
COMPOSE_PROFILES=mailpit
`;
}
