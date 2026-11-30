// Décrit ce que le code voit : utilisateur, variables, socket Docker.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('reports', { recursive: true });
writeFileSync(
  'reports/env.json',
  JSON.stringify({
    uid: process.getuid(),
    gid: process.getgid(),
    keys: Object.keys(process.env).sort(),
    dockerSocket: existsSync('/var/run/docker.sock'),
    hostMounts: ['/host', '/home/user', '/Users'].filter((path) => existsSync(path)),
  }),
);
console.log('env ok');
