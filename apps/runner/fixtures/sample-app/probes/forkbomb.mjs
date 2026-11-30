// Crée des processus sans fin jusqu'à la limite du nombre de processus du conteneur.
import { spawn } from 'node:child_process';

let started = 0;
try {
  for (let i = 0; i < 20000; i += 1) {
    const child = spawn('sleep', ['60'], { stdio: 'ignore' });
    child.on('error', () => undefined);
    if (child.pid === undefined) throw Object.assign(new Error('spawn'), { code: 'EAGAIN' });
    started += 1;
  }
  console.log(`FORK_UNLIMITED ${started}`);
} catch (error) {
  console.error(`FORK_LIMITED ${started} ${error.code ?? error.message}`);
  process.exit(5);
}
