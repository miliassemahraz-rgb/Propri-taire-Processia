# 0049. Validation de la conception de l'application et verrou de la génération

- Statut : acceptée
- Date : 2026-12-12
- Références : `docs/specs/increment-2.md` section 7 (WP-30), ADR 0024 (circuit de validation), ADR 0045, ADR 0048, [PO-403] à [PO-408]

## Contexte

Le circuit de validation de l'incrément 1 couvre le dossier d'analyse, l'AS-IS et le TO-BE. La génération du code (WP-33) ne doit commencer qu'après l'accord du client sur la conception : modèle de l'application et maquettes. WP-29 notait qu'aucune interface ne posait la phase `generation`.

## Décision

- **Nouveau type de soumission `app_design`.** `modelVersion` désigne la version de tête du modèle de l'application. La soumission fige cette version et les maquettes correspondantes (`MockupService.freeze`). Le validateur ne lit que ces versions figées.
- **Blocages** (aperçu et soumission, ordre fixe) : `EMPTY_MODEL`, `HYPOTHESES_PENDING` (aucun élément ne doit rester en hypothèse), `APP_INCOHERENT` (erreurs de `checkAppCoherence`), `MOCKUPS_MISSING` (un écran sans maquette à jour). Phase minimale pour soumettre : `application`.
- **Décision du validateur.** Valider : les éléments confirmés et inchangés depuis la version soumise passent à `validated` par un ChangeSet de cause `validation` (acteur `validator`), les éléments modifiés depuis sont signalés (`skippedChangedIds`), la soumission passe à `validated` et la mission à la phase `generation`. Refuser : `POST submissions/:id/refuse` (`@Can('submission.decide')`), commentaire obligatoire, statut `refused` (nouvelle valeur autorisée par la contrainte, migration 0009), notification `submission.refused` et courriel ; le consultant soumet une nouvelle manche, qui remplace la précédente.
- **Commentaires.** Sur une maquette ou un élément de la conception : `targetKind` `element` avec l'identifiant de l'élément ou de l'écran, vérifié dans la version figée ; pas de commentaire de livrable pour ce type.
- **Verrou de la génération.** Les routes de génération portent `@RequiresPhase('generation')` (409 `PHASE_LOCKED`) ; la phase s'atteint par la seule validation de la conception : `MissionsService.update` refuse (409 `PHASE_LOCKED`, `reason: DESIGN_NOT_VALIDATED`) d'amener la phase à `generation` sans soumission `app_design` validée ou close, et `MIN_PHASE_AFTER_VALIDATION.app_design` interdit de revenir avant `generation`. `GenerationService` n'ajoute pas de contrôle propre : les tests (WP-33, WP-34) posent la phase en base.
- **Exports.** Aucun export n'est joint à une soumission `app_design`.

## Alternatives écartées

- Permettre la soumission avec des hypothèses exclues : la génération partirait d'un modèle incomplet.
- Verrou dans `GenerationService` : casserait les tests qui posent la phase directement et dupliquerait `@RequiresPhase`.
- Valider sans refus possible : le client n'aurait que le commentaire pour dire non, ce qui ne bloque rien explicitement.

## Conséquences

- La validation modifie le modèle de l'application (nouvelle version avec les statuts `validated`) : la génération lit cette version.
- Un élément modifié après validation n'est pas re-validé ni signalé ([PO-406]) : à reprendre avec les avis après validation.
- Les validateurs et les consultants voient un panneau dédié dans le portail (`AppDesignPanel`).
