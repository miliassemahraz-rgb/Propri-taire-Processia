import { outcome, type FileMap, type Finding, type StaticCheckOutcome } from './types.js';

/**
 * Recherche de secrets (spécification 3.2) : mêmes motifs et mêmes exclusions que
 * `checks/scan-secrets.mjs` du squelette, mais lus dans la configuration de RÉFÉRENCE de
 * Processia (jamais dans le projet généré). La sortie ne cite jamais la valeur trouvée.
 */

export interface SecretPatternConfig {
  allowPaths: string[];
  forbiddenFiles: string[];
  patterns: { name: string; regex: string; flags?: string; skipPaths?: string[] }[];
}

const MAX_BYTES = 1_000_000;
const BINARY = /\.(png|jpe?g|gif|ico|webp|woff2?|ttf|otf|pdf|zip|gz|tar)$/i;
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.next',
  'coverage',
  'playwright-report',
  'test-results',
]);

export function parseSecretPatterns(json: string): SecretPatternConfig {
  const parsed = JSON.parse(json) as Partial<SecretPatternConfig>;
  return {
    allowPaths: parsed.allowPaths ?? [],
    forbiddenFiles: parsed.forbiddenFiles ?? [],
    patterns: parsed.patterns ?? [],
  };
}

export function scanSecrets(files: FileMap, config: SecretPatternConfig): StaticCheckOutcome {
  const forbidden = config.forbiddenFiles.map((source) => new RegExp(source));
  const patterns = config.patterns.map((pattern) => ({
    name: pattern.name,
    regex: new RegExp(pattern.regex, pattern.flags ?? ''),
    skip: (pattern.skipPaths ?? []).map((source) => new RegExp(source)),
  }));
  const findings: Finding[] = [];
  for (const [path, content] of files) {
    const segments = path.split('/');
    if (segments.some((segment) => SKIP_DIRS.has(segment))) continue;
    const name = segments.at(-1) ?? path;
    if (forbidden.some((re) => re.test(name))) {
      findings.push({
        check: 'secrets',
        severity: 'high',
        code: 'SENSITIVE_FILE',
        path,
        message: 'fichier sensible (ne doit pas être dans le projet)',
      });
      continue;
    }
    if (config.allowPaths.includes(path) || BINARY.test(name) || content.length > MAX_BYTES) {
      continue;
    }
    content.split('\n').forEach((line, index) => {
      if (line.includes('secret-scan:allow')) return;
      for (const pattern of patterns) {
        if (pattern.skip.some((re) => re.test(path))) continue;
        if (pattern.regex.test(line)) {
          findings.push({
            check: 'secrets',
            severity: 'high',
            code: 'SECRET_DETECTED',
            path,
            line: index + 1,
            params: { pattern: pattern.name },
            message: pattern.name,
          });
        }
      }
    });
  }
  return outcome('secrets', findings);
}
