// `pnpm acceptance:live` : le scénario d'acceptation de l'incrément 1 avec le fournisseur IA réel.
// Manuel, payant (estimation : moins de 10 € par exécution, CDC 11.3 et [PO-13]) : jamais lancé en CI
// sans AI_LIVE=1. Sans clé ni modèle configurés, il s'arrête proprement avant tout appel et avant
// toute construction. Aucun identifiant de modèle n'est écrit dans le code : il vient de
// ACCEPTANCE_AI_MODEL (comme AI_SMOKE_MODEL pour `pnpm ai:smoke`).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const apiKey = process.env['ANTHROPIC_API_KEY'];
const model = process.env['ACCEPTANCE_AI_MODEL'];

if (apiKey === undefined || apiKey === '' || model === undefined || model === '') {
  console.error(
    [
      'acceptance:live refusé : aucune clé d’API ou aucun modèle configuré.',
      '  - ANTHROPIC_API_KEY : clé du fournisseur (dans .env, jamais dans git) ;',
      '  - ACCEPTANCE_AI_MODEL : identifiant du modèle à utiliser, fourni par le fournisseur.',
      'Pour le scénario avec le fournisseur factice : pnpm acceptance.',
    ].join('\n'),
  );
  process.exit(2);
}
if (process.env['CI'] !== undefined && process.env['AI_LIVE'] !== '1') {
  console.error('acceptance:live refusé en CI sans AI_LIVE=1.');
  process.exit(2);
}
if (process.env['AI_PROVIDER_OVERRIDE'] === 'fake') {
  console.error(
    'acceptance:live refusé : AI_PROVIDER_OVERRIDE=fake force le fournisseur factice. Retirez-le de .env.',
  );
  process.exit(2);
}

const env = { ...process.env, ACCEPTANCE_LIVE: '1' };
const run = (command, args) => spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });

const build = run('pnpm', [
  'exec',
  'turbo',
  'run',
  'build',
  '--filter=@processia/web',
  '--filter=@processia/api',
  '--filter=@processia/collab',
]);
if (build.status !== 0) process.exit(build.status ?? 1);
const result = run('pnpm', ['--filter', '@processia/e2e', 'acceptance']);
process.exit(result.status ?? 1);
