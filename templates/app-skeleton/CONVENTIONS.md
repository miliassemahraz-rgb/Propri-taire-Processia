# Conventions du projet (à lire avant toute modification)

Ce fichier s'adresse à l'IA qui étend ce projet. Il fait partie du contexte de chaque appel d'écriture de code. Le projet est **autonome** : aucune dépendance `@processia/*`, aucun socle partagé. Le modèle de l'application (fourni dans la tâche) est la source de l'intention ; ce code en est la réalisation.

## Ce que tu ne modifies jamais

Les fichiers de contrôle sont hors de ta portée ; toute modification est détectée (empreinte) et refusée :

- tout le dossier `checks/` (ESLint, analyse statique, tsconfig de base, Vitest, Playwright, axe-core, liste blanche, secrets, audit) ;
- `allowlist/dependencies.json`, `package.json` et `pnpm-workspace.yaml` de la racine, `eslint.config.mjs`, `prettier.config.mjs`, `vitest.config.ts`, `vitest.int.config.ts`, `e2e/playwright.config.ts`, les `tsconfig*.json` ;
- ne désactive jamais une règle, un test ou un contrôle (`eslint-disable`, `it.skip`, `@ts-ignore`, `any`) pour faire passer un contrôle : corrige le code.

## Structure

```
apps/api   NestJS : main.ts (HTTP) et worker.ts (courriels, conservation)
apps/web   Next.js (App Router), pages en français sous src/app
e2e        Playwright + axe-core
checks     contrôles (intouchable)
```

