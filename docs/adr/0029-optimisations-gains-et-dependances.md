# 0029. Optimisations du TO-BE : ChangeSet embarqué, gains déterministes, graphe de dépendances

- Statut : acceptée
- Date : 2026-11-28
- Références : spécification 2.4, 2.6, 2.7, 4.4 (`optimisation.propose`, `gain.parameters`) et section 7 (WP-22), CDC 4.4, 4.5 et 4.7, ADR 0002, ADR 0027, ADR 0028, [PO-190] à [PO-196]

## Contexte

Les constats confirmés du diagnostic doivent donner des optimisations : chacune modifie l'AS-IS (ChangeSet), porte un gain chiffré avec ses hypothèses, un effort justifié et des dépendances. Le consultant les confirme, puis soumet le TO-BE. Aucune sortie de l'IA ne modifie le modèle sans décision humaine.

## Décision

1. **L'IA propose des actions, le code fait le ChangeSet.** `optimisation.propose` renvoie des actions de haut niveau (`insert_task`, `reassign`, `rename`, `remove`, `add_exception`, `set_indicator`, le sous-ensemble structurel de `model.edit`) ; `buildEditChangeSet` en mode `ai_proposal` les traduit : éléments créés en `hypothesis`, origine `ai_knowledge`, code provisoire `~n` (le schéma exige un code non vide ; `applyChangeSet` le remplace par le prochain code libre, à l'aperçu comme à la recomposition). Le ChangeSet est embarqué dans l'`Optimisation` (`changeSet`, `touchedElementIds`) ; il n'est appliqué à l'AS-IS que par `composeToBe` (WP-23).
2. **Gains déterministes** (`packages/diagnostic/gains.ts`). `gain.parameters` ne donne que des paramètres avec origine (volume, durée manuelle, part évitée, taux d'erreur, coût horaire) ; `computeGain` calcule fourchettes (bas avec bas, haut avec haut), formule et note de gain 1 à 5 (seuils sur le coût annuel médian : 500, 2 000, 5 000, 15 000 €). Les hypothèses sont des `CalcAssumption` (une ligne, ou deux « (bas) » et « (haut) ») : `parseAssumptions` les relit, ce qui permet `applyGainPatch` (correction par dialogue, valeur d'origine `consultant`). Catalogue de ratios `ratios.fr.json` (source par ratio, « estimation Processia » faute de source) [PO-190]. La note d'effort vient des facteurs et de l'effort indicatif des capacités du catalogue du moteur (`effortScore`) [PO-192].
3. **Graphe et conflits dans `packages/model`** (`ops/optimisations.ts`) : `toBeIssues` (cycle, conflits non déclarés, dépendance non confirmée, aucune optimisation confirmée), `buildMatrix` (liste unique lue par le dessin et le tableau), `isQuickWin` (gain au moins 4 et effort au plus 2). Le serveur (blocage de la soumission) et la page lisent les mêmes fonctions.
4. **Soumission `to_be`** : `submissionScope` remplace les éléments livrés par les optimisations confirmées ; nouveaux blocages `NO_OPTIMISATION`, `DEPENDENCY_CYCLE`, `OPTIMISATION_CONFLICT`, `DEPENDENCY_NOT_CONFIRMED` (409 à la soumission, lisibles dans l'aperçu).
5. **Confirmation** : `POST optimisations/:id/confirm` (le rejet passe par `elements/:id/decision`) ; une optimisation prise dans un cycle ne se confirme pas. Un cycle créé par dialogue est permis (décision du consultant) mais bloque la soumission et s'affiche.
6. **Pipeline asynchrone** : `OptimisationsService` copie `DiagnosticService` (file `analysis.optimisations`, genre `optimisations`). Un appel `optimisation.propose` par macroprocessus, un appel `gain.parameters` par optimisation ; les constats de gravité mineure du scénario factice ne produisent pas d'optimisation [PO-191].
7. **Dialogue de la phase** : `model.edit` étendu (`set_effort`, `set_gain_assumption`, `set_dependency`) ; fil `transformation` (`DialogueService` paramétré par le fil), routes `optimisations/dialogue/*` sous `@RequiresPhase('transformation')` ; le recalcul du gain est injecté (`patchGain`) pour que `packages/ai` n'importe pas `packages/diagnostic`.
8. **Page `/missions/<id>/to-be`** : liste (constat, gain avec hypothèses dépliables, effort, dépendances, éléments modifiés), avant/après (`buildPreview` sur une copie, vue simplifiée, marqueurs en texte), matrice SVG décrite plus tableau équivalent.

## Alternatives écartées

- Fournir directement des `ModelOp` à l'IA : incompatible avec la règle « le code déterministe fait le ChangeSet » (ADR 0027).
- Un champ de plage dans `CalcAssumption` : changerait le schéma de WP-02 ; la convention de libellés suffit.

## Conséquences

- Pas de migration (0005 libre). `applyChangeSet` accepte les codes provisoires `~n`.
- Les éléments ajoutés par une optimisation restent `hypothesis` : WP-23 doit les promouvoir à l'acceptation (voir rapport, « Suite »).
