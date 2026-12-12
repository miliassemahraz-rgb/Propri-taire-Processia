/**
 * Scénarios factices de la conception de l'application (WP-29, spécification increment-2 4.1).
 *
 * `app.propose` : renvoie le modèle du pilote écrit à la main (`buildPilotAppModel`, WP-28), décrit
 * comme le ferait l'IA (identifiants temporaires, codes du TO-BE) ; l'écart avec ce que produirait
 * une vraie IA est donc le seul risque d'évaluation. Les codes absents du TO-BE reçu sont ignorés.
 *
 * `app.edit` : reconnaît par expression régulière les consignes types (ajouter, retirer, renommer
 * un champ ou un élément, rendre un champ obligatoire). Une consigne incomplète ou ambiguë produit
 * une question de clarification, jamais une modification.
 */
import type { AppElement, BusinessModel } from '@processia/model';
import { buildPilotAppModel } from './pilot-app.js';
import { pilotMockupScenario } from './pilot-mockup.js';
import type { ScenarioRequest } from './pilot.js';

const DONNEES_RE = /<donnees>\n([\s\S]*?)\n<\/donnees>/;
const BASE = new Set([
  'id',
  'code',
  'kind',
  'fromIds',
  'provenance',
  'fieldProvenance',
  'status',
  'meta',
]);

const canon = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

const dataOf = <T>(req: ScenarioRequest): T | null => {
  const content = req.messages.find((m) => m.role === 'user')?.content ?? '';
  const m = DONNEES_RE.exec(content);
  return m === null ? null : (JSON.parse(m[1] as string) as T);
};

// ------------------------------------------------------------------ app.propose

interface ProposeData {
  scope: string[];
  actors: { code: string }[];
  processes: { code: string; tasks: { code: string }[] }[];
  rules: { code: string }[];
  optimisations: { code: string }[];
  indicators: { code: string }[];
  dataObjects: { code: string }[];
}

/** Remplace récursivement les identifiants du modèle du pilote par leurs identifiants temporaires. */
function retag(value: unknown, map: Map<string, string>): unknown {
  if (typeof value === 'string') return map.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => retag(v, map));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, retag(v, map)]));
  }
  return value;
}

export function pilotAppProposeScenario(req: ScenarioRequest): unknown {
  const data = dataOf<ProposeData>(req);
  if (data === null) throw new Error('app.propose : entrée illisible.');
  // Un TO-BE dont les éléments sont leurs propres codes : les `fromIds` du modèle du pilote
  // redeviennent des codes (les codes absents du TO-BE reçu sont ignorés).
  const codes = [
    ...data.actors.map((a) => a.code),
    ...data.processes.flatMap((p) => [p.code, ...p.tasks.map((t) => t.code)]),
    ...data.rules.map((r) => r.code),
    ...data.optimisations.map((o) => o.code),
    ...data.indicators.map((i) => i.code),
    ...data.dataObjects.map((o) => o.code),
  ];
  const pseudo = {
    missionId: 'pilot',
    version: 1,
    elements: Object.fromEntries(codes.map((c) => [c, { id: c, code: c }])),
  } as unknown as BusinessModel;
  const model = buildPilotAppModel(pseudo, { lenient: true });
  const elements = Object.values(model.elements);
  const tmp = new Map(elements.map((e, i) => [e.id, `tmp:${i + 1}`]));
  return {
    summary: `Modèle de l’application pour ${data.scope.join(', ')} : ${elements.length} éléments (objets, rôles, circuits, règles, droits, écrans, notifications, indicateurs, exceptions, conservation, charte).`,
    elements: elements.map((e: AppElement) => ({
      tmpId: tmp.get(e.id),
      kind: e.kind,
      rationale: e.provenance.rationale ?? `Issu du TO-BE (${e.fromIds.join(', ')})`,
      fromCodes: e.fromIds,
      content: retag(Object.fromEntries(Object.entries(e).filter(([k]) => !BASE.has(k))), tmp),
    })),
  };
}

// ------------------------------------------------------------------ app.edit

interface EditElement {
  code: string;
  kind: string;
  label?: string;
  key?: string;
  fields?: { key: string; label: string; type: string; required: boolean }[];
}
interface EditData {
  instruction: string;
  history: { role: 'user' | 'assistant'; content: string }[];
  elements: EditElement[];
}

interface Plan {
  clarification?: string;
  explanation: string;
  actions: Record<string, unknown>[];
  touched: string[];
}

const HELP =
  'Je sais ajouter, retirer ou rendre obligatoire un champ d’un objet, et renommer un élément. Par exemple : « ajoute un champ Numéro de TVA à l’objet Client du cabinet ».';

const clarify = (question: string): Plan => ({
  clarification: question,
  explanation: 'Aucune modification proposée tant que la consigne n’est pas précisée.',
  actions: [],
  touched: [],
});

const QUOTED = /[«"“]\s*([^»"”]+?)\s*[»"”]/g;
const quoted = (s: string): string[] => [...s.matchAll(QUOTED)].map((m) => (m[1] as string).trim());

const keyOf = (label: string): string =>
  canon(label)
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^([0-9])/, 'c_$1');

const TYPES: [RegExp, string][] = [
  [/\b(?:de type )?date\b/, 'date'],
  [/\bmontant\b/, 'amount'],
  [/\b(?:de type )?(?:nombre|numerique)\b/, 'number'],
];