- Un module Nest par objet métier : `apps/api/src/<objet>/{<objet>.module,service,controller}.ts`. Le module est ajouté à `app.module.ts` (et à `worker.ts` s'il sert le worker).
- Imports relatifs avec l'extension `.js` dans `apps/api` (ESM NodeNext). `apps/web` n'en met pas (résolution Bundler).
- `apps/api` : garde des imports **de valeur** pour les classes injectées et écris `@Inject(Classe)` (Vitest ne génère pas les métadonnées de décorateurs).
- Anglais pour le code (identifiants, énumérations, noms de fichiers), français pour l'interface, les commentaires et les messages.

## Traçabilité du modèle

Chaque objet, écran, rôle et circuit du modèle de l'application est réalisé par un ou plusieurs fichiers de `apps/` (hors tests) qui portent le marqueur `@model <type>:<clé>` dans un commentaire, par exemple `// @model app_entity:dossier`, `// @model app_screen:dossiers`, `// @model app_role:chef`, `// @model app_workflow:cycle`. Les états d'un circuit figurent, entre guillemets et par leur clé, dans un fichier qui porte le marqueur du circuit. Processia vérifie cet inventaire après chaque lot de tâches : un élément du plan sans marqueur fait échouer le contrôle de conformité.

## Base de données

- PostgreSQL via `DbService` (`pg`), **requêtes toujours paramétrées** (`$1`…) : jamais de valeur concaténée dans le SQL.
- Une migration = un nouvel élément de `MIGRATIONS` (`apps/api/src/db/migrations.ts`), nommé `NNNN_nom`. Une migration appliquée n'est jamais modifiée.
- Toute table cloisonnée par `case_id` s'ajoute à `PURGE_ORDER` (`retention.service.ts`) : `app.int.test.ts` échoue sinon. Une exception se justifie dans `PURGE_EXEMPT`.
- `audit_log` est en ajout seul (déclencheur SQL) : n'y fais jamais d'`UPDATE` ni de `DELETE`.

## Droits et routes

- **Chaque route déclare sa politique** : `@Can(action)`, `@Public()`, `@SessionOnly()` ou `@Authenticated()`. `apps/api/src/policy/routes.test.ts` échoue sinon et fige la liste des routes publiques.
- Les droits vivent dans `policy/permissions.ts` (rôle → actions). Une nouvelle action s'ajoute à `ACTIONS` et aux rôles concernés ; elle ne s'invente pas ailleurs.
- Portée des enregistrements : `admin` et `manager` voient tous les dossiers, les autres seulement leurs affectations. Un dossier invisible répond **404** (jamais 403) pour ne pas révéler son existence. Un client externe n'accède qu'à ses dossiers.
- Toute entrée est validée par un schéma zod (`parse(schema, body)`). Les erreurs sont des `AppError` avec un **code stable** (`INVALID_CREDENTIALS`) : l'API ne renvoie jamais de texte d'interface.
- Chaque action métier importante écrit dans le journal : `AuditService.record({ actorId, action, entityType, entityId, caseId, details })`. Dans `details`, uniquement des identifiants et des codes.

## Journaux et secrets

- Pas de `console.*` (sauf `main.ts`, `worker.ts`, `cli/`) : utilise `Logger` de Nest, et ne journalise **jamais** un contenu de dossier, un courriel, un mot de passe, un jeton ou une clé.
- Jamais de secret dans le code ni dans git. Les variables passent par `loadEnv()` (`config/env.ts`) ; toute nouvelle variable est ajoutée au schéma **et** à `.env.example` (valeurs de développement seulement).
- Dépendances : seules celles de `allowlist/dependencies.json`, en version exacte. Si une dépendance manque, ne l'ajoute pas : signale-la dans le rapport de génération.

## Interface et accessibilité (RGAA)

- Aucun texte en dur : tout passe par `t('cle')` (`apps/web/src/i18n`, catalogue `fr.json`). Le type `MessageKey` interdit une clé inconnue. Les noms de clés ne contiennent pas de point. Les textes de courriel vivent dans `notifications/mail-templates.ts`.
- Utilise les composants de `components/ui.tsx` (champ avec étiquette liée, aide, erreur ; groupe de cases ; messages annoncés `alert`/`status` ; tableau avec légende). Un `<h1>` unique par page, `<title>` par page, navigation au clavier, focus visible, texte de lien contenu dans son nom accessible.
- Couleurs uniquement par les variables de la charte (`--color-*`, `branding/branding.ts`) ; la charte est vérifiée par `branding.test.ts` (contrastes AA).
- **Toute page nouvelle est couverte par un test E2E avec `expectNoBlockingA11yViolations(page, nom)`** (aucune violation `serious` ou `critical`), dans chacun de ses états (formulaire ouvert, erreur, vide).

## Fonctions métier (droits, circuits, règles, exceptions, scénarios)

- **Marqueurs** : `// @model <type>:<clé>` dans le fichier qui réalise l'élément ; un droit (sans clé) se désigne par son code en minuscules (`// @model app_permission:prm_08`). Les détails du modèle sont cités entre guillemets dans ce fichier : états et transitions d'un circuit, colonnes d'une règle, champs restreints et rôles délégataires d'un droit, rôles des étapes d'une exception. Un contrôle de Processia vérifie chaque élément.
- **Droits** : un seul tableau (`access/table.ts`) ; les actions des routes en sont tirées (`policy/permissions.ts`). La portée (`all`, `assigned`, `owned`) et les restrictions de champ (`hidden`, `readonly`) s'appliquent côté serveur ; une délégation ne lève jamais une restriction de champ.
- **Circuits** : moteur pur (`workflows/engine.ts`) ; une transition s'exécute sous verrou d'enregistrement, avec l'historique et l'audit dans la même transaction. Rappels et escalades : worker, une alerte par entrée dans l'état. L'horloge se pilote par `asOf`, refusé en production.
- **Règles** : tables de décision pures (`rules/`), un test par ligne.
- **Scénarios** : un test `e2e/tests/*.spec.ts` par chemin de circuit et par exception, précédé de `// @scenario <circuit>:<transition>><transition>…` ou `// @scenario exception:<clé>`.

## Tests

- Unitaires : `*.test.ts` à côté du code (`pnpm test`). Intégration : `*.int.test.ts` avec les services de `compose.yaml` (`pnpm services:up`, puis `pnpm test:int`). E2E : `e2e/tests/*.spec.ts` (`pnpm e2e`).
- Un test par règle métier et par chemin du processus, exceptions comprises. Les tests sont déterministes (horloge et identifiants injectés).

## Dossiers et versions parallèles

Chaque dossier porte `app_version` (version de l'application qui le traite, `APP_VERSION`). Ne le modifie que par une migration de version décidée par le consultant ; l'aiguillage des versions parallèles lit ce champ.

## Commandes

`pnpm check` (lint, typecheck, tests, liste blanche, secrets, analyse statique, audit, empreinte) puis `pnpm test:int` et `pnpm e2e` avant de rendre la main.
