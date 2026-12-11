# 0044. Proposition du modèle de l'application par l'IA (`app.propose`)

- Statut : acceptée
- Date : 2026-12-11
- Références : `docs/specs/increment-2.md` sections 2 et 4.1, WP-29, [PO-370], [PO-371]

## Contexte

Le modèle de l'application (WP-28) est écrit uniquement par `AppModelService.commit`. L'IA doit en proposer un premier jet à partir du TO-BE clos, sans jamais le modifier sans décision humaine, et avec un fournisseur factice par défaut.

## Décision

- Pipeline `app.propose` (`packages/ai/src/app/propose.ts`) : une entrée déterministe (`buildAppProposeInput` : acteurs, processus et tâches, règles, optimisations non rejetées, objets de données, indicateurs du périmètre), une sortie zod `{summary, elements[{tmpId, kind, rationale, fromCodes, content}]}`. L'IA parle en codes du TO-BE ; la traduction en identifiants est faite par le code (`materialiseAppElements`).
- Chaque élément proposé est `hypothesis`, auteur `ai`, origine `ai_knowledge` avec la justification, `fromIds` dérivés de `fromCodes`. Un élément invalide ou qui référence un élément écarté est écarté (point fixe) et signalé (`skipped`) ; il n'y a pas d'échec global.
- `buildAppProposalChangeSet` produit un `AppChangeSet` de cause `proposal` (`set_to_be_version` puis `add`), validé à blanc par `applyAppChangeSet` ; c'est la seule écriture, via `AppModelService.commit` dans un job pg-boss `app.propose` suivi dans `analysis_runs` (genre `app_propose`, `run.progress`).
- Un seul run à la fois par mission (verrou consultatif) ; la proposition n'est possible que sur un modèle vide (409 `APP_ALREADY_PROPOSED`).
- Le scénario factice (`pilotAppProposeScenario`, `packages/test-fixtures`) rejoue `buildPilotAppModel` sur le TO-BE reçu : le pilote donne un modèle cohérent de 99 éléments.

## Alternatives écartées

Un appel par type d'élément (coût et incohérences entre types) ; faire écrire à l'IA des identifiants (erreurs de référence) ; un échec global à la première erreur (perd tout le travail).

## Conséquences

Le modèle proposé est relu élément par élément. Une re-proposition incrémentale (`to_be_sync`) reste à faire (WP-30 ou suite).
