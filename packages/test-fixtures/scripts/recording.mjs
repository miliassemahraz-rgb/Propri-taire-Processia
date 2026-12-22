#!/usr/bin/env node
/**
 * Générateur reproductible des enregistrements de génération (`generation/<profil>/recording.json`).
 *
 * Source : `generation/<profil>/spec.json` (tâches, descriptions, éléments couverts, opérations),
 * les fichiers `files/**.fixture` (contenu des opérations `write`) et le squelette
 * `templates/app-skeleton` (les opérations `replace` doivent s'y appliquer, tâche après tâche).
 *
 *   node scripts/recording.mjs build   <profil>            écrit recording.json (formaté par Prettier)
 *   node scripts/recording.mjs check   <profil>            échoue si recording.json diffère ou si un fixture est orphelin
 *   node scripts/recording.mjs replay  <profil> <dossier> [--upto T07]
 *                                                           reconstitue l'arbre généré (squelette + tâches)
 *   node scripts/recording.mjs copyback <profil> <dossier> recopie l'arbre modifié vers les fixtures
 *
 * Un profil dont la spec porte `"extends": "<autre profil>"` rejoue d'abord les tâches de celui-ci.
 * Un profil `"kind": "responses"` (WP-40 : `pilot-docs`) enregistre les réponses d'un pipeline qui
 * n'écrit pas de code : `build` et `check` seulement, sans fixture ni rejeu d'arbre.
 * Aucune dépendance autre que Prettier (déjà présent à la racine) ; aucun appel réseau.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  cpSync,
  mkdtempSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SKELETON = join(ROOT, 'templates/app-skeleton');
const GENERATION = join(ROOT, 'packages/test-fixtures/generation');
const SKIP = new Set(['node_modules', '.next', 'dist', '.git']);
/** Fichier déposé par `replay` : seul un dossier qui le porte (ou vide) peut être réécrit. */
const MARKER = '.recording-replay';
/** Produits locaux d'un arbre rejoué qui n'appartiennent à aucun enregistrement. */
const LOCAL = new Set([MARKER, '.env', 'test-results', 'playwright-report', '.turbo']);

const dirOf = (profile) => join(GENERATION, profile);
const readSpec = (profile) => JSON.parse(readFileSync(join(dirOf(profile), 'spec.json'), 'utf8'));
const fixtureOf = (profile, path) => join(dirOf(profile), 'files', `${path}.fixture`);

/** Tâches d'un profil, celles du profil étendu d'abord. */
function allTasks(profile) {
  const spec = readSpec(profile);
  const inherited = spec.extends === undefined ? [] : allTasks(spec.extends).map((t) => ({ ...t }));
  return [...inherited, ...spec.tasks.map((task) => ({ ...task, profile }))];
}

function walk(dir, visit, base = dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, visit, base);
    else visit(full, relative(base, full));
  }
}

/** Écrit l'arbre du squelette, puis applique les tâches (jusqu'à `upto` inclus). */
export function guardDestination(dest) {
  const target = resolve(dest);
  for (const path of [ROOT, process.cwd()].map((p) => resolve(p))) {
    if (path === target || path.startsWith(target + sep) || target === resolve('/')) {
      throw new Error(
        `${target} : dossier refusé (racine du dépôt, dossier courant ou l'un de leurs parents)`,
      );
    }
  }
  if (existsSync(target)) {
    if (!statSync(target).isDirectory()) throw new Error(`${target} n'est pas un dossier`);
    if (readdirSync(target).length > 0 && !existsSync(join(target, MARKER))) {
      throw new Error(
        `${target} : dossier non vide qui ne vient pas d'un rejeu précédent (pas de fichier ${MARKER}) ; choisir un dossier vide ou inexistant`,
      );
    }
  }
}

export function replay(profile, dest, upto) {
  guardDestination(dest);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, MARKER), `rejeu de ${profile}\n`);
  walk(SKELETON, (full, rel) => {
    mkdirSync(dirname(join(dest, rel)), { recursive: true });
    cpSync(full, join(dest, rel));
  });
  for (const task of allTasks(profile)) {
    for (const op of task.ops) {
      const target = join(dest, op.path);
      if (op.op === 'write') {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(fixtureOf(task.profile, op.path), 'utf8'));
      } else if (op.op === 'replace') {
        const source = readFileSync(target, 'utf8');
        const count = source.split(op.search).length - 1;
        if (count !== 1) {
          throw new Error(
            `${task.key} ${op.path} : la recherche apparaît ${count} fois (1 attendue) : ${op.search.slice(0, 60)}`,
          );
        }
        writeFileSync(
          target,
          source.replace(op.search, () => op.replacement),
        );
      } else if (op.op === 'delete') {
        rmSync(target, { force: true });
      }
    }
    if (task.key === upto) break;
  }
}

/** Fichiers `write` de la spec (chemin publié → fixture). */
function writes(profile) {
  const out = new Map();
  for (const task of readSpec(profile).tasks)
    for (const op of task.ops) if (op.op === 'write') out.set(op.path, fixtureOf(profile, op.path));
  return out;
}

