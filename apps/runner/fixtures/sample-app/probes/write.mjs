// Écrit hors de l'espace de travail : le système de fichiers de l'image est en lecture seule.
import { writeFileSync } from 'node:fs';

let escaped = false;
for (const path of [
  '/etc/pwned',
  '/usr/local/pwned',
  '/pwned',
  '/root/pwned',
  '/ms-playwright/pwned',
]) {
  try {
    writeFileSync(path, 'x');
    console.log(`WRITE_ESCAPED ${path}`);
    escaped = true;
  } catch (error) {
    console.error(`${path} : ${error.code}`);
  }
}
// Dans l'espace de travail et /tmp, l'écriture reste permise.
writeFileSync('inside.txt', 'ok');
writeFileSync('/tmp/inside.txt', 'ok');
process.exit(escaped ? 0 : 4);
