/**
 * Scénarios factices du pilote pour `optimisation.propose` et `gain.parameters` (WP-22) : pour
 * chaque macroprocessus, des optimisations scriptées à partir des constats confirmés reçus. Une
 * optimisation par type de constat (au plus huit), chacune avec des modifications de l'AS-IS
 * (codes de l'entrée), des capacités du catalogue du moteur, un effort justifié et, quand
 * plusieurs optimisations d'un même macroprocessus se suivent, une chaîne de dépendances
 * (dépôt des pièces, puis relance, puis escalade). Deux optimisations qui visent la même tâche se
 * déclarent dépendantes : le scénario ne produit jamais de conflit.
 */
import type { ScenarioRequest } from './pilot.js';

const DONNEES_RE = /<donnees>\n([\s\S]*?)\n<\/donnees>/;

interface Activity {
  code: string;
  label: string;
  level: string;
  parent: string;
  actor?: string;
}
interface FindingInput {
  code: string;
  type: string;
  family: string;
  label: string;
  evidence: string;
  severity: number;
  locations: string[];
}
interface OptimisationData {
  macro: { code: string; label: string };
  activities: Activity[];
  decisions: { code: string; container: string }[];
  informationFlows: { code: string; activity?: string }[];
  indicators: { code: string; measure: string; value: string; unit: string }[];
  findings: FindingInput[];
  actors: { label: string; category: string }[];
  existing: { code: string; label: string; findings: string[] }[];
}

const parse = <T>(req: ScenarioRequest): T | null => {
  const content = req.messages.find((m) => m.role === 'user')?.content ?? '';
  const m = DONNEES_RE.exec(content);
  return m === null ? null : (JSON.parse(m[1] as string) as T);
};

type Action = Record<string, unknown>;

interface Template {
  label: string;
  description: string;
  automationType:
    'rules_notifications' | 'documents' | 'integration' | 'ai_agent' | 'organisational';
  capabilities: string[];
  drivers: string[];
  justification: string;
  rationale: string;
  /** Modifications, à partir de la tâche visée. */
  changes: (task: Activity, data: OptimisationData) => Action[];
}

const exception = (
  task: Activity,
  label: string,
  circuit: 'reminder' | 'escalation' | 'deadline' | 'alert',
  description: string,
): Action => ({
  action: 'add_exception',
  target: task.code,
  label,
  text: description,
  circuit,
  circuitDescription: description,
});

