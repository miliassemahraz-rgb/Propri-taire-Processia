import {
  appEditPipeline,
  appProposePipeline,
  buildAppEditChangeSet,
  buildAppEditInput,
  buildAppProposalChangeSet,
  buildAppProposeInput,
  FakeProvider,
  runPipeline,
  type AppEditPlan,
  type AppProposal,
  type FakeScenario,
} from '@processia/ai';
import {
  applyAppChangeSet,
  checkAppCoherence,
  emptyAppModel,
  type AppEntity,
  type AppModel,
  type BusinessModel,
} from '@processia/model';
import { PILOT_APP_SCENARIOS } from '@processia/test-fixtures';
import { beforeAll, describe, expect, it } from 'vitest';
import { appProposeFailureLog } from './app-design.service.js';
import { buildPilotToBe } from '../testing/pilot-tobe.js';

/**
 * WP-29 sans base : depuis le TO-BE clos du pilote, `app.propose` (fournisseur factice) propose un
 * modèle de l'application cohérent, tout en hypothèses de l'IA ; `app.edit` traduit les consignes
 * types en ChangeSet déterministes.
 */

const AT = '2026-12-02T09:00:00.000Z';
const provider = new FakeProvider({
  scenarios: PILOT_APP_SCENARIOS as Record<string, FakeScenario>,
});
const deps = { provider };
const ctx = { clientId: 'client' };

let toBe: BusinessModel;
let proposal: AppProposal;
let model: AppModel;

beforeAll(async () => {
  toBe = await buildPilotToBe();
  proposal = await runPipeline(appProposePipeline, buildAppProposeInput(toBe), ctx, deps);
  const built = buildAppProposalChangeSet({
    toBe,
    app: emptyAppModel('m1'),
    proposal,
    userId: 'u1',
    aiCallId: null,
    at: AT,
  });
  const applied = applyAppChangeSet(emptyAppModel('m1'), built.changeSet, { actor: 'ai', at: AT });
  if (!applied.ok) throw new Error(JSON.stringify(applied.errors));
  model = applied.model;
}, 240_000);

describe('app.propose (fournisseur factice)', () => {
  it('propose le modèle du pilote : aucun élément écarté, tout en hypothèse de l’IA', () => {
    const built = buildAppProposalChangeSet({
      toBe,
      app: emptyAppModel('m1'),
      proposal,
      userId: 'u1',
      aiCallId: 'call-1',
      at: AT,
    });
    expect(built.skipped).toEqual([]);
    expect(built.count).toBe(proposal.elements.length);
    const elements = Object.values(model.elements);
    expect(elements.length).toBeGreaterThan(80);
    for (const e of elements) {
      expect(e.status.value).toBe('hypothesis');
      expect(e.provenance.author.type).toBe('ai');
      expect(e.provenance.rationale).toBeTruthy();
    }
    expect(model.toBeVersion).toBe(toBe.version);
  });

  it('le modèle proposé est cohérent et lié au TO-BE', () => {
    expect(checkAppCoherence(model, { toBe })).toEqual([]);
    const linked = Object.values(model.elements).filter((e) => e.fromIds.length > 0);
    expect(linked.length).toBeGreaterThan(70);
  });

  it('écarte un élément invalide et ceux qui le référencent', () => {
    const broken: AppProposal = {
      ...proposal,
      elements: proposal.elements.map((e) =>
        e.kind === 'app_role' && e === proposal.elements.find((x) => x.kind === 'app_role')
          ? { ...e, content: { ...e.content, authentication: 'inconnue' } }
          : e,
      ),
    };
    const built = buildAppProposalChangeSet({
      toBe,
      app: emptyAppModel('m1'),
      proposal: broken,
      userId: 'u1',
      aiCallId: null,
      at: AT,
    });
    expect(built.skipped.length).toBeGreaterThan(1);
    expect(built.skipped[0]?.reason).toBeTruthy();
    expect(built.count).toBe(proposal.elements.length - built.skipped.length);
  });
});

describe('app.edit (fournisseur factice)', () => {
  const entity = (label: string): AppEntity =>
    Object.values(model.elements).find(
      (e): e is AppEntity => e.kind === 'app_entity' && e.label === label,
    ) as AppEntity;

  async function plan(
    instruction: string,
    history: { role: 'user' | 'assistant'; content: string }[] = [],
  ): Promise<AppEditPlan> {
    return runPipeline(
      appEditPipeline,
      buildAppEditInput({ app: model, toBe, instruction, history }),
      ctx,
      deps,
    );
  }

  it('ajoute un champ à un objet', async () => {
    const p = await plan('Ajoute un champ « Numéro de TVA » à l’objet « Client du cabinet »');
    expect(p.actions).toHaveLength(1);
    const cs = buildAppEditChangeSet({
      app: model,
      toBe,
      plan: p,
      instruction: 'x',
      userId: 'u1',
      aiCallId: null,
      at: AT,
    });
    expect(cs.cause).toBe('dialogue_edit');
    const applied = applyAppChangeSet(model, cs, { actor: 'consultant', at: AT, userId: 'u1' });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const after = applied.model.elements[entity('Client du cabinet').id] as AppEntity;
    expect(after.fields.some((f) => f.key === 'numero_de_tva')).toBe(true);
    expect(applied.diff).toBeDefined();
  });

  it('retire un champ, rend un champ obligatoire, renomme', async () => {
    for (const instruction of [
      'Retire le champ « Téléphone » de l’objet « Client du cabinet »',
      'Rends le champ « Cloture exercice » obligatoire pour l’objet « Client du cabinet »',
      'Renomme « Client du cabinet » en « Entreprise cliente »',
    ]) {
      const p = await plan(instruction);
      if (p.clarification !== undefined) continue;
      const cs = buildAppEditChangeSet({
        app: model,
        toBe,
        plan: p,
        instruction,
        userId: 'u1',
        aiCallId: null,
        at: AT,
      });
      expect(applyAppChangeSet(model, cs, { actor: 'consultant', at: AT, userId: 'u1' }).ok).toBe(
        true,
      );
    }
  });

  it('pose une question quand la cible est inconnue ou la consigne incomplète', async () => {
    expect((await plan('Ajoute un champ « Fax » à l’objet « Inconnu »')).clarification).toContain(
      'Inconnu',
    );
    expect((await plan('Fais quelque chose')).clarification).toBeTruthy();
    const second = await plan('à l’objet « Client du cabinet »', [
      { role: 'user', content: 'Ajoute un champ « Fax »' },
      { role: 'assistant', content: 'À quel objet ?' },
    ]);
    expect(second.actions[0]?.action).toBe('add_field');
  });

  it('refuse de retirer un élément encore référencé', () => {
    const target = entity('Client du cabinet');
    expect(() =>
      buildAppEditChangeSet({
        app: model,
        toBe,
        plan: {
          explanation: 'x',
          actions: [{ action: 'remove', target: target.code }],
          touched: [],
        },
        instruction: 'x',
        userId: 'u1',
        aiCallId: null,
        at: AT,
      }),
    ).toThrow(/encore utilisé/);
  });
});

describe('journal d’échec de app.propose', () => {
  it('ne contient que l’identifiant et le code', () => {
    expect(appProposeFailureLog('run-1', 'APP_PROPOSAL_INVALID')).toBe(
      "Proposition de l'application run-1 en échec : APP_PROPOSAL_INVALID",
    );
  });
});
