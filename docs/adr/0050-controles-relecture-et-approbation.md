# 0050. Contrôles de Processia, relecture IA et approbation du consultant

- Statut : acceptée
- Date : 2026-12-12
- Références : `docs/specs/increment-2.md` sections 3.1, 3.2, 7 (WP-34) ; ADR 0041, 0046, 0047 ; [PO-410] à [PO-417]

## Contexte

Le code généré passe déjà les contrôles du runner (installation, types, règles, tests, construction). La spécification 3.2 en demande davantage : analyse de sécurité, secrets, dépendances hors liste, contrôle d'accès des routes, conformité au modèle, accessibilité ; et 3.1 une relecture par une seconde IA puis par le consultant, sans laquelle la recette est impossible. L'IA ne doit jamais pouvoir modifier les fichiers de contrôle du squelette.

## Décision

1. **`packages/checks`** (`@processia/checks`) : contrôles statiques de Processia, des fonctions pures sur une carte `chemin → contenu` ; le code généré n'est jamais exécuté. Cinq contrôles : `control_files` (empreinte des fichiers de contrôle face à la référence calculée par Processia sur le squelette, ADR 0041), `secrets` (mêmes règles que `checks/scan-secrets.mjs`, jamais la valeur dans le constat), `dependencies` (liste blanche, versions exactes, aucune dépendance `@processia/*`), `access_control` (chaque route d'un `*.controller.ts` déclare sa politique ; routes publiques fermées ; action connue) et `conformity` (balise `@model <type>:<clé>` dans `apps/**`, états d'un workflow présents ; périmètre `planned` ou `full`, [PO-411]).
2. **Ordre** : les contrôles de Processia passent avant le runner. `control_files` en échec est terminal (`CONTROL_FILES_MODIFIED`, statut `refused`, aucune correction). Tout autre échec statique marque les étapes du runner `skipped` et entre dans la boucle de correction existante (3 tours par contrôle). Le runner gagne l'étape `script check:sast` (et `e2e` si `APPGEN_CHECKS_E2E`, [PO-413]) ; chaque étape reçoit une catégorie normalisée, un échec axe est classé `accessibility`.
3. **Relecture `code.review`** : pipeline distinct (invite, schéma, modèle de la configuration du client, [PO-410]) lancée sur la révision finale une fois les contrôles réussis, état `reviewing`. Entrée : éléments du modèle, différence bornée, catégories de contrôle ; ni plan, ni historique. Sortie : verdict `ok | concerns | blocking` et constats par sévérité ; une vérification sémantique impose la cohérence verdict et constats. La différence est conservée dans S3 (`workspaces/<mission>/diffs/<génération>/<révision>.json`) par le worker, l'API n'a pas besoin de `git`.
4. **Approbation** (`app_generation_approvals`, `app_generation_reviews`, migration 0010, RLS, `MISSION_SCOPED_TABLES`, `PURGE_ORDER`) : l'approbation porte sur une révision précise ; une correction change la révision, l'approbation précédente ne compte plus. Des constats critiques ou élevés exigent `acknowledgeFindings` [PO-414]. La demande de correction (message unique, [PO-415]) fait repasser la génération en `fixing` avec un plafond relevé, puis contrôles et relecture.
5. **Barrière de recette** : `recetteGate` exige statut `completed`, une relecture de la révision de tête et une approbation de cette révision. Exposée par `GET .../recette` et `assertApprovedForRecette` (à appeler avant tout `recette.start`, WP-37).
6. **Aucune modification des fichiers de contrôle par l'IA** : trois couches, le refus tout ou rien des chemins protégés à l'écriture (WP-33), l'empreinte recalculée par Processia à chaque passage, et le test `guards.test.ts` qui garde `CONTROL_FILES` d'`ai` et de `checks` identiques.

## Alternatives écartées

- Exécuter les contrôles de Processia dans le runner : le code d'un contrôle fourni par le projet est le code que l'IA peut modifier ; la référence doit venir de Processia.
- Relecture IA bloquante seule : une IA ne décide pas ; elle informe le consultant, qui décide.
- Un seul modèle pour écrire et relire : la relecture perdrait son indépendance.
- Faire calculer la différence par l'API : elle exigerait `git` et le dépôt côté API.

## Conséquences

- Nouveau paquet `checks` dans la frontière : dépend de `model` et `test-fixtures` ; `appgen` et `apps/api` peuvent l'importer.
- L'estimation d'une première génération gagne un terme de relecture (coût et jetons dans `estimate.ts`).
- La convention `@model` est ajoutée à `templates/app-skeleton/CONVENTIONS.md` et aux invites d'écriture.
- Dettes : pas d'audit des dépendances dans le runner [PO-412] ; e2e du runner désactivé [PO-413] ; référence d'empreinte liée à la version courante du squelette [PO-417].
