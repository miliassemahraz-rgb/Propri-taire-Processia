/**
 * Jeu de données des captures de la documentation, pour l'application pilote (WP-40) :
 *
 *   node packages/test-fixtures/scripts/documentation-data.mjs --url <application de recette>
 *        --accounts <comptes.json> [--admin-email <courriel>] [--admin-password <mot de passe>]
 *        [--allow-remote]
 *
 * À lancer sur une application **neuve** (migrée, administrateur créé au démarrage, sans autre
 * donnée) : il crée par l'API un compte par rôle, trois entreprises fictives et, pour chaque objet,
 * au moins un enregistrement visible par chaque rôle, puis écrit les comptes pour `capture-docs`.
 * Noms et montants sont fixes ; courriels en `@exemple.test`. Jamais de donnée réelle, jamais de
 * production : hors machine locale, `--allow-remote` est exigé.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { chmod, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const USERS = [
  { role: 'expert_comptable', name: 'Élise Martin', email: 'elise.martin@exemple.test' },
  { role: 'chef_de_mission', name: 'Karim Benali', email: 'karim.benali@exemple.test' },
  { role: 'collaborateur_comptable', name: 'Julie Moreau', email: 'julie.moreau@exemple.test' },
  { role: 'assistant_administratif', name: 'Nadia Petit', email: 'nadia.petit@exemple.test' },
  { role: 'client', name: 'Paul Durand', email: 'paul.durand@exemple.test' },
];

export const CLIENTS = [
  {
    name: 'Boulangerie des Tilleuls',
    contact: 'Paul Durand',
    email: 'paul.durand@exemple.test',
    siren: '000000018',
  },
  {
    name: 'Menuiserie Bellevue',
    contact: 'Claire Fontaine',
    email: 'claire.fontaine@exemple.test',
    siren: '000000026',
  },
  {
    name: 'Atelier du Canal',
    contact: 'Marc Lefèvre',
    email: 'marc.lefevre@exemple.test',
    siren: '000000034',
  },
];

export function assertLocal(url, allowRemote) {
  const { hostname } = new URL(url);
  if (!allowRemote && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
    throw new Error('Application non locale : ajouter --allow-remote pour une recette distante.');
  }
}

function totp(secret) {
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of secret) {
    value = ((value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char)) & 0xffffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Session par l'API ; le secret du double facteur, enrôlé au besoin, est retenu dans le compte. */
