# 0045. Dialogue de modification, décisions et routes de la conception

- Statut : acceptée
- Date : 2026-12-11
- Références : `docs/specs/increment-2.md` section 4.1, WP-29, ADR 0044, ADR 0023, [PO-372] à [PO-375]

## Contexte

Le consultant modifie le modèle de l'application par le dialogue (comme `model.edit`, WP-20) et décide chaque hypothèse. Rien ne doit être écrit sans « Appliquer ».

## Décision

- Tables `app_proposals` (propositions du dialogue : `change_set`, `diff`, `warnings`, `status` pending/applied/discarded/stale) et `app_dialogue_messages`, cloisonnées par RLS et ajoutées à `PURGE_ORDER` (migration 0007).
- Pipeline `app.edit` : l'IA répond par des actions structurées (`add_field`, `update_field`, `remove_field`, `rename`, `update`, `add`, `remove`) ou une question ; `buildAppEditChangeSet` les traduit en `AppChangeSet` de cause `dialogue_edit`, refuse de retirer un élément encore référencé et fusionne les actions par élément. L'aperçu (`diffAppModel`) et les nouveaux constats de cohérence sont calculés à blanc ; seul `POST proposals/:id/apply` écrit (`commitInTx`), sinon `discard`. Version de tête changée : rebasage, ou `stale` puis `regenerate`.
- Décisions : `POST elements/:id/decision` (accepter, corriger libellé et description, rejeter) ; `GET elements/:id/cascade` annonce les éléments rejetés en cascade ou ceux qui bloquent. Retour arrière : `POST rollback` (nouvelle version, `history.rollback`).
- Toutes les routes sont sous `missions/:missionId/application`, avec `@Can` puis `@RequiresPhase('application')` (409 `PHASE_LOCKED` avant la phase) ; le validateur n'a pas accès (403).

## Alternatives écartées

Appliquer directement la modification de l'IA (contraire à la règle de décision humaine) ; écrire l'aperçu dans le modèle (pollue l'historique).

## Conséquences

Les propositions abandonnées ou appliquées restent consultables (traçabilité). WP-30 peut réutiliser `AppDesignDto` et `AppProposalDto`.