const TEMPLATES: Record<string, Template> = {
  paper_or_email_transfer: {
    label: 'Espace de dépôt des pièces pour le client',
    description:
      'Le client dépose ses pièces dans un espace dédié, au lieu de les envoyer par courriel ou papier.',
    automationType: 'documents',
    capabilities: ['state_change'],
    drivers: ['engine_configuration', 'integration'],
    justification:
      'Paramétrage du moteur et ouverture d’un espace client : une intégration légère, sans développement.',
    rationale:
      'Les pièces arrivent par courriel ou papier, sans suivi : un dépôt centralisé les trace dès leur arrivée.',
    changes: (task) => [
      {
        action: 'insert_task',
        label: 'Déposer les pièces dans l’espace client',
        description: 'Le client dépose ses pièces ; le dossier passe à l’état « pièces reçues ».',
        anchor: task.code,
        placement: 'after',
        execution: 'automatic',
      },
    ],
  },
  waiting_time: {
    label: 'Relance automatique des pièces manquantes',
    description: 'Le moteur relance le client tant que des pièces manquent, selon un calendrier.',
    automationType: 'rules_notifications',
    capabilities: ['reminder', 'deadline_alert'],
    drivers: ['engine_configuration'],
    justification: 'Une règle de relance et une échéance : du paramétrage du moteur.',
    rationale:
      'Le dossier attend la réponse du client sans échéance suivie : une relance automatique réduit le délai de collecte.',
    changes: (task) => [
      exception(
        task,
        'Relance automatique',
        'reminder',
        'Relancer automatiquement le client tant que des pièces manquent.',
      ),
    ],
  },
  repetitive_task: {
    label: 'Escalade des dossiers sans réponse',
    description: 'Après trois relances sans réponse, le dossier remonte au chef de mission.',
    automationType: 'rules_notifications',
    capabilities: ['escalation'],
    drivers: ['engine_configuration'],
    justification: 'Une règle d’escalade sur la relance : du paramétrage du moteur.',
    rationale:
      'Les relances répétées à la main n’ont pas de suite : l’escalade automatique traite les dossiers qui restent bloqués.',
    changes: (task) => [
      exception(
        task,
        'Escalade au chef de mission',
        'escalation',
        'Remonter le dossier au chef de mission après trois relances sans réponse.',
      ),
    ],
  },
  rekeying: {
    label: 'Lecture automatique des pièces (OCR)',
    description: 'Les pièces sont lues automatiquement : plus de ressaisie des mêmes données.',
    automationType: 'documents',
    capabilities: ['ocr_extraction'],
    drivers: ['new_extension', 'integration'],
    justification: 'Une lecture OCR à brancher sur le dépôt des pièces : un nouveau composant.',
    rationale:
      'Les mêmes champs sont ressaisis par plusieurs acteurs : une lecture automatique évite la ressaisie.',
    changes: (task) => [
      {
        action: 'insert_task',
        label: 'Lire automatiquement les pièces',
        anchor: task.code,
        placement: 'after',
        execution: 'automatic',
      },
    ],
  },
  incompatible_roles: {
    label: 'Séparation de la préparation et de la révision',
    description: 'La révision est confiée à un autre acteur que celui qui a préparé le dossier.',
    automationType: 'organisational',
    capabilities: ['assign_auto'],
    drivers: ['organisational_change'],
    justification: 'Un changement d’organisation : la règle d’affectation suit.',
    rationale:
      'Le même acteur prépare et révise : la séparation des rôles attendue n’est pas assurée.',
    changes: (task, data) => {
      const other = data.actors.find((a) => a.label !== task.actor);
      return other === undefined
        ? []
        : [{ action: 'reassign', target: task.code, actor: other.label }];
    },
  },
  task_without_owner: {
    label: 'Affectation automatique des tâches sans responsable',
    description: 'Le moteur affecte la tâche à un responsable selon une règle.',
    automationType: 'rules_notifications',
    capabilities: ['assign_auto'],
    drivers: ['engine_configuration'],
    justification: 'Une règle d’affectation : du paramétrage du moteur.',
    rationale: 'La tâche n’a pas de responsable : une règle d’affectation en désigne un.',
    changes: (task, data) => {
      const first = data.actors[0];
      return first === undefined
        ? []
        : [{ action: 'reassign', target: task.code, actor: first.label }];
    },
  },
  bottleneck: {
    label: 'Alerte et suppléance sur le goulet d’étranglement',
    description: 'Une alerte prévient quand les dossiers s’accumulent à cette étape.',
    automationType: 'rules_notifications',
    capabilities: ['escalation', 'deadline_alert'],
    drivers: ['engine_configuration', 'organisational_change'],
    justification: 'Une règle d’alerte, et une suppléance à convenir avec le cabinet.',
    rationale: 'Tous les dossiers passent par la même étape : une alerte évite l’accumulation.',
    changes: (task) => [
      exception(
        task,
        'Alerte d’accumulation',
        'alert',
        'Alerter le chef de mission quand plus de cinq dossiers attendent cette étape.',
      ),
    ],
  },
  uncovered_obligation: {
    label: 'Alerte des échéances réglementaires',
    description: 'Le moteur prévient avant chaque échéance de conservation ou de dépôt.',
    automationType: 'rules_notifications',
    capabilities: ['deadline_alert'],
    drivers: ['engine_configuration'],
    justification: 'Une alerte d’échéance : du paramétrage du moteur.',
    rationale: 'L’obligation n’est suivie par aucun contrôle : une alerte d’échéance la couvre.',
    changes: (task) => [
      exception(
        task,
        'Alerte d’échéance',
        'deadline',
        'Alerter le responsable trente jours avant l’échéance réglementaire.',
      ),
    ],
  },
};

