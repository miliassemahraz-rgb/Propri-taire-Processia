import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface RecordingScript {
  guardDestination(dest: string): void;
}

const script = (await import(
  new URL('../scripts/recording.mjs', import.meta.url).href
)) as RecordingScript;

describe('générateur d’enregistrements : garde-fou de `replay`', () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));

  it('refuse la racine du dépôt, le dossier courant et leurs parents', () => {
    expect(() => script.guardDestination(root)).toThrow(/refusé/);
    expect(() => script.guardDestination(dirname(root))).toThrow(/refusé/);
    expect(() => script.guardDestination(process.cwd())).toThrow(/refusé/);
    expect(() => script.guardDestination('/')).toThrow(/refusé/);
  });

  it('refuse un dossier non vide sans marqueur, accepte un dossier vide ou marqué', () => {
    const base = mkdtempSync(join(tmpdir(), 'recording-guard-'));
    try {
      const full = join(base, 'full');
      mkdirSync(full);
      writeFileSync(join(full, 'a.txt'), 'a');
      expect(() => script.guardDestination(full)).toThrow(/non vide/);
      writeFileSync(join(full, '.recording-replay'), '');
      expect(() => script.guardDestination(full)).not.toThrow();
      expect(() => script.guardDestination(join(base, 'absent'))).not.toThrow();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