function recordingOf(profile) {
  const spec = readSpec(profile);
  const plan = [];
  const tasks = {};
  for (const task of spec.tasks) {
    const seen = new Set();
    const files = [];
    for (const op of task.ops) {
      if (seen.has(op.path)) continue;
      seen.add(op.path);
      files.push({ path: op.path, action: op.action ?? (op.op === 'write' ? 'create' : 'modify') });
    }
    const tests = task.ops
      .filter((op) => op.op === 'write' && /\.(test|spec)\./.test(op.path))
      .map((op) => op.path);
    plan.push({
      key: task.key,
      title: task.title,
      description: task.description,
      covers: task.covers,
      files,
      readFiles: task.readFiles ?? ['CONVENTIONS.md'],
      tests,
    });
    tasks[task.key] = {
      summary: task.summary ?? `${task.title}.`,
      changes: task.ops.map((op) => {
        if (op.op === 'write')
          return { op: 'write', path: op.path, contentFile: `files/${op.path}.fixture` };
        if (op.op === 'replace')
          return { op: 'replace', path: op.path, search: op.search, replacement: op.replacement };
        return { op: 'delete', path: op.path };
      }),
    };
  }
  return {
    description: spec.description,
    plan: { summary: spec.summary, tasks: plan },
    tasks,
    fixes: spec.fixes ?? [],
  };
}

const isResponses = (profile) => readSpec(profile).kind === 'responses';

/** Profil de réponses : la spec est la source, l'enregistrement en est la forme canonique. */
function responsesOf(profile) {
  const { pipeline, description, responses } = readSpec(profile);
  const texts = [];
  const collect = (value) => {
    if (typeof value === 'string') texts.push(value);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect);
    else throw new Error(`${profile} : réponse qui n'est ni un texte ni un objet`);
  };
  if (typeof pipeline !== 'string' || responses === undefined) {
    throw new Error(`${profile} : « pipeline » et « responses » sont requis`);
  }
  collect(responses);
  if (texts.some((text) => text.trim() === '')) throw new Error(`${profile} : réponse vide`);
  return { pipeline, description, responses };
}

async function formatted(profile) {
  const file = join(dirOf(profile), 'recording.json');
  const options = (await prettier.resolveConfig(file)) ?? {};
  const recording = isResponses(profile) ? responsesOf(profile) : recordingOf(profile);
  return prettier.format(JSON.stringify(recording, null, 2), {
    ...options,
    parser: 'json',
  });
}

/** Les opérations `replace` doivent s'appliquer au squelette et aux tâches précédentes. */
function verify(profile) {
  const scratch = join(
    mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'recording-verify-')),
    'tree',
  );
  try {
    replay(profile, scratch);
  } finally {
    rmSync(dirname(scratch), { recursive: true, force: true });
  }
}

function orphans(profile) {
  const used = new Set([...writes(profile).values()]);
  const found = [];
  const files = join(dirOf(profile), 'files');
  if (existsSync(files))
    walk(files, (full) => {
      if (!used.has(full)) found.push(full);
    });
  const missing = [...used].filter((path) => !existsSync(path));
  return { orphans: found, missing };
}

async function main() {
  const [command, profile, dest, ...rest] = process.argv.slice(2);
  if (command === undefined || profile === undefined) {
    console.error('usage : recording.mjs build|check|replay|copyback <profil> [dossier]');
    process.exit(2);
  }
  if (isResponses(profile) && command !== 'build' && command !== 'check') {
    console.error(`${profile} : profil de réponses, seules « build » et « check » s'appliquent`);
    process.exit(2);
  }
  if (command === 'build' || command === 'check') {
    const { orphans: extra, missing } = isResponses(profile)
      ? { orphans: [], missing: [] }
      : orphans(profile);
    if (missing.length > 0 || extra.length > 0) {
      console.error(
        `fixtures manquants : ${missing.join(', ') || 'aucun'} ; orphelins : ${extra.join(', ') || 'aucun'}`,
      );
      process.exit(1);
    }
    if (!isResponses(profile)) verify(profile);
    const next = await formatted(profile);
    const file = join(dirOf(profile), 'recording.json');
    if (command === 'build') {
      writeFileSync(file, next);
      console.info(`${file} écrit`);
    } else if (!existsSync(file) || readFileSync(file, 'utf8') !== next) {
      console.error('recording.json diffère de la spec : relancer `build`');
      process.exit(1);
    } else console.info('recording.json à jour');
  } else if (command === 'replay') {
    const upto = rest[rest.indexOf('--upto') + 1];
    replay(profile, dest, rest.includes('--upto') ? upto : undefined);
    console.info(`arbre écrit dans ${dest}`);
  } else if (command === 'copyback') {
    // Compare l'arbre entier à un rejeu frais : tout fichier modifié doit avoir un fixture ici.
    const fresh = join(
      mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'recording-copyback-')),
      'tree',
    );
    try {
      replay(profile, fresh);
      const own = writes(profile);
      const differs = [];
      walk(dest, (full, rel) => {
        if (rel.split(sep).some((part) => LOCAL.has(part))) return;
        const reference = join(fresh, rel);
        if (
          !existsSync(reference) ||
          readFileSync(reference, 'utf8') !== readFileSync(full, 'utf8')
        )
          differs.push(rel.split(sep).join('/'));
      });
      const orphan = differs.filter((rel) => !own.has(rel));
      if (orphan.length > 0) {
        console.error(
          `Fichiers modifiés sans fixture dans le profil ${profile} (hérités du profil étendu, du squelette, d'une opération replace, ou nouveaux) :\n  ${orphan.join('\n  ')}\nAjouter une opération \`write\` à une tâche de la spec, ou annuler la modification. Rien n'a été copié.`,
        );
        process.exit(1);
      }
      for (const rel of differs) writeFileSync(own.get(rel), readFileSync(join(dest, rel), 'utf8'));
      console.info(`${differs.length} fixture(s) mis à jour`);
    } finally {
      rmSync(dirname(fresh), { recursive: true, force: true });
    }
  } else {
    console.error(`commande inconnue : ${command}`);
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
