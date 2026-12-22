/**
 * Captures des écrans d'une application générée, pour sa documentation (WP-40, ADR 0058).
 *
 *   node apps/api/dist/cli/capture-docs.js --package <paquet extrait> --url <application de recette>
 *        --accounts <comptes.json> --out <APP_DOCS_CAPTURES_DIR> [--enrol]
 *
 * `--package` : dossier où le paquet a été extrait (`tar -xf`), avec `manifest.json`,
 * `model/app-model.json` et `source/`. `--accounts` : `{ "<clé de rôle>": { "email", "password",
 * "totpSecret" } }`, comptes de l'application de recette (données fictives). Les images sont écrites
 * dans `<out>/<mission>/<révision>/<rôle>/` ; reconstruire ensuite le paquet depuis la page « Versions ».
 * Aucun mot de passe n'est affiché. Avec `--enrol`,
 * le secret du double facteur enrôlé est ajouté au fichier des comptes.
 */
import { chmod, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { buildCapturePlan, readAppSurface } from '@processia/appgen';
import { AppModelSchema } from '@processia/model';
import { captureScreens, type CaptureAccount } from '../app-docs/capture.js';
import { captureDirOf } from '../app-docs/captures.js';

async function sourceFiles(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name)) continue;
    const full = join(entry.parentPath, entry.name);
    const path = relative(root, full).split(sep).join('/');
    if (!path.includes('node_modules/')) files.set(path, await readFile(full, 'utf8'));
  }
  return files;
}

const { values } = parseArgs({
  options: {
    package: { type: 'string' },
    url: { type: 'string' },
    accounts: { type: 'string' },
    out: { type: 'string' },
    enrol: { type: 'boolean', default: false },
  },
});
const { package: pkg, url, accounts, out } = values;
if (pkg === undefined || url === undefined || accounts === undefined || out === undefined) {
  process.stderr.write(
    'usage : capture-docs --package <dossier> --url <url> --accounts <json> --out <dossier> [--enrol]\n',
  );
  process.exit(2);
}

const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));
const model = AppModelSchema.parse(await json(join(pkg, 'model/app-model.json')));
const manifest = (await json(join(pkg, 'manifest.json'))) as { model: { revision: string } };
const surface = readAppSurface(await sourceFiles(join(pkg, 'source')), model);
const executablePath = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];
const outDir = captureDirOf(out, model.missionId, manifest.model.revision);
const known = (await json(accounts)) as Record<string, CaptureAccount>;
const before = JSON.stringify(known);
const result = await captureScreens({
  baseUrl: url,
  shots: buildCapturePlan(model, surface),
  accounts: known,
  outDir,
  executablePath,
  allowTotpEnrolment: values.enrol,
});
// Double facteur enrôlé pendant les captures : le fichier des comptes le retient, lisible de vous seul.
if (JSON.stringify(known) !== before) {
  await writeFile(accounts, `${JSON.stringify(known, null, 2)}\n`);
  await chmod(accounts, 0o600);
}
process.stdout.write(`${String(result.captured.length)} capture(s) dans ${outDir}\n`);
for (const miss of result.missed) process.stdout.write(`  ${miss.key} : ${miss.reason}\n`);