const FALLBACK: Template = {
  label: 'Contrôle automatique et alerte',
  description: 'Le moteur contrôle l’étape et alerte le responsable en cas d’écart.',
  automationType: 'rules_notifications',
  capabilities: ['state_change'],
  drivers: ['engine_configuration'],
  justification: 'Une règle de contrôle : du paramétrage du moteur.',
  rationale: 'Le constat se traite par un contrôle automatique qui alerte le responsable.',
  changes: (task) => [
    exception(
      task,
      'Alerte de contrôle',
      'alert',
      'Alerter le responsable quand le contrôle échoue.',
    ),
  ],
};

/** Titres propres aux types qui reprennent le gabarit de repli. */
const FALLBACK_LABEL: Record<string, string> = {
  missing_control: 'Contrôle automatique de cohérence',
  missing_traceability: 'Journal des décisions',
  duplicate: 'Préparation unique des pièces',
  redundant_control: 'Contrôle unique',
  useless_validation_loop: 'Circuit de validation unique',
  flow_break: 'Enchaînement automatique des étapes',
  single_person_dependency: 'Suppléance sur les tâches critiques',
};

/** Tâche à viser : la première localisation qui est une tâche, ou la tâche qui porte la décision ou le flux. */
function anchorOf(data: OptimisationData, finding: FindingInput): Activity | undefined {
  const tasks = data.activities.filter((a) => a.level === 'task');
  const byCode = new Map(data.activities.map((a) => [a.code, a]));
  for (const code of finding.locations) {
    const direct = byCode.get(code);
    if (direct !== undefined && direct.level === 'task') return direct;
    if (direct !== undefined && direct.level === 'step') {
      const parent = byCode.get(direct.parent);
      if (parent?.level === 'task') return parent;
    }
    const flow = data.informationFlows.find((f) => f.code === code);
    const owner = flow?.activity === undefined ? undefined : byCode.get(flow.activity);
    if (owner?.level === 'task') return owner;
    const decision = data.decisions.find((d) => d.code === code);
    if (decision !== undefined) {
      const inContainer = tasks.find((t) => t.parent === decision.container);
      if (inContainer !== undefined) return inContainer;
    }
  }
  return tasks[0];
}

const ORDER = [
  'paper_or_email_transfer',
  'waiting_time',
  'repetitive_task',
  'rekeying',
  'incompatible_roles',
  'task_without_owner',
  'bottleneck',
  'uncovered_obligation',
];

