import type { RecetteGateDto } from '../generation/index.js';

/** Paquet signé de l'application générée (WP-38, spécification increment-2 5.1, ADR 0054). */

export const APP_PACKAGE_STATUSES = ['building', 'ready', 'failed'] as const;
export type AppPackageStatusDto = (typeof APP_PACKAGE_STATUSES)[number];

/** Codes d'échec d'une construction (jamais de message libre : aucun contenu de mission). */
export const APP_PACKAGE_ERROR_CODES = [
  'SOURCE_UNAVAILABLE',
  'SECRET_REFUSED',
  'IMAGE_BUILD_FAILED',
  'IMAGE_EXPORT_FAILED',
  'IMAGE_PULL_FAILED',
  'BUILD_ABANDONED',
  'SIGNING_FAILED',
  'STORAGE_FAILED',
  'PARALLEL_UNSAFE_SCHEMA',
  'INTERNAL',
] as const;
export type AppPackageErrorCodeDto = (typeof APP_PACKAGE_ERROR_CODES)[number];

export interface AppPackageDto {
  id: string;
  /** `x.y.0` : version du modèle, puis rang de reconstruction. */
  version: string;
  modelVersion: number;
  /** Révision du code empaqueté (12 caractères). */
  revision: string;
  status: AppPackageStatusDto;
  imagesIncluded: boolean;
  sizeBytes: number | null;
  sha256: string | null;
  signerKeyId: string | null;
  errorCode: AppPackageErrorCodeDto | null;
  createdAt: string;
  completedAt: string | null;
}

export interface AppPackagesOverviewDto {
  /** La clé de signature est configurée : sinon aucun paquet ne peut être construit. */
  signingConfigured: boolean;
  /** Empreinte de la clé publique de la plateforme (à comparer avec celle de l'outil). */
  signerKeyId: string | null;
  /** `build` : les images sont construites et exportées ; `none` : construites à l'installation. */
  imagesMode: 'none' | 'build';
  /** Code approuvé ? (même porte que la recette, ADR 0050). */
  gate: RecetteGateDto;
  packages: AppPackageDto[];
}

export interface AppPackageDownloadDto {
  url: string;
  expiresInSeconds: number;
  filename: string;
  sha256: string;
  sizeBytes: number;
}

/** Ancre de confiance : clé publique de la plateforme (publiable). */
export interface AppPackageTrustDto {
  algorithm: 'ed25519';
  keyId: string;
  publicKeyPem: string;
}
