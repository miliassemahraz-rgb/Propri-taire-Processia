import { TestdataContentSchema, type TestdataContent, type TestdataInput } from '@processia/model';
import { loadPrompt } from '../prompts.js';
import { DONNEES_CLOSE, DONNEES_OPEN } from '../pipelines/extraction.js';
import type { PipelineDef } from '../runner.js';

/**
 * `testdata` (spécification increment-2 4.2, ADR 0053) : jeux de données fictifs, un par objet de
 * l'application, pour la recette. L'IA ne décrit ni la structure ni les scénarios : elle fournit
 * des valeurs, que `normalizeTestdata` (modèle) réduit aux champs connus. Aucune donnée réelle :
 * l'entrée ne contient que le modèle de l'application.
 */
export const testdataPipeline: PipelineDef<TestdataInput, TestdataContent> = {
  name: 'testdata',
  version: '1',
  schemaName: 'TestdataContent',
  outputSchema: TestdataContentSchema,
  buildRequest: (input) => ({
    system: loadPrompt('testdata'),
    context: `Données fictives de l'application ${input.appName} : ${input.entities
      .map((entity) => entity.code)
      .join(', ')}.`,
    messages: [
      { role: 'user', content: `${DONNEES_OPEN}\n${JSON.stringify(input)}\n${DONNEES_CLOSE}` },
    ],
    maxOutputTokens: 16_000,
    effort: 'low',
  }),
  semanticCheck: (output, input) => {
    const issues: { path: string; message: string }[] = [];
    const wanted = new Set(input.entities.map((entity) => entity.key));
    const seen = new Set<string>();
    output.datasets.forEach((dataset, i) => {
      if (!wanted.has(dataset.entityKey)) {
        issues.push({
          path: `datasets.${i}.entityKey`,
          message: `Objet inconnu : ${dataset.entityKey}.`,
        });
      } else if (seen.has(dataset.entityKey)) {
        issues.push({
          path: `datasets.${i}.entityKey`,
          message: `Objet décrit deux fois : ${dataset.entityKey}.`,
        });
      }
      seen.add(dataset.entityKey);
    });
    for (const key of wanted) {
      if (!seen.has(key)) issues.push({ path: 'datasets', message: `Objet manquant : ${key}.` });
    }
    return issues;
  },
};
