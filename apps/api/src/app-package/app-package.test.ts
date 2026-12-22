import 'reflect-metadata';
import { AiConfigError } from '@processia/ai';
import { DocumentationError } from '@processia/appgen';
import { BuildError, ImagesError, SignatureError, TarError } from '@processia/apppack';
import { describe, expect, it } from 'vitest';
import { AuthError } from '../auth/errors.js';
import {
  AppPackageService,
  errorCodeOf,
  packageFilename,
  packageVersion,
} from './app-package.service.js';

describe('paquet : version et nom de fichier', () => {
  it('version du modèle puis rang de reconstruction', () => {
    expect(packageVersion(3, 0)).toBe('3.0.0');
    expect(packageVersion(3, 2)).toBe('3.2.0');
  });
  it('nom de fichier sans chemin', () => {
    expect(packageFilename('pilote', '1.0.0')).toBe('pilote-1.0.0.tar');
  });
});

describe('codes d’échec (jamais de message libre)', () => {
  it('classe les erreurs', () => {
    expect(errorCodeOf(new BuildError('SECRET_REFUSED', 'fichier .env'))).toBe('SECRET_REFUSED');
    expect(errorCodeOf(new BuildError('INPUT_INVALID', 'x'))).toBe('INTERNAL');
    expect(errorCodeOf(new ImagesError('IMAGE_BUILD_FAILED', 'x'))).toBe('IMAGE_BUILD_FAILED');
    expect(errorCodeOf(new ImagesError('IMAGE_EXPORT_FAILED', 'x'))).toBe('IMAGE_EXPORT_FAILED');
    expect(errorCodeOf(new SignatureError('KEY_INVALID', 'x'))).toBe('SIGNING_FAILED');
    expect(errorCodeOf(new TarError('TAR_LINK_REFUSED', 'x'))).toBe('SOURCE_UNAVAILABLE');
    expect(errorCodeOf(new DocumentationError([]))).toBe('DOCUMENTATION_INVALID');
    expect(errorCodeOf(new AiConfigError('CONFIG', 'x'))).toBe('DOCUMENTATION_AI_FAILED');
    expect(errorCodeOf(new Error('boum'))).toBe('INTERNAL');
  });
});

describe('sans clé de signature', () => {
  const env = { APP_PACKAGE_IMAGES: 'none' } as never;
  const service = new AppPackageService(
    {} as never,
    env,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { now: () => new Date() },
    {} as never,
    {} as never,
  );
  it('refuse de construire et de publier la clé (409, aucune valeur)', async () => {
    await expect(service.create({} as never, 'u')).rejects.toBeInstanceOf(AuthError);
    expect(() => service.trust()).toThrow(AuthError);
  });
  it('une clé illisible désactive la construction sans la citer', () => {
    const bad = new AppPackageService(
      {} as never,
      { APP_PACKAGE_SIGNING_KEY: 'x'.repeat(60), APP_PACKAGE_IMAGES: 'none' } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { now: () => new Date() },
      {} as never,
      {} as never,
    );
    expect(() => bad.trust()).toThrow(AuthError);
  });
});
