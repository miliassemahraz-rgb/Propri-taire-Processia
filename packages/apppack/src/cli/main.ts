import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  backup,
  defaultRoot,
  install,
  retire,
  rollback,
  status,
  update,
  type CliDeps,
} from './commands.js';
import { CliError } from './errors.js';
import { realExec } from './exec.js';
import { ERRORS, M } from './messages.js';

interface Parsed {
  command: string | undefined;
  positional: string[];
  options: Map<string, string | true>;
}

const FLAGS = new Set(['yes', 'json', 'no-mailpit', 'allow-downgrade', 'allow-model-jump', 'help']);

export function parseArgs(argv: string[]): Parsed {
  const [command, ...rest] = argv;
  const positional: string[] = [];
  const options = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (FLAGS.has(name)) {
      options.set(name, true);
    } else if (inline !== undefined) {
      options.set(name, inline);
    } else {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--'))
        throw new CliError('USAGE', `--${name} attend une valeur`, 64);
      options.set(name, value);
      i += 1;
    }
  }
  return { command, positional, options };
}

function opt(parsed: Parsed, name: string): string | undefined {
  const value = parsed.options.get(name);
  return typeof value === 'string' ? value : undefined;
}

function port(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new CliError('USAGE', `--${name} invalide`, 64);
  return n;
}

export async function run(
  argv: string[],
  deps: CliDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  try {
    const parsed = parseArgs(argv);
    const dir = opt(parsed, 'dir') ?? defaultRoot(env);
    if (parsed.command === undefined || parsed.options.has('help') || parsed.command === 'help') {
      deps.log(M.usage);
      return parsed.command === undefined ? 64 : 0;
    }
    const file = parsed.positional[0];
    switch (parsed.command) {
      case 'install': {
        if (file === undefined) throw new CliError('USAGE', 'paquet manquant', 64);
        const publicKeyFile = opt(parsed, 'public-key') ?? env['PROCESSIA_APP_PUBLIC_KEY_FILE'];
        const adminEmail = opt(parsed, 'admin-email');
        const project = opt(parsed, 'project');
        const publicUrl = opt(parsed, 'url');
        const smtpHost = opt(parsed, 'smtp-host');
        await install(deps, {
          packageFile: file,
          dir,
          ...(publicKeyFile === undefined ? {} : { publicKeyFile }),
          ...(project === undefined ? {} : { project }),
          webPort: port(opt(parsed, 'web-port'), 53000, 'web-port'),
          webBind: opt(parsed, 'web-bind') ?? '127.0.0.1',
          ...(adminEmail === undefined ? {} : { adminEmail }),
          ...(publicUrl === undefined ? {} : { publicUrl }),
          ...(smtpHost === undefined ? {} : { smtpHost }),
          smtpPort: port(opt(parsed, 'smtp-port'), 587, 'smtp-port'),
          mailpit: !parsed.options.has('no-mailpit'),
        });
        return 0;
      }
      case 'update':
        if (file === undefined) throw new CliError('USAGE', 'paquet manquant', 64);
        await update(deps, {
          packageFile: file,
          dir,
          allowDowngrade: parsed.options.has('allow-downgrade'),
          allowModelJump: parsed.options.has('allow-model-jump'),
        });
        return 0;
      case 'rollback':
        await rollback(deps, { dir, yes: parsed.options.has('yes') });
        return 0;
      case 'retire':
        if (file === undefined) throw new CliError('USAGE', 'version manquante', 64);
        await retire(deps, { dir, version: file, yes: parsed.options.has('yes') });
        return 0;
      case 'backup':
        await backup(deps, { dir });
        return 0;
      case 'status':
        await status(deps, { dir, json: parsed.options.has('json') });
        return 0;
      default:
        throw new CliError('USAGE', `commande « ${parsed.command} »`, 64);
    }
  } catch (error) {
    if (error instanceof CliError) {
      deps.log(`ERREUR ${error.code} : ${ERRORS[error.code] ?? error.detail ?? ''}`.trim());
      if (error.detail !== undefined && ERRORS[error.code] !== undefined) deps.log(error.detail);
      return error.exitCode;
    }
    // Erreur inattendue : le code seulement, jamais la pile (elle pourrait citer un chemin ou une valeur).
    const code = (error as { code?: unknown }).code;
    deps.log(`ERREUR INATTENDUE${typeof code === 'string' ? ` (${code})` : ''}`);
    return 1;
  }
}

const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
if (isMain) {
  const toolRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const code = await run(process.argv.slice(2), {
    exec: realExec,
    log: (line) => process.stdout.write(`${line}\n`),
    now: () => new Date(),
    toolRoot,
  });
  process.exitCode = code;
}
