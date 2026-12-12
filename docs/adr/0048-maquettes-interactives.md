# 0048. Maquettes interactives : contenu par l'IA, rendu déterministe, cadre isolé

- Statut : acceptée
- Date : 2026-12-12
- Références : `docs/specs/increment-2.md` sections 4.1 et 7 (WP-30), ADR 0002, ADR 0044, [PO-400] à [PO-402], [PO-408], [PO-409]

## Contexte

Le client doit voir à quoi ressemblera l'application avant la génération du code. Les maquettes doivent être interactives (changer de rôle, ouvrir une fiche, simuler une action), reproductibles, et ne jamais exécuter de code venu de l'IA ou du modèle. Le modèle de l'application reste l'unique source de vérité : une maquette en est une projection.

## Décision

- **Ce que fait l'IA.** Le pipeline `mockup` (`packages/ai/src/app/mockup.ts`, prompt `mockup.fr.md`, fournisseur factice par défaut) reçoit un lot d'au plus 8 écrans décrits par `buildMockupScreenInput` (champs, rôles, droits, états et transitions, indicateurs) et ne renvoie que du contenu illustratif : introduction, message de liste vide, libellés d'actions (une seule action principale) et au plus 4 lignes d'exemple fictives. `normalizeMockupContent` ne garde que les clés de champs valides ; `semanticCheck` exige exactement les écrans demandés. Aucun identifiant de modèle n'est écrit dans le code.
- **Ce que fait le code.** `renderMockupHtml` (`packages/exports/src/mockup/render.ts`) produit un document HTML autonome par écran (liste, fiche, formulaire, tâches, tableau de bord), avec une vue par rôle. Tout texte est échappé. Les couleurs de la charte sont corrigées pour atteindre le contraste WCAG AA. `mockupHtmlProblems` refuse tout document contenant un script, un gestionnaire d'événement, une adresse externe, un cadre ou un formulaire actif ; une maquette refusée fait échouer l'exécution (`MOCKUP_UNSAFE`).
- **Interactivité sans script.** Les comportements sont des cases et boutons radio avec les sélecteurs `:has` et `:checked` : vue selon le rôle, ouverture de la fiche d'une ligne, filtres des tâches, avis « action simulée » ; aucune donnée n'est enregistrée.
- **Isolation.** Le document porte sa propre CSP (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`) et s'affiche par `<iframe sandbox="" srcdoc>` : aucune permission (ni `allow-scripts`, ni `allow-same-origin`, ni formulaires). La CSP de la page hôte est héritée par `srcdoc` : c'est une raison de plus de n'avoir aucun script.
- **Stockage et empreinte.** Table `app_mockups` (migration 0009, RLS, `MISSION_SCOPED_TABLES`, `PURGE_ORDER`) : une ligne par (mission, version du modèle, écran) avec le contenu, le HTML et l'empreinte (sha256 du JSON canonique de la version du rendu, de la charte et de l'entrée de l'écran). Une maquette dont l'empreinte est inchangée est copiée à la nouvelle version sans appel d'IA ; un changement de statut ne change pas l'empreinte.
- **Exécution.** `POST application/mockups/runs` met un job `app.mockup` en file ; l'exécution est suivie dans `analysis_runs` (genre `app_mockup`) et diffusée comme les autres (`run.progress`). Routes `missions/:id/application/mockups` : `@Can('mission.read_workspace')` ou `model.edit`, `@RequiresPhase('application')`.

## Alternatives écartées

- HTML complet écrit par l'IA : non reproductible, non sûr sans filtre lourd, et le coût en jetons serait élevé.
- Cadre avec `allow-scripts` : permettrait plus de comportements, mais ouvre la voie à l'exécution de code non contrôlé ; la CSP de l'hôte s'applique de toute façon à `srcdoc`.
- Image ou capture de la maquette : pas d'interaction.
- Régénérer toutes les maquettes à chaque version du modèle : coûteux et instable.

## Conséquences

- La maquette n'est jamais la source de vérité : elle se recalcule du modèle ; un écran modifié devient `outdated`.
- Les comportements riches (calculs, validations) ne sont pas simulés ; l'avis « action simulée » le dit.
- Toute évolution du rendu incrémente `MOCKUP_RENDER_VERSION`, ce qui invalide les empreintes.
