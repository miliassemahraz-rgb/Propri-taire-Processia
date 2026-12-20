import { describe, expect, it } from 'vitest';
import {
  buildTestdataInput,
  normalizeTestdata,
  smallModel,
  TestdataContentSchema,
} from '@processia/model';
import { pilotTestdataScenario } from './pilot-testdata.js';

describe('scénario factice testdata', () => {
  const input = buildTestdataInput(smallModel().model, 'Démo');
  const request = {
    messages: [{ role: 'user', content: `<donnees>\n${JSON.stringify(input)}\n</donnees>` }],
  } as unknown as Parameters<typeof pilotTestdataScenario>[0];

  it('produit un jeu valide par objet, sans donnée réelle', () => {
    const out = TestdataContentSchema.parse(pilotTestdataScenario(request));
    expect(out.datasets.map((d) => d.entityKey)).toEqual(input.entities.map((e) => e.key));
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/@(?!exemple\.test)[a-z0-9.-]+\.[a-z]{2,}/);
    const normalized = normalizeTestdata(out, input);
    for (const dataset of normalized) expect(dataset.records).toHaveLength(input.recordsPerEntity);
  });
});