function plansFor(data: EditData, instruction: string): Plan | null {
  const text = canon(instruction);
  const names = quoted(instruction);
  const entities = data.elements.filter((e) => e.kind === 'app_entity');
  const findEntity = (hint: string | undefined): EditElement | 'ambiguous' | undefined => {
    if (hint === undefined) return undefined;
    const h = canon(hint);
    const exact = entities.filter((e) => canon(e.label ?? '') === h);
    if (exact.length === 1) return exact[0];
    const partial = entities.filter((e) => canon(e.label ?? '').includes(h));
    if (partial.length === 1) return partial[0];
    return partial.length > 1 || exact.length > 1 ? 'ambiguous' : undefined;
  };
  const noEntity = (hint: string | undefined): Plan =>
    clarify(
      hint === undefined
        ? 'À quel objet de l’application faut-il appliquer cette modification ?'
        : `Je ne trouve pas l’objet « ${hint} ». Les objets sont : ${entities.map((e) => `${e.code} « ${e.label} »`).join(', ')}.`,
    );

  // Ajouter un champ : « ajoute un champ « X » à l'objet « Y » ».
  if (/\b(ajoute|ajouter|cree|creer)\b.*\bchamp\b/.test(text)) {
    const [label, entityHint] = names;
    if (label === undefined)
      return clarify('Quel est le nom du champ à ajouter (entre guillemets) ?');
    const entity = findEntity(entityHint);
    if (entity === undefined || entity === 'ambiguous') return noEntity(entityHint);
    const key = keyOf(label);
    if (entity.fields?.some((f) => f.key === key)) {
      return clarify(`Le champ « ${label} » existe déjà dans « ${entity.label} ».`);
    }
    const type = TYPES.find(([re]) => re.test(text))?.[1] ?? 'text';
    const required = /\b(obligatoire|requis)\b/.test(text);
    return {
      explanation: `Ajoute le champ « ${label} » (${required ? 'obligatoire' : 'facultatif'}) à l’objet « ${entity.label} ».`,
      actions: [{ action: 'add_field', target: entity.code, key, label, type, required }],
      touched: [entity.code],
    };
  }
  // Retirer un champ.
  if (/\b(retire|retirer|supprime|supprimer|enleve|enlever)\b.*\bchamp\b/.test(text)) {
    const [label, entityHint] = names;
    if (label === undefined) return clarify('Quel champ faut-il retirer (entre guillemets) ?');
    const entity = findEntity(entityHint);
    if (entity === undefined || entity === 'ambiguous') return noEntity(entityHint);
    const field = entity.fields?.find((f) => canon(f.label) === canon(label));
    if (field === undefined)
      return clarify(`Je ne trouve pas le champ « ${label} » dans « ${entity.label} ».`);
    return {
      explanation: `Retire le champ « ${field.label} » de l’objet « ${entity.label} ».`,
      actions: [{ action: 'remove_field', target: entity.code, fieldKey: field.key }],
      touched: [entity.code],
    };
  }
  // Rendre un champ obligatoire ou facultatif.
  if (/\b(rends|rendre)\b.*\bchamp\b.*\b(obligatoire|facultatif)\b/.test(text)) {
    const [label, entityHint] = names;
    if (label === undefined) return clarify('Quel champ faut-il modifier (entre guillemets) ?');
    const entity = findEntity(entityHint);
    if (entity === undefined || entity === 'ambiguous') return noEntity(entityHint);
    const field = entity.fields?.find((f) => canon(f.label) === canon(label));
    if (field === undefined)
      return clarify(`Je ne trouve pas le champ « ${label} » dans « ${entity.label} ».`);
    const required = /\bobligatoire\b/.test(text);
    return {
      explanation: `Rend le champ « ${field.label} » de l’objet « ${entity.label} » ${required ? 'obligatoire' : 'facultatif'}.`,
      actions: [
        { action: 'update_field', target: entity.code, fieldKey: field.key, patch: { required } },
      ],
      touched: [entity.code],
    };
  }
  // Renommer un élément : « renomme « A » en « B » ».
  if (/\b(renomme|renommer)\b/.test(text)) {
    const [from, to] = names;
    if (from === undefined || to === undefined) {
      return clarify('Quel élément renommer, et quel est son nouveau nom (entre guillemets) ?');
    }
    const matches = data.elements.filter((e) => canon(e.label ?? '') === canon(from));
    if (matches.length === 0) return clarify(`Je ne trouve pas l’élément « ${from} ».`);
    if (matches.length > 1) {
      return clarify(
        `Plusieurs éléments s’appellent « ${from} » : ${matches.map((m) => m.code).join(', ')}. Lequel ?`,
      );
    }
    const [target] = matches as [EditElement];
    return {
      explanation: `Renomme ${target.code} « ${from} » en « ${to} ».`,
      actions: [{ action: 'rename', target: target.code, label: to }],
      touched: [target.code],
    };
  }
  return null;
}

export function pilotAppEditScenario(req: ScenarioRequest): unknown {
  const data = dataOf<EditData>(req);
  if (data === null) return clarify(HELP);
  const alone = plansFor(data, data.instruction);
  const previous = [...data.history].reverse().find((h) => h.role === 'user');
  const last = data.history.at(-1);
  // Une réponse à une question de clarification s'ajoute à la consigne d'origine.
  if (
    previous !== undefined &&
    last?.role === 'assistant' &&
    (alone === null || alone.clarification !== undefined)
  ) {
    const merged = plansFor(
      data,
      `${previous.content.trim().replace(/[.!]+$/, '')} ${data.instruction}`,
    );
    if (merged !== null) return merged;
  }
  return alone ?? clarify(HELP);
}

/** Scénarios factices de la conception de l'application, par nom de pipeline. */
export const PILOT_APP_SCENARIOS: Record<string, (req: ScenarioRequest) => unknown> = {
  'app.propose': pilotAppProposeScenario,
  'app.edit': pilotAppEditScenario,
  mockup: pilotMockupScenario,
};
