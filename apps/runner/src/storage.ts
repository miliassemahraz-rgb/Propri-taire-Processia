import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Env } from '@processia/config/env';
import type { RunnerSource } from '@processia/contracts';
import { MAX_ARCHIVE_BYTES } from './config.js';

/** Accès du runner à l'espace de travail (entrée) et aux rapports (sortie). */
export interface RunnerStorage {
  /** Ouvre l'archive d'un espace de travail ; lève `SourceError` si elle est absente ou trop grosse. */
  openArchive(source: RunnerSource, allowLocal: boolean): Promise<Readable>;
  putObject(key: string, body: Buffer, contentType: string): Promise<void>;
}

export class SourceError extends Error {
  constructor(
    readonly code: 'SOURCE_REFUSED' | 'SOURCE_TOO_LARGE',
    message: string,
  ) {
    super(message);
    this.name = 'SourceError';
  }
}

/** Interrompt un flux qui dépasse la taille maximale (l'en-tête de taille ne suffit pas à le garantir). */
function limitBytes(max: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > max) callback(new SourceError('SOURCE_TOO_LARGE', 'Archive trop volumineuse.'));
      else callback(null, chunk);
    },
  });
}

export class LocalOnlyStorage implements RunnerStorage {
  readonly reports = new Map<string, Buffer>();

  async openArchive(source: RunnerSource, allowLocal: boolean): Promise<Readable> {
    if (source.kind !== 'local') {
      throw new SourceError('SOURCE_REFUSED', 'Source S3 indisponible sans stockage configuré.');
    }
    return openLocal(source.path, allowLocal);
  }

  putObject(key: string, body: Buffer): Promise<void> {
    this.reports.set(key, body);
    return Promise.resolve();
  }
}

async function openLocal(path: string, allowLocal: boolean): Promise<Readable> {
  if (!allowLocal) {
    throw new SourceError('SOURCE_REFUSED', 'Source locale refusée (RUNNER_ALLOW_LOCAL_SOURCES).');
  }
  const info = await stat(path).catch(() => null);
  if (info === null || !info.isFile()) {
    throw new SourceError('SOURCE_REFUSED', 'Archive locale introuvable.');
  }
  if (info.size > MAX_ARCHIVE_BYTES)
    throw new SourceError('SOURCE_TOO_LARGE', 'Archive trop volumineuse.');
  return createReadStream(path).pipe(limitBytes(MAX_ARCHIVE_BYTES));
}

export class S3RunnerStorage implements RunnerStorage {
  private readonly client: S3Client;

  constructor(
    private readonly env: Env,
    client?: S3Client,
  ) {
    this.client =
      client ??
      new S3Client({
        endpoint: env.S3_ENDPOINT,
        region: env.S3_REGION,
        forcePathStyle: env.S3_FORCE_PATH_STYLE,
        credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
      });
  }

  async openArchive(source: RunnerSource, allowLocal: boolean): Promise<Readable> {
    if (source.kind === 'local') return openLocal(source.path, allowLocal);
    const bucket = source.bucket ?? this.env.S3_BUCKET_ARTIFACTS;
    const head = await this.client
      .send(new HeadObjectCommand({ Bucket: bucket, Key: source.key }))
      .catch(() => null);
    if (head === null) throw new SourceError('SOURCE_REFUSED', 'Archive introuvable.');
    if ((head.ContentLength ?? 0) > MAX_ARCHIVE_BYTES) {
      throw new SourceError('SOURCE_TOO_LARGE', 'Archive trop volumineuse.');
    }
    const object = await this.client.send(
      new GetObjectCommand({ Bucket: bucket, Key: source.key }),
    );
    if (!(object.Body instanceof Readable)) {
      throw new SourceError('SOURCE_REFUSED', 'Archive illisible.');
    }
    return object.Body.pipe(limitBytes(MAX_ARCHIVE_BYTES));
  }

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.env.S3_BUCKET_ARTIFACTS,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }
}
