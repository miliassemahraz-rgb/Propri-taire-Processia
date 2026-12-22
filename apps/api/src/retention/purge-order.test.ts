import 'reflect-metadata';
import { MISSION_SCOPED_TABLES } from '@processia/db';
import { describe, expect, it } from 'vitest';
import { PURGE_ORDER } from './retention.service.js';

describe('ordre de purge', () => {
  it('couvre exactement les tables cloisonnées, sans doublon', () => {
    expect(new Set(PURGE_ORDER).size).toBe(PURGE_ORDER.length);
    expect([...PURGE_ORDER].sort()).toEqual([...MISSION_SCOPED_TABLES].sort());
  });

  it('supprime les tables qui en référencent d’autres avant celles qu’elles référencent', () => {
    const before = (child: string, parent: string): boolean =>
      PURGE_ORDER.indexOf(child as never) < PURGE_ORDER.indexOf(parent as never);
    // Clés étrangères du schéma : enfant -> parent.
    const references: [string, string][] = [
      ['optimisation_decisions', 'validation_submissions'],
      ['post_validation_notices', 'validation_submissions'],
      ['comments', 'validation_submissions'],
      ['model_version_elements', 'model_versions'],
      ['dialogue_messages', 'change_proposals'],
      ['questions', 'sources'],
      ['source_chunks', 'sources'],
      ['model_versions', 'ai_calls'],
      ['app_dialogue_messages', 'app_proposals'],
      ['app_proposals', 'ai_calls'],
      ['app_mockups', 'ai_calls'],
      ['app_model_versions', 'app_models'],
      ['app_model_versions', 'ai_calls'],
      ['app_packages', 'app_generations'],
      ['app_version_plans', 'app_packages'],
      ['app_generation_checks', 'app_generations'],
      ['app_generation_reviews', 'app_generations'],
      ['app_generation_reviews', 'ai_calls'],
      ['app_generation_approvals', 'app_generations'],
      ['app_generation_tasks', 'app_generations'],
      ['app_recettes', 'app_generations'],
      ['app_recettes', 'ai_calls'],
      ['app_recette_scenarios', 'app_recettes'],
      ['app_recette_corrections', 'app_recette_scenarios'],
      ['app_recette_corrections', 'app_recettes'],
      ['app_generation_tasks', 'ai_calls'],
      ['change_proposals', 'ai_calls'],
    ];
    for (const [child, parent] of references) expect(before(child, parent), child).toBe(true);
  });
});
