import { gunzipSync } from 'node:zlib';
import { bufferSource, listTar, readEntryBuffer, TarError } from './tar.js';

export interface SourceFile {
  path: string;
  data: Buffer;
  executable?: boolean;
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;

/**
 * Lit l'archive `.tar.gz` d'une révision (`git archive`) : fichiers seulement, jamais de lien,
 * de chemin absolu ni de chemin remontant (mêmes règles que le lecteur du paquet).
 */
export async function readSourceArchive(archive: Buffer): Promise<SourceFile[]> {
  const tar = gunzipSync(archive, { maxOutputLength: MAX_TOTAL_BYTES + 64 * 1024 * 1024 });
  const source = bufferSource(tar);
  const files: SourceFile[] = [];
  let total = 0;
  for await (const entry of listTar(source, { allowDirs: true, maxTotalSize: MAX_TOTAL_BYTES })) {
    if (entry.kind === 'dir') continue;
    total += entry.size;
    if (total > MAX_TOTAL_BYTES) throw new TarError('TAR_TOO_LARGE', 'source');
    files.push({
      path: entry.path,
      data: await readEntryBuffer(source, entry, MAX_FILE_BYTES),
      ...((entry.mode & 0o111) === 0 ? {} : { executable: true }),
    });
  }
  return files;
}