async function signIn(base, account) {
  const jar = new Map();
  let csrf = '';
  const call = async (path, body, method = 'POST') => {
    const multipart = body instanceof FormData;
    const response = await fetch(new URL(`/api${path}`, base), {
      method,
      headers: {
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(csrf === '' ? {} : { 'x-csrf-token': csrf }),
        ...(multipart ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: multipart ? body : JSON.stringify(body) }),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const at = pair.indexOf('=');
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const answer = await response.json().catch(() => ({}));
    // Le chemin et le code seulement : jamais le corps envoyé.
    if (!response.ok) {
      throw new Error(`${method} ${path} : ${response.status} ${answer.code ?? ''}`);
    }
    if (answer.csrfToken) csrf = answer.csrfToken;
    return answer;
  };
  const first = await call('/auth/login', { email: account.email, password: account.password });
  if (first.stage === 'totp_enrol') {
    account.totpSecret = (await call('/auth/totp/enrol', {})).secret;
    await call('/auth/totp/enrol/confirm', { code: totp(account.totpSecret) });
  } else if (first.stage === 'totp_verify') {
    await call('/auth/totp/verify', { code: totp(account.totpSecret) });
  }
  return call;
}

function pdf(text) {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >> endobj\n4 0 obj << /Length 40 >> stream\nBT /F1 12 Tf 72 720 Td (${text}) Tj ET\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
    'latin1',
  );
}

const PIECES = [
  ['facture', 'facture-fournisseur.pdf'],
  ['releve_bancaire', 'releve-bancaire.pdf'],
  ['justificatif', 'justificatif-de-frais.pdf'],
];

export async function seedDocumentationData({ url, admin }) {
  const accounts = { administrateur: { ...admin } };
  const administrator = await signIn(url, accounts.administrateur);
  const ids = {};
  for (const user of USERS) {
    const password = `Doc-${randomBytes(12).toString('base64url')}-2026`;
    const created = await administrator('/users', {
      email: user.email,
      displayName: user.name,
      kind: user.role === 'client' ? 'external' : 'internal',
      roles: [user.role],
      password,
    });
    ids[user.role] = created.user?.id ?? created.id;
    accounts[user.role] = { email: user.email, password };
  }
  const as = {};
  for (const user of USERS) as[user.role] = await signIn(url, accounts[user.role]);
  const chef = as.chef_de_mission;
  const assistant = as.assistant_administratif;
  const collab = as.collaborateur_comptable;

  const clients = [];
  for (const client of CLIENTS) {
    const created = await chef('/clients', {
      raison_sociale: client.name,
      siren: client.siren,
      contact_nom: client.contact,
      contact_courriel: client.email,
    });
    clients.push(created.id);
  }
  await chef(`/clients/${clients[0]}`, { portal_user_id: ids.client }, 'PATCH');

  const files = [];
  for (const client of clients) {
    const detail = await chef('/client-files', {
      client,
      exercice: 2026,
      periodicite: 'annuelle',
      chef_mission: ids.chef_de_mission,
      date_echeance: '2027-03-31',
    });
    const id = detail.file.id;
    await chef(`/client-files/${id}`, { collaborateur: ids.collaborateur_comptable }, 'PATCH');
    await chef(`/client-files/${id}/transitions/affecter`, {
      assistantId: ids.assistant_administratif,
    });
    files.push(id);
  }
  // Relances (pendant la collecte) : une envoyée sur chaque dossier, visible de son client.
  for (const [index, id] of files.entries()) {
    const { reminder } = await assistant('/reminders', {
      dossier: id,
      canal: 'courriel',
      destinataire_courriel: CLIENTS[index].email,
      motif: 'Relevés bancaires du dernier trimestre',
      date_limite_reponse: '2027-02-15',
    });
    await assistant(`/reminders/${reminder.id}/transitions/envoyer`, {});
  }
  // Le dossier du client du portail et le deuxième sont complets ; le troisième attend ses pièces.
  for (const id of files.slice(0, 2)) {
    for (const [type, name] of PIECES) {
      const form = new FormData();
      form.set('dossier', id);
      form.set('type_piece', type);
      form.set('date_piece', '2027-01-15');
      form.set('file', new Blob([pdf(name)], { type: 'application/pdf' }), name);
      await assistant('/pieces', form);
    }
    await assistant(`/client-files/${id}/transitions/completer_collecte`, {});
  }
  // Production en cours : écritures, dont deux écarts qui ouvrent des anomalies.
  await collab('/ecritures/import', {
    dossier: files[0],
    csv: [
      'journal;libelle;montant;date_ecriture;statut_rapprochement',
      'banque;Virement client à justifier;250,00;2027-01-10;ecart',
      'banque;Loyer du local;1200,00;2027-01-11;ecart',
      'achats;Farine et levure;480,00;2027-01-12;rapprochee',
      'ventes;Recettes de la semaine;2120,00;2027-01-13;rapprochee',
    ].join('\n'),
  });
  // Deuxième dossier : produit, révisé, au contrôle qualité.
  await collab(`/client-files/${files[1]}/transitions/terminer_production`, {});
  await chef(`/client-files/${files[1]}/transitions/valider_revision`, {});
  const { controle } = await chef('/controles', {
    dossier: files[1],
    resultat: 'conforme',
    remarques: 'Dossier complet',
  });
  await chef(`/ged/controles/${controle.id}/report`, {});
  return accounts;
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: 'string' },
      accounts: { type: 'string' },
      // Administrateur d'amorçage de l'application neuve (valeurs de développement du squelette).
      'admin-email': { type: 'string', default: 'admin@application.local' },
      'admin-password': { type: 'string', default: 'Motdepasse-de-dev-2026' },
      'allow-remote': { type: 'boolean', default: false },
    },
  });
  if (values.url === undefined || values.accounts === undefined) {
    process.stderr.write('usage : documentation-data.mjs --url <url> --accounts <json>\n');
    process.exit(2);
  }
  assertLocal(values.url, values['allow-remote']);
  const accounts = await seedDocumentationData({
    url: values.url,
    admin: { email: values['admin-email'], password: values['admin-password'] },
  });
  await writeFile(values.accounts, `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
  await chmod(values.accounts, 0o600);
  process.stdout.write('Jeu de données créé ; comptes écrits.\n');
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