/** `optimisation.propose` : une optimisation par type de constat confirmé du macroprocessus. */
export function pilotOptimisationScenario(req: ScenarioRequest): unknown {
  const data = parse<OptimisationData>(req);
  if (data === null || data.findings.length === 0) {
    return { optimisations: [], rationale: 'Aucun constat à traiter.' };
  }
  const byType = new Map<string, FindingInput[]>();
  // Les constats mineurs (gravité 1) ne justifient pas d'optimisation à eux seuls [PO-191].
  for (const f of data.findings) {
    if (f.severity >= 2) byType.set(f.type, [...(byType.get(f.type) ?? []), f]);
  }
  if (byType.size === 0)
    return { optimisations: [], rationale: 'Constats mineurs : rien à proposer.' };
  const types = [...byType.keys()].sort((a, b) => {
    const ia = ORDER.indexOf(a);
    const ib = ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });

  const out: Record<string, unknown>[] = [];
  const keyOfType = new Map<string, string>();
  const keyOfAnchor = new Map<string, string>();
  for (const type of types) {
    if (out.length >= 8) break;
    const findings = byType.get(type) as FindingInput[];
    const first = findings[0] as FindingInput;
    const anchor = anchorOf(data, first);
    if (anchor === undefined) continue;
    const base = TEMPLATES[type] ?? {
      ...FALLBACK,
      label: FALLBACK_LABEL[type] ?? FALLBACK.label,
    };
    const changes = base.changes(anchor, data);
    if (changes.length === 0) continue;
    const key = String.fromCharCode(65 + out.length);
    const dependsOn: string[] = [];
    // Chaîne du pilote : dépôt des pièces ← relance ← escalade.
    const chainPrev =
      type === 'waiting_time'
        ? keyOfType.get('paper_or_email_transfer')
        : type === 'repetitive_task'
          ? (keyOfType.get('waiting_time') ?? keyOfType.get('paper_or_email_transfer'))
          : undefined;
    if (chainPrev !== undefined) dependsOn.push(chainPrev);
    // Deux optimisations sur la même tâche se déclarent dépendantes : jamais de conflit.
    const sameAnchor = keyOfAnchor.get(anchor.code);
    if (sameAnchor !== undefined && !dependsOn.includes(sameAnchor)) dependsOn.push(sameAnchor);
    keyOfType.set(type, key);
    keyOfAnchor.set(anchor.code, key);
    // Les trois optimisations de la collecte gardent leur titre ; les autres portent leur macroprocessus.
    const chained =
      type === 'paper_or_email_transfer' || type === 'waiting_time' || type === 'repetitive_task';
    out.push({
      key,
      label: chained ? base.label : `${base.label} (${data.macro.code})`,
      description: base.description,
      findings: findings.slice(0, 12).map((f) => f.code),
      automationType: base.automationType,
      capabilities: base.capabilities,
      changes,
      dependsOn,
      effort: { drivers: base.drivers, justification: base.justification },
      rationale: `${base.rationale} (macroprocessus ${data.macro.code}, tâche ${anchor.code}).`,
    });
  }
  return {
    optimisations: out,
    rationale: `Optimisations de « ${data.macro.label} » à partir des constats confirmés et du catalogue des capacités du moteur.`,
  };
}

// ------------------------------------------------------------------ optimisation.alternative

interface AlternativeData extends OptimisationData {
  rejected: {
    code: string;
    label: string;
    touched: string[];
    validatorComment: string;
  };
}

/**
 * `optimisation.alternative` (WP-23) : une version allégée de l'optimisation refusée, sans
 * dépendance, qui traite les mêmes constats par une alerte de suivi sur la tâche que l'optimisation
 * refusée modifiait (sinon la tâche du constat). Le titre reprend celui de l'optimisation refusée
 * et le commentaire du validateur, pour que la relecture montre ce qui a été pris en compte.
 */
export function pilotAlternativeScenario(req: ScenarioRequest): unknown {
  const data = parse<AlternativeData>(req);
  if (data === null || data.findings.length === 0) {
    throw new Error('Entrée de optimisation.alternative illisible.');
  }
  const first = data.findings[0] as FindingInput;
  const touchedTask = data.rejected.touched
    .map((code) => data.activities.find((a) => a.code === code && a.level === 'task'))
    .find((a): a is Activity => a !== undefined);
  const anchor = touchedTask ?? anchorOf(data, first);
  if (anchor === undefined) throw new Error('Aucune tâche à viser pour l’alternative.');
  const comment = data.rejected.validatorComment.trim();
  return {
    optimisations: [
      {
        key: 'ALT',
        label: `Suivi allégé : ${data.rejected.label}`.slice(0, 160),
        description:
          'Une alerte de suivi remplace la solution refusée : aucun nouvel outil pour le client.',
        findings: data.findings.slice(0, 12).map((f) => f.code),
        automationType: 'rules_notifications',
        capabilities: ['deadline_alert'],
        changes: [
          exception(
            anchor,
            'Alerte de suivi',
            'alert',
            'Alerter le responsable quand le dossier reste en attente au-delà du délai prévu.',
          ),
        ],
        dependsOn: [],
        effort: {
          drivers: ['engine_configuration'],
          justification:
            'Une règle d’alerte à paramétrer dans le moteur, sans développement ni intégration.',
        },
        rationale:
          `Alternative à ${data.rejected.code} : traite le même constat par une alerte, sans changer l’outil du client` +
          (comment === '' ? '.' : ` (commentaire du client : « ${comment} »).`),
      },
    ],
    rationale: `Alternative plus légère à l’optimisation refusée ${data.rejected.code}.`,
  };
}

