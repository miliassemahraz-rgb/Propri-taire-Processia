// Contrôle « audit des dépendances » (spécification 3.2) : `pnpm audit`, gravité haute ou critique
// bloquante. Si le registre d'audit est injoignable (bac à sable sans réseau), le contrôle échoue
// (code 2), sauf avec --allow-unavailable (poste de développement hors ligne uniquement).
import { spawnSync } from 'node:child_process';

const allowUnavailable = process.argv.includes('--allow-unavailable');
const result = spawnSync('pnpm', ['audit', '--audit-level', 'high'], { encoding: 'utf8' });
const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;

if (result.status === 0) {
  console.log('Audit des dépendances : aucune vulnérabilité de gravité haute ou critique.');
  process.exit(0);
}
const found = /\d+ vulnerabilities found|Severity:/i.test(output);
if (!found) {
  console.error('Audit des dépendances : registre d’audit injoignable ou réponse invalide.');
  console.error(output.split('\n').slice(0, 8).join('\n'));
  process.exit(allowUnavailable ? 0 : 2);
}
console.error(output);
console.error('Audit des dépendances : échec (gravité haute ou critique).');
process.exit(1);
