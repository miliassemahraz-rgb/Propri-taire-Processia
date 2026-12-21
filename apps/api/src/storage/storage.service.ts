import { createReadStream } from 'node:fs';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Env } from '@processia/config/env';
import { PRESIGNED_URL_TTL_SECONDS } from '@processia/contracts';
import { ENV } from '../env.js';

/** Nom de fichier sûr pour une clé S3 et un en-tête `Content-Disposition`. */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'document';
  const cleaned = base
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f"\\<>|?*:]/g, '_')
    .trim();
  return cleaned.length === 0 ? 'document' : cleaned.slice(0, 200);
}

/** Clé d'un fichier source : toujours préfixée par la mission (spécification 3.3). */
export function sourceKey(missionId: string, sourceId: string, filename: string): string {
  return `missions/${missionId}/sources/${sourceId}/${safeFilename(filename)}`;
}

/** Clé d'un export : préfixée par la mission, une entrée par artefact (WP-15). */
export function artifactKey(missionId: string, artifactId: string, filename: string): string {
  return `missions/${missionId}/exports/${artifactId}/${safeFilename(filename)}`;
}

/**
 * Stockage S3 (MinIO en local). Les buckets sont privés : seule l'API délivre des URL présignées,
 * après la garde de droits (spécification 1.1 et 3.3).
 */
@Injectable()
export class StorageService implements OnModuleDestroy {
  private readonly client: S3Client;
  /** Client dont le point d'accès est celui du navigateur : signe les URL de téléchargement. */
  private readonly signingClient: S3Client;
  private readonly sourcesBucket: string;
  private readonly artifactsBucket: string;

  constructor(@Inject(ENV) env: Env) {
    const config = {
      region: env.S3_REGION,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
    };
    this.client = new S3Client({ ...config, endpoint: env.S3_ENDPOINT });
    this.signingClient =
      env.S3_PUBLIC_ENDPOINT === undefined
        ? this.client
        : new S3Client({ ...config, endpoint: env.S3_PUBLIC_ENDPOINT });
    this.sourcesBucket = env.S3_BUCKET_SOURCES;
    this.artifactsBucket = env.S3_BUCKET_ARTIFACTS;
  }

  async putSource(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.sourcesBucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async getSource(key: string): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.sourcesBucket, Key: key }),
    );
    if (res.Body === undefined) throw new Error(`Objet S3 vide : ${key}`);
    return Buffer.from(await res.Body.transformToByteArray());
  }

  async deleteSource(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.sourcesBucket, Key: key }));
  }

  /** URL de téléchargement présignée, valable 5 minutes. */
  presignSourceDownload(
    key: string,
    filename: string,
    expiresInSeconds: number = PRESIGNED_URL_TTL_SECONDS,
  ): Promise<string> {
    return getSignedUrl(
      this.signingClient,
      new GetObjectCommand({
        Bucket: this.sourcesBucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  /** Écrit un export (bucket des artefacts). */
  async putArtifact(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.artifactsBucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  /**
   * Écrit un gros fichier (paquet de l'application) sans le charger en mémoire : lecture en flux,
   * taille annoncée. Limite d'un envoi simple : 5 Gio.
   */
  async putArtifactFile(
    key: string,
    path: string,
    sizeBytes: number,
    contentType: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.artifactsBucket,
        Key: key,
        Body: createReadStream(path),
        ContentLength: sizeBytes,
        ContentType: contentType,
      }),
    );
  }

  async getArtifact(key: string): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.artifactsBucket, Key: key }),
    );
    if (res.Body === undefined) throw new Error(`Objet S3 vide : ${key}`);
    return Buffer.from(await res.Body.transformToByteArray());
  }

  async deleteArtifact(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.artifactsBucket, Key: key }));
  }

  /** Objet du bucket des artefacts ; `null` s'il n'existe pas (dépôt de génération d'une première version). */
  async getArtifactOrNull(key: string): Promise<Buffer | null> {
    try {
      return await this.getArtifact(key);
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') return null;
      throw error;
    }
  }

  /** URL de téléchargement présignée d'un export, valable 5 minutes. */
  presignArtifactDownload(
    key: string,
    filename: string,
    contentType: string,
    expiresInSeconds: number = PRESIGNED_URL_TTL_SECONDS,
  ): Promise<string> {
    return getSignedUrl(
      this.signingClient,
      new GetObjectCommand({
        Bucket: this.artifactsBucket,
        Key: key,
        ResponseContentType: contentType,
        ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  /** Préfixe de tous les objets d'une mission, dans les deux buckets (clés `missions/<id>/...`). */
  static missionPrefix(missionId: string): string {
    return `missions/${missionId}/`;
  }

  /**
   * Préfixes d'une mission par bucket. Les sources n'ont que `missions/<id>/` ; les artefacts
   * portent aussi l'espace de travail de génération (`workspaces/<id>/`) et les rapports du runner
   * (`runner/<id>/`), conservés avec la mission (ADR 0033, PO-363).
   */
  private missionPrefixes(missionId: string): { bucket: string; prefix: string }[] {
    return [
      { bucket: this.sourcesBucket, prefix: StorageService.missionPrefix(missionId) },
      { bucket: this.artifactsBucket, prefix: StorageService.missionPrefix(missionId) },
      { bucket: this.artifactsBucket, prefix: `workspaces/${missionId}/` },
      { bucket: this.artifactsBucket, prefix: `runner/${missionId}/` },
    ];
  }

  /** Clés des objets d'une mission dans un bucket (liste paginée). */
  private async listKeys(bucket: string, prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const object of page.Contents ?? []) if (object.Key !== undefined) keys.push(object.Key);
      token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    return keys;
  }

  /** Nombre d'objets d'une mission (sources et exports) : sert à vérifier une purge. */
  async countMissionObjects(missionId: string): Promise<number> {
    const lists = await Promise.all(
      this.missionPrefixes(missionId).map(({ bucket, prefix }) => this.listKeys(bucket, prefix)),
    );
    return lists.reduce((n, keys) => n + keys.length, 0);
  }

  /**
   * Supprime tous les objets d'une mission dans les deux buckets, y compris ceux qu'aucune ligne
   * ne référence plus (WP-25, purge). Idempotent. Retourne le nombre d'objets supprimés.
   */
  async deleteMissionObjects(missionId: string): Promise<number> {
    let deleted = 0;
    for (const { bucket, prefix } of this.missionPrefixes(missionId)) {
      const keys = await this.listKeys(bucket, prefix);
      for (let i = 0; i < keys.length; i += 1000) {
        const batch = keys.slice(i, i + 1000);
        const result = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
          }),
        );
        if ((result.Errors ?? []).length > 0) {
          throw new Error(`Suppression S3 incomplète dans ${bucket}.`);
        }
        deleted += batch.length;
      }
    }
    return deleted;
  }

  onModuleDestroy(): void {
    this.client.destroy();
    if (this.signingClient !== this.client) this.signingClient.destroy();
  }
}