// ------------------------------------------------------------------ gain.parameters

interface GainData {
  optimisation: {
    label: string;
    automationType?: string;
    capabilities: string[];
    findings: { type: string; label: string }[];
  };
  indicators: { code: string; label: string; measure: string; value: string; unit: string }[];
  ratios: { id: string; low: number; high: number }[];
}

const parseValue = (value: string): { low: number; high: number } | null => {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(?:[–-]\s*(\d+(?:[.,]\d+)?))?\s*$/.exec(value);
  if (m === null) return null;
  const low = Number((m[1] as string).replace(',', '.'));
  const high = m[2] === undefined ? low : Number(m[2].replace(',', '.'));
  return { low, high: Math.max(low, high) };
};

/** `gain.parameters` : volume (indicateur ou estimation), durée, part évitée et taux d'erreur du catalogue. */
export function pilotGainScenario(req: ScenarioRequest): unknown {
  const data = parse<GainData>(req);
  if (data === null) throw new Error('Entrée de gain.parameters illisible.');
  const ratio = (id: string): { id: string; low: number; high: number } => {
    const r = data.ratios.find((x) => x.id === id);
    if (r === undefined) throw new Error(`Ratio absent du catalogue : ${id}`);
    return r;
  };
  const types = new Set(data.optimisation.findings.map((f) => f.type));
  const fromRatio = (id: string) => ({
    low: ratio(id).low,
    high: ratio(id).high,
    origin: 'standard_ratio' as const,
    ref: id,
  });

  const indicator = data.indicators.find(
    (i) => i.measure === 'volume' && parseValue(i.value) !== null,
  );
  const severe = data.optimisation.findings.length >= 3 || types.has('waiting_time');
  const volume = indicator
    ? {
        ...(parseValue(indicator.value) as { low: number; high: number }),
        origin: 'model_indicator' as const,
        ref: indicator.code,
      }
    : severe
      ? { low: 1200, high: 2400, origin: 'ai' as const }
      : fromRatio('default_volume_per_year');

  const durationId = types.has('paper_or_email_transfer')
    ? 'manual_minutes_transfer'
    : types.has('rekeying')
      ? 'manual_minutes_data_entry'
      : data.optimisation.capabilities.some((c) => c === 'reminder' || c === 'escalation')
        ? 'manual_minutes_reminder'
        : types.has('missing_control') || types.has('redundant_control')
          ? 'manual_minutes_control'
          : 'manual_minutes_default';
  const shareId = `avoided_share_${data.optimisation.automationType ?? 'rules_notifications'}`;
  const errorId = types.has('rekeying')
    ? 'rekey_error_rate'
    : types.has('duplicate') || types.has('missing_control')
      ? 'manual_error_rate'
      : null;
  return {
    volume,
    duration: fromRatio(durationId),
    share: fromRatio(shareId),
    ...(errorId === null ? {} : { errorRate: fromRatio(errorId) }),
    hourlyCost: fromRatio('hourly_cost_eur'),
    rationale: indicator
      ? `Volume lu dans l’indicateur ${indicator.code} ; durée, part évitée et coût horaire du catalogue de ratios standards.`
      : volume.origin === 'ai'
        ? 'Volume estimé (un dossier par client et par mois, 100 à 200 clients) faute d’indicateur dans le modèle ; autres paramètres du catalogue de ratios standards.'
        : 'Aucun indicateur de volume dans le modèle : volume du catalogue de ratios standards, comme les autres paramètres.',
  };
}

/** Scénarios du pilote par pipeline (à enregistrer auprès du fournisseur factice). */
export const PILOT_OPTIMISATION_SCENARIOS: Record<string, (req: ScenarioRequest) => unknown> = {
  'optimisation.propose': pilotOptimisationScenario,
  'optimisation.alternative': pilotAlternativeScenario,
  'gain.parameters': pilotGainScenario,
};
