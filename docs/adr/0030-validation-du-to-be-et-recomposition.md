# 0030. Validation du TO-BE : décisions par manche, cascade confirmée, clôture et recomposition

- Statut : acceptée
- Date : 2026-11-29
- Références : spécification 2.5, 2.7 (règles de la cascade) et section 7 (WP-23), CDC 4.7, ADR 0002, ADR 0024, ADR 0029, [PO-200] à [PO-206]

## Contexte

Le validateur décide chaque optimisation soumise (WP-22). Un refus entraîne celui des optimisations qui en dépendent ; après un refus direct le consultant propose une alternative, soumise dans une nouvelle manche ; la clôture recompose le TO-BE. `applyDecision`, `composeToBe` et la table `optimisation_decisions` existaient (WP-03, WP-04).

## Décision

1. **Décisions de la mission, pas de la soumission.** `optimisation_decisions` garde `submission_id` (la manche où la décision a été prise) mais les décisions en vigueur (`activeDecisions`) se lisent sur toute la mission : une nouvelle manche conserve celles de la précédente. Une décision est modifiable jusqu'à la clôture (`supersededAt` sur l'ancienne, historique conservé). Seule la soumission `submitted` la plus récente reçoit des décisions (409 `NOT_SUBMITTED` sinon).
2. **Cascade vue avant d'être décidée.** `GET …/to-be/optimisations/:id/cascade` donne les optimisations touchées (`previewCascade`) ; `POST …/decision` d'un refus n'est enregistré que si `cascadeIds` est exactement cette liste (409 `CASCADE_CHANGED` sinon). `applyDecision` écrit décision directe et refus en cascade dans une transaction, avec `audit_log` (`optimisation.decided`) et notification de l'équipe.
3. **Lecture figée.** Le validateur lit la version figée de la soumission : optimisations `confirmed`, dépendances comprises (`decisionGraph`), constats et éléments non hypothétiques seulement. Il ne voit jamais les alternatives en cours de travail (`alternativeProposed` n'est calculé que pour l'équipe).
4. **Alternative.** `optimisation.alternative` (`OptimisationAlternativeInput`) reprend les constats de l'optimisation refusée, le commentaire du validateur et exclut d'`existing` l'optimisation refusée et ses dépendantes ; sortie : exactement une optimisation. Le chiffrage réutilise `gain.parameters` (`proposeAlternative` / `chargeCandidates` dans `apps/api/src/optimisations/propose.ts`) ; `alternativeOf` est posé par `buildOptimisationsChangeSet`. Appel synchrone, une alternative par optimisation refusée. `exclusiveAcceptedPeer` interdit d'accepter l'alternative et l'originale ; `toBeIssues(model, { ignoreIds })` ignore les optimisations refusées pour les conflits et cycles de la nouvelle manche.
5. **Clôture.** `composeFinalToBe` (pure) : toutes les optimisations décidées et dépendances des acceptées acceptées (`closureBlockers`), `tryComposeToBe` sur la tête avec les seules acceptées, éléments ajoutés ou modifiés passés à `validated` (codes `~n` déjà remplacés), `decision` écrite sur chaque optimisation décidée. `ModelService.commitComposition` écrit la version de cause `to_be_composition` sous le verrou de la tête, sans signalement après validation, après avoir ajouté la disposition des diagrammes (`toBpmnCombined`). La soumission passe à `closed` dans la même transaction. Le BPMN du TO-BE se lit par `GET bpmn/:id?version=`.
6. **Contrôles de soumission.** `closed` compte comme « déjà validé » pour `to_be` (409 `ALREADY_VALIDATED`). L'aperçu et la soumission ignorent les optimisations refusées. `GET optimisations` renvoie `validatorDecisions` pour que la page de préparation ne signale pas de conflit sur des optimisations refusées.

## Alternatives écartées

- Décisions copiées d'une manche à l'autre : doublons à maintenir et à verrouiller.
- Cascade calculée côté serveur sans confirmation : contredit « boîte de confirmation avant décision ».
- Recomposer à partir de la version figée : perdrait les modifications faites depuis dans la tête ; le coût est d'échouer à la clôture si une optimisation a changé (PO-204).
- Pipeline d'alternative en tâche de fond : une seule optimisation à produire, comme le dialogue (ADR 0027).

## Conséquences

- Aucune migration (0005 libre). Le TO-BE est la tête après la clôture ; l'AS-IS reste la version de la soumission `as_is` validée.
- Un consultant qui modifie une optimisation soumise avant la clôture risque un 409 `CLOSURE_BLOCKED` ou `COMPOSITION_FAILED`.
- WP-24 lit l'AS-IS (soumission `as_is`) et le TO-BE (`to_be_composition`) par version.
