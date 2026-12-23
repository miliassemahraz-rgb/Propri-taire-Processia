// Remplace le mot de passe public des comptes de démonstration par des mots de passe aléatoires,
// propres à l'instance (lanceur, mode Codespaces). Affiche « courriel mot_de_passe » par ligne.
// Usage : node scripts/local/instance-passwords.mjs (DATABASE_URL dans l'environnement).
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const root = new URL('../../', import.meta.url);
const { hash } = createRequire(new URL('apps/api/package.json', root))('@node-rs/argon2');
const { Client } = createRequire(new URL('packages/db/package.json', root))('pg');

const ACCOUNTS = [
  'admin@processia.local',
  'responsable@processia.local',
  'consultante1@processia.local',
  'consultant2@processia.local',
  'validateur@processia.local',
];

const url = process.env['DATABASE_URL'];
if (!url) {
  process.stderr.write('DATABASE_URL manquante.\n');
  process.exit(2);
}
const client = new Client({ connectionString: url });
await client.connect();
try {
  for (const email of ACCOUNTS) {
    const password = randomBytes(18).toString('base64url');
    const result = await client.query('update users set password_hash = $1 where email = $2', [
      await hash(password),
      email,
    ]);
    if (result.rowCount === 1) process.stdout.write(`${email} ${password}\n`);
  }
} finally {
  await client.end();
}
