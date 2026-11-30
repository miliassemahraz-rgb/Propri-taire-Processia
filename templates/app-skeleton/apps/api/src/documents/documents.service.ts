import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Readable } from 'node:stream';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { sha256Hex } from '../auth/crypto.js';
import { badRequest, notFound } from '../common/errors.js';
import { loadEnv } from '../config/env.js';
import { CasesService } from '../cases/cases.service.js';
import { DbService } from '../db/db.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { StorageService } from './storage.service.js';

export interface DocumentRow {
  id: string;
  case_id: string;
  name: string;
  version: number;
  mime_type: string;
  size_bytes: string;
  sha256: string;
  created_at: Date;
  uploaded_by_name: string | null;
}

/** Types de pièces acceptés (liste blanche) ; le contenu n'est jamais interprété par le serveur. */
export const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'text/plain',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

// eslint-disable-next-line no-control-regex
const FORBIDDEN_NAME_CHARS = /[\u0000-\u001f\u007f"<>|:*?]/g;

/** Nom de fichier assaini : pas de chemin, pas de caractères de contrôle, longueur bornée. */
export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  return base.replace(FORBIDDEN_NAME_CHARS, '_').trim().slice(0, 180);
}

export function storageKeyOf(caseId: string): string {
  return `cases/${caseId}/${randomUUID()}`;
}

@Injectable()
export class DocumentsService {
  constructor(
    @Inject(DbService) private readonly db: DbService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(CasesService) private readonly cases: CasesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(NotificationsService) private readonly notifications: NotificationsService,
  ) {}

  async list(auth: AuthContext, caseId: string): Promise<DocumentRow[]> {
    await this.cases.get(auth, caseId);
    return this.db.query<DocumentRow>(
      `SELECT d.id, d.case_id, d.name, d.version, d.mime_type, d.size_bytes::text, d.sha256, d.created_at,
              u.display_name AS uploaded_by_name
       FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by
       WHERE d.case_id = $1 ORDER BY d.name, d.version DESC`,
      [caseId],
    );
  }

  /** Dépose un document ; un nom déjà présent dans le dossier crée une nouvelle version. */
  async upload(
    auth: AuthContext,
    caseId: string,
    file: { originalname: string; mimetype: string; buffer: Buffer },
  ): Promise<DocumentRow> {
    const found = await this.cases.get(auth, caseId);
    if (found.status === 'closed') throw badRequest('CASE_CLOSED');
    const name = sanitizeFileName(file.originalname);
    if (name === '') throw badRequest('INVALID_FILE_NAME');
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) throw badRequest('FILE_TYPE_NOT_ALLOWED');
    if (file.buffer.length === 0) throw badRequest('FILE_EMPTY');
    if (file.buffer.length > loadEnv().DOCUMENT_MAX_MB * 1024 * 1024)
      throw badRequest('FILE_TOO_LARGE');

    const key = storageKeyOf(caseId);
    await this.storage.put(key, file.buffer, file.mimetype);
    const row = await this.db.one<{ id: string }>(
      `INSERT INTO documents (case_id, name, version, mime_type, size_bytes, sha256, storage_key, uploaded_by)
       VALUES ($1, $2,
         COALESCE((SELECT max(version) FROM documents WHERE case_id = $1 AND name = $2), 0) + 1,
         $3, $4, $5, $6, $7) RETURNING id`,
      [caseId, name, file.mimetype, file.buffer.length, sha256Hex(file.buffer), key, auth.userId],
    );
    const id = row?.id as string;
    await this.audit.record({
      actorId: auth.userId,
      action: 'document.uploaded',
      entityType: 'document',
      entityId: id,
      caseId,
      details: { size: file.buffer.length },
    });
    for (const user of await this.cases.assignees(caseId)) {
      if (user.id === auth.userId) continue;
      await this.notifications.notify(
        user.id,
        'document_uploaded',
        { reference: found.reference },
        {
          caseId,
          link: `/dossiers/${caseId}`,
          email: {
            template: 'document_uploaded',
            params: {
              reference: found.reference,
              link: `${loadEnv().WEB_PUBLIC_URL}/dossiers/${caseId}`,
            },
          },
        },
      );
    }
    const list = await this.list(auth, caseId);
    return list.find((document) => document.id === id) as DocumentRow;
  }

  /** Flux d'un document, après contrôle d'accès au dossier (404 si invisible). */
  async download(
    auth: AuthContext,
    documentId: string,
  ): Promise<{ stream: Readable; name: string; mimeType: string; size: number }> {
    const row = await this.db.one<{
      case_id: string;
      name: string;
      mime_type: string;
      size_bytes: string;
      storage_key: string;
    }>(
      'SELECT case_id, name, mime_type, size_bytes::text, storage_key FROM documents WHERE id = $1',
      [documentId],
    );
    if (row === undefined) throw notFound();
    await this.cases.get(auth, row.case_id);
    await this.audit.record({
      actorId: auth.userId,
      action: 'document.downloaded',
      entityType: 'document',
      entityId: documentId,
      caseId: row.case_id,
    });
    return {
      stream: await this.storage.get(row.storage_key),
      name: row.name,
      mimeType: row.mime_type,
      size: Number(row.size_bytes),
    };
  }
}
