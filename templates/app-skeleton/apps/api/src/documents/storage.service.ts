import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Injectable } from '@nestjs/common';
import type { Readable } from 'node:stream';
import { loadEnv } from '../config/env.js';

/** Stockage S3 (MinIO en développement et en recette) : un seul bucket privé. */
@Injectable()
export class StorageService {
  private client: S3Client | undefined;

  private s3(): S3Client {
    if (this.client === undefined) {
      const env = loadEnv();
      this.client = new S3Client({
        endpoint: env.S3_ENDPOINT,
        region: env.S3_REGION,
        forcePathStyle: env.S3_FORCE_PATH_STYLE,
        credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
      });
    }
    return this.client;
  }

  private get bucket(): string {
    return loadEnv().S3_BUCKET_DOCUMENTS;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.s3().send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  }

  async get(key: string): Promise<Readable> {
    const result = await this.s3().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return result.Body as Readable;
  }

  /** Supprime tous les objets sous un préfixe (purge d'un dossier). Renvoie leur nombre. */
  async deletePrefix(prefix: string): Promise<number> {
    let deleted = 0;
    let token: string | undefined;
    do {
      const page = await this.s3().send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      const keys = (page.Contents ?? []).flatMap((object) =>
        object.Key ? [{ Key: object.Key }] : [],
      );
      if (keys.length > 0) {
        await this.s3().send(
          new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys, Quiet: true } }),
        );
        deleted += keys.length;
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    return deleted;
  }

  async countPrefix(prefix: string): Promise<number> {
    const page = await this.s3().send(
      new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix }),
    );
    return page.KeyCount ?? 0;
  }

  async ping(): Promise<boolean> {
    try {
      await this.s3().send(new HeadBucketCommand({ Bucket: this.bucket }));
      return true;
    } catch {
      return false;
    }
  }
}
