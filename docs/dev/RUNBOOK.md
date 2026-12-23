# Runbook : lancer, tester, réinitialiser

## Prérequis

- Node.js >= 22.12 (`.nvmrc` : 22) ; pnpm 10 via corepack (`corepack enable`) ; Docker avec Compose v2.

## Premier démarrage

```bash
corepack enable
pnpm install
cp .env.example .env        # valeurs de développement, aucun secret réel
pnpm services:up            # docker compose up -d --wait
pnpm build                  # nécessaire une fois pour `pnpm dev` et les builds des unités
pnpm dev                    # web :3000, API :3001, collab :3002
curl localhost:3001/health  # {"db":"ok","s3":"ok"}
```

## Lanceur local (essai sur un poste, Windows ou Linux)

Pour essayer la plateforme sur un poste sans suivre les étapes une à une :

- **Windows** : WSL 2 avec Ubuntu (`wsl --install -d Ubuntu`), Docker Desktop avec l'intégration WSL activée pour Ubuntu (Settings > Resources > WSL integration). Double-cliquer sur `scripts/local/processia.cmd` (le fichier seul suffit) : il clone le dépôt dans `~/processia` côté Ubuntu s'il n'y est pas, puis lance `scripts/local/processia-local.sh`. `processia.cmd stop` arrête les services Docker, `processia.cmd status` affiche leur état.
- **Linux** : `bash scripts/local/processia-local.sh` (`stop`, `status`).
- Le script installe ce qui manque (git, xmllint, polices, Node 22 par nvm, pnpm par corepack, Chromium des exports PDF ; `sudo` demandé au besoin), met le code à jour (`git pull` si l'arbre est propre), crée `.env` à partir de `.env.example` avec des secrets aléatoires (`SESSION_SECRET`, `COLLAB_JWT_SECRET`, `MASTER_KEY` : garder ce fichier, `MASTER_KEY` chiffre les clés IA enregistrées), démarre les services, migre, charge les comptes de développement (une fois), construit, construit l'image du runner (une fois), puis lance API, worker, coédition, runner et web (en mode production) et ouvre http://localhost:3000. État et journaux : `.processia-local/` (ignoré par git). Ctrl+C ou la fermeture de la fenêtre arrête les processus ; les services Docker restent démarrés.
- **IA réelle** : la clé n'est ni dans le script ni dans `.env` ; la saisir dans Administration > Fournisseur IA (clé, modèles, politique de données acceptée). Le budget de génération reste `APPGEN_BUDGET_EUR` (20 € par défaut).
- Réservé à un essai local : mot de passe public des comptes de développement, pas de TLS. Ne jamais exposer cette installation sur un réseau.

### Dans GitHub Codespaces (essai dans le cloud, gratuit dans le quota de GitHub)

- Sur la page du dépôt : **Code > Codespaces > Create codespace on main** (machine 4 cœurs et 16 Go, imposée par `.devcontainer/devcontainer.json` : Docker, Node 22, `gh`). Dans le terminal du Codespace : `bash scripts/local/processia-local.sh`.
- Le lanceur détecte Codespaces (`CODESPACES`, `CODESPACE_NAME`) : il écrit dans `.env` `WEB_ORIGIN`, `COLLAB_PUBLIC_URL` et `S3_PUBLIC_ENDPOINT` vers les adresses `https://<codespace>-<port>.app.github.dev`, remplace le mot de passe public des comptes de démonstration par des mots de passe aléatoires (`scripts/local/instance-passwords.mjs`, une fois ; liste dans `.processia-local/comptes.txt`, lecture réservée), puis rend publics les ports 3002 (coédition, protégée par jeton) et 9000 (téléchargements par URL signée). Le port 3000 (web et API) reste **privé** : seul le propriétaire du Codespace, connecté à GitHub, l'ouvre.
- Le Codespace se met en veille après une période d'inactivité (réglable dans les paramètres GitHub, Codespaces) : relancer la commande ; base et fichiers sont conservés tant que le Codespace existe. Le quota gratuit mensuel est celui du compte GitHub. Données fictives uniquement.

## Services (docker compose)

| Service       | Port                          | Rôle                                                                                |
| ------------- | ----------------------------- | ----------------------------------------------------------------------------------- |
| postgres (17) | 5432                          | bases `processia` et `processia_test` (utilisateur et mot de passe `processia`)     |
| minio         | 9000 (S3), 9001 (console)     | buckets privés `processia-sources` et `processia-artifacts`, créés par `minio-init` |
| mailpit       | 1025 (SMTP), 8025 (interface) | boîte mail de développement                                                         |

- État : `docker compose ps` ; journaux : `docker compose logs -f <service>`.
- **Image MinIO** : les images officielles `minio/minio` ne sont plus sur Docker Hub. Par défaut, le fork `pgsty/minio` est utilisé. Pour l'image officielle : `MINIO_IMAGE=quay.io/minio/minio:latest pnpm services:up` (ou la mettre dans `.env`).
- **Profil `apps`** : `docker compose --profile apps up -d --wait --build` lance aussi api, collab et web en conteneurs de développement (`apps/*/Dockerfile.dev`, code copié dans l'image : reconstruire après une modification). Au quotidien, préférer `pnpm dev` sur l'hôte.
- Les scripts d'initialisation de postgres (`docker/postgres/`) ne s'exécutent qu'à la création du volume.

## Tests

```bash
pnpm lint && pnpm typecheck && pnpm test     # avant chaque fin de WP
pnpm services:up && pnpm test:int            # intégration (services requis)
pnpm e2e                                     # E2E : build web + API, base processia_test remise à l'état du seed, Playwright
```

**CI GitHub (WP-27).** `.github/workflows/ci.yml`, job `check` : installation, `xmllint` et `fonts-liberation`, lint, typecheck, test, Chromium Playwright, `docker compose up -d --wait`, test:int, build, E2E, `pnpm acceptance`, puis (en cas d'échec) rapports Playwright et journaux des services. Les variables d'environnement du job reprennent `.env.example` (`DATABASE_TEST_URL` vers `processia_test`) ; `AUTH_RATE_LIMIT_PER_MINUTE` est posée par les configurations Playwright ; `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` n'est pas définie (Chromium vient de `playwright install`). Pour la rejouer à la main, dans le même ordre : chaque commande de ce fichier. Le premier passage réel est à surveiller : voir `docs/wp/WP-27.md`.

**Navigateur Playwright.** En CI, `pnpm --filter @processia/e2e exec playwright install --with-deps chromium`. Dans un environnement où Chromium est déjà installé (cas des agents), ne pas lancer `playwright install` : définir `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium`. Les traces sont désactivées (`trace: 'off'`). Pour viser un serveur déjà lancé : `E2E_BASE_URL=http://localhost:3000` (la base de test n'est alors pas préparée). `pnpm e2e` démarre l'API sur `processia_test` (port 3001, qui doit être libre) et le web (port 3000) ; il n'utilise pas la base de développement. **Base dédiée aux tests d'intégration** : si `.env` pointe `DATABASE_TEST_URL` vers une base dédiée (`processia_wpXX`), `e2e:prepare` la remettrait à zéro à la place de `processia_test`, que l'API des E2E utilise pourtant : exporter `DATABASE_TEST_URL=postgres://processia:processia@localhost:5432/processia_test` avant `pnpm e2e` (les variables d'environnement l'emportent sur `.env`). Les arguments après `--` de `pnpm e2e` ne filtrent pas les fichiers : pour un seul fichier, `pnpm --filter @processia/e2e exec playwright test tests/z-diagnostic.spec.ts --trace off` après `pnpm exec turbo run build --filter=@processia/web --filter=@processia/api --filter=@processia/collab`. `E2E_SCREENSHOT=1 pnpm e2e` régénère `docs/wp/WP-07-dashboard.png` et `docs/wp/WP-13-analyse.png`. Le worker pg-boss (lecture des documents, extraction) est lancé par `e2e/global-setup.ts` sur la base de test ; `pnpm e2e` exige donc aussi que `apps/api` soit construit (c'est le cas).

## Comptes de développement et connexion locale

`pnpm db:migrate && pnpm db:seed` crée cinq comptes, tous avec le **mot de passe de développement** `Processia-dev-2026!` (valeur publique, réservée au développement local ; `db:seed` refuse de tourner en production) :

| Courriel                       | Rôle global            |
| ------------------------------ | ---------------------- |
| `admin@processia.local`        | administrateur         |
| `responsable@processia.local`  | responsable de mission |
| `consultante1@processia.local` | consultant             |
| `consultant2@processia.local`  | consultant             |
| `validateur@processia.local`   | validateur client      |

La double authentification est obligatoire et n'est pas pré-enrôlée : à la première connexion (`POST /auth/login`), l'API répond `mfa_enroll`. `POST /auth/mfa/enroll` renvoie le QR code et la clé de saisie manuelle ; `POST /auth/mfa/confirm` valide le premier code et renvoie les 10 codes de secours (affichés une seule fois). Sans application d'authentification, `pnpm --filter @processia/api build && pnpm --filter @processia/api dev:totp admin@processia.local` affiche le code courant d'un compte déjà enrôlé (développement uniquement).

- Le cookie de session `__Host-sid` est `Secure` : les navigateurs l'acceptent sur `http://localhost`, mais pas sur une autre adresse en HTTP. Avec `curl`, ajouter `-k` n'y change rien : lire `Set-Cookie` et renvoyer `Cookie` à la main, plus l'en-tête `x-csrf-token` (valeur `csrfToken` des réponses) sur chaque requête non GET.
- Un compte verrouillé (6 échecs) se débloque seul au bout de 15 minutes ; en développement : `UPDATE users SET locked_until = NULL, failed_login_count = 0 WHERE email = '...'`.
- Invitations : `POST /invitations` (administrateur) envoie un courriel visible dans Mailpit (http://localhost:8025) ; le lien est `WEB_ORIGIN/invitations/<jeton>` (72 h, usage unique), accepté par `POST /invitations/:token/accept`.
- L'API se connecte avec `DATABASE_APP_URL` (rôle `processia_app`, soumis à la RLS), plus avec `DATABASE_URL`.

## Worker et dépôt de documents (WP-11)

- `pnpm dev` lance l'API ; les tâches asynchrones (extraction de documents) ne sont consommées que par le worker : `pnpm --filter @processia/api dev:worker` (ou `start:worker` après `pnpm build`). Sans worker, un document déposé reste en statut `pending`.
- La file pg-boss vit dans le schéma `pgboss` de PostgreSQL ; elle est créée au premier démarrage avec le rôle propriétaire (ADR 0016).
- Dépôt : `POST /missions/:id/sources/documents` (multipart, champ `file`, 50 Mo, PDF, DOCX, XLSX, PNG, JPEG, TXT, MD). Progression : `GET /missions/:id/runs/:runId` ou le canal `mission_messages`.
- Les tests d'intégration des sources démarrent leur propre consommateur ; ils exigent PostgreSQL et MinIO (`pnpm services:up`).

## Analyse : extraction du pilote (WP-12)

- « Analyser » : `POST /missions/:id/analysis/extractions` (corps `{}` : fige la description, ou `{ "sourceId": "…" }` : source déjà lisible). Le job `analysis.extraction` est consommé par le worker ; suivi par `GET /missions/:id/runs/:runId`. Une seule extraction à la fois par mission (409).
- Sans clé IA, le fournisseur factice rejoue le **scénario du pilote** (`packages/test-fixtures/src/pilot.ts`) : collez `PILOT_DESCRIPTION` dans la description du métier pour obtenir les 14 macroprocessus, les 8 acteurs et les 4 parties prenantes du CDC 8. Un autre texte ne produit aucun candidat.
- Les tests d'acceptation sont dans `apps/api/src/analysis/extraction.int.test.ts` (`pnpm exec vitest run --config vitest.int.config.ts apps/api/src/analysis`).

## Questionnement guidé et hypothèses (WP-14)

- Routes (toutes sous `/missions/:id`) : `GET questions` ; `POST questions/generate` (pipeline `questions`), `questions/:questionId/answer` (corps `{ text }` : source `answer` puis `answer.integrate`), `questions/:questionId/skip`, `questions/stop` ; `POST hypotheses/generate`, `POST summary/generate` (`deliverable.summary`) ; `POST elements/:elementId/decision` (corps `{ decision: 'accept' }`, `{ decision: 'correct', correction }` ou `{ decision: 'reject', reason? }` ; 409 `ALREADY_DECIDED` si l'élément est déjà décidé).
- Les quatre genres d'exécution (`questions`, `hypotheses`, `summary`, `answer`) passent par la file pg-boss `analysis.guided`, donc par le worker ; suivi par `GET runs/:runId` ou `run.progress`. Une seule exécution de chaque genre à la fois (409 `GUIDED_IN_PROGRESS`).
- Avec le fournisseur factice, les scénarios du pilote (`packages/test-fixtures/src/pilot-guided.ts`) répondent : analysez `PILOT_DESCRIPTION`, générez les questions (la première est celle sur l'environnement du métier), puis répondez avec `PILOT_ANSWER_ENVIRONMENT`, `PILOT_ANSWER_SAISIE` ou `PILOT_ANSWER_IMPUTATION` pour obtenir des éléments cités ; les cinq hypothèses viennent de `PILOT_HYPOTHESES`.
- Tests d'acceptation : `apps/api/src/analysis/guided.int.test.ts` (`pnpm exec vitest run --config vitest.int.config.ts apps/api/src/analysis/guided.int.test.ts`) et `e2e/tests/z-questionnement.spec.ts` (`E2E_SCREENSHOT=1` régénère `docs/wp/WP-14-questionnement.png`).

## Livrables et exports (WP-15)

- Page `/missions/<id>/livrables` (lien « Voir les 4 livrables » de l'espace Analyse) : aperçu des 4 livrables et boutons d'export Word, PDF, Excel.
- Routes (sous `/missions/:id`) : `GET deliverables[?version=]` (aperçu, sans hypothèse) ; `GET exports` ; `POST exports` (corps `{ "format": "docx" | "pdf" | "xlsx" }`, tâche `export.create` du worker, suivi par `GET runs/:runId`) ; `GET exports/:artifactId/download-url` (URL présignée, 5 minutes). Le validateur reçoit 403.
- Le PDF est rendu par Chromium dans le **worker** : définir `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` (ex. `/opt/pw-browsers/chromium`) ou installer le navigateur Playwright ; la cible `worker` du `Dockerfile` l'embarque (voir « Images de production »).
- Tests : `packages/exports/src/exports.test.ts` (unitaire : DOCX relu avec mammoth, XLSX avec exceljs), `packages/exports/src/pdf.int.test.ts` et `apps/api/src/exports/exports.int.test.ts` (Chromium et `pnpm services:up` requis), `e2e/tests/z-livrables.spec.ts`. `WP15_SAMPLES_DIR=<dossier>` écrit les échantillons ; `E2E_SCREENSHOT=1` régénère `docs/wp/WP-15-livrables.png`.

## Validation, commentaires et courriels (WP-16)

- Routes (sous `/missions/:id`) : `GET submissions`, `GET submissions/preview?kind=`, `POST submissions` (corps `{ "kind": "analysis_dossier", "comment": "…" }`), `GET submissions/:sid[/document|/elements]`, `POST submissions/:sid/{withdraw|replace|validate|exports}`, `GET submissions/:sid/exports/:artifactId/download-url`, `GET|POST comments`, `POST comments/:cid/resolve`, `GET notices`, `POST notices/seen` ; hors mission : `GET /notifications`, `POST /notifications/read`. Le validateur ne lit que la version figée de ses soumissions.
- `GET /missions/:id/mapping` répond `409 PHASE_LOCKED` tant que le dossier d'analyse n'est pas validé (`@RequiresPhase('mapping')`).
- Les courriels (soumission, validation, signalement après validation) partent du **worker** (boîte d'envoi relevée chaque seconde) : sans worker, ils restent en attente. Mailpit : http://localhost:8025. **Reprise (WP-27, ADR 0037)** : un envoi qui échoue (SMTP arrêté) est retenté après 30 s, 1, 2 puis 4 minutes ; au cinquième échec le courriel est abandonné et journalisé (`notifications.email_attempts`, `email_next_attempt_at`). Pour l'essayer à la main : `docker compose stop mailpit`, provoquer une soumission, `docker compose start mailpit` : le courriel part au prochain essai.
- Tests d'intégration : `apps/api/src/validation/validation.int.test.ts` (worker dans le processus, Chromium, MinIO, Mailpit). Pour ne pas se heurter à d'autres sessions qui partagent PostgreSQL, créer une base dédiée (`CREATE DATABASE processia_x OWNER processia` et `GRANT CONNECT, TEMP ON DATABASE processia_x TO processia_owner, processia_app`) et pointer `DATABASE_TEST_URL` vers elle dans `.env` ; les E2E, eux, visent toujours `processia_test` (`e2e/test-env.ts`).

## Cartographie : enchaînements des processus (WP-17)

- Page `/missions/<id>/cartographie` (onglet « Cartographie ») : tant que le dossier d'analyse n'est pas validé (phase `analysis`), elle indique que la cartographie est verrouillée ; ensuite elle liste les 45 processus du pilote par macroprocessus, avec « Construire », « Détailler » (niveau 3 d'une tâche), « Tout confirmer » et « Tout écarter ».
- Routes (sous `/missions/:id/mapping`, toutes en `@RequiresPhase('mapping')` : 409 `PHASE_LOCKED` avant la validation, 403 pour le validateur) : `GET processes` (processus, état, dernier lot) ; `POST flows` (corps `{}` : tous les processus sans enchaînement ; `{ "processIds": [...] }` ; ou `{ "detailTaskIds": [...] }` pour le niveau 3) ; `POST processes/:processId/decision` (corps `{ "decision": "accept" | "reject", "taskId"? }`). Le lot est le job `analysis.flow` du worker (genre `process_flow`), suivi par `GET /missions/:id/runs/:runId` ou `run.progress` ; 409 `FLOW_IN_PROGRESS` (un lot à la fois) et `NOTHING_TO_BUILD`.
- Pour tester à la main : analyser `PILOT_DESCRIPTION`, soumettre le dossier (`POST submissions`, `{ "kind": "analysis_dossier" }`), le faire valider par `validateur@processia.local` (`POST submissions/:sid/validate`), puis `POST mapping/flows`. Le fournisseur factice répond avec `packages/test-fixtures/src/pilot-flow.ts` : environ 430 hypothèses pour les 45 processus ; « Relance des pièces manquantes » (processus « Relances clients », P04) se détaille avec `detailTaskIds`.
- Tests : `packages/ai/src/flow/flow.test.ts` (unitaire), `apps/api/src/mapping/flow.int.test.ts` (intégration : worker dans le processus, Chromium pour les exports joints à la soumission, MinIO, Mailpit), `e2e/tests/z-cartographie.spec.ts` (`E2E_SCREENSHOT=1` régénère `docs/wp/WP-17-cartographie.png`).

## Cartographie : visionneuse (WP-19)

- Page `/missions/<id>/cartographie`, onglet « Visionneuse » (par défaut) : fil d'Ariane L0 à L3, vues « Vue simplifiée » (mode simple), « BPMN complet » (mode expert, `bpmn-js` `NavigatedViewer`) et « Alternative textuelle », panneau de l'élément sélectionné (entrées, sorties, responsable, règles, indicateurs, sources avec la visionneuse de source, commentaires internes). L'onglet « Enchaînements des processus » est la page de WP-17.
- Route : `GET /missions/:id/bpmn/:diagramId?version=` (`L0`, `L1:<id>`, `L2:<id>`, `L3:<id>` ; réponse `{ diagram, version, xml }`), `@RequiresPhase('mapping')`, 403 pour le validateur. Lire la tête par un membre enregistre les positions nouvelles dans une version de cause `layout` (ADR 0026).
- Pour voir des diagrammes réels : suivre la section WP-17 (analyser `PILOT_DESCRIPTION`, soumettre, valider, `POST mapping/flows`), puis ouvrir la page.
- Tests : `packages/bpmn/src/outline.test.ts` (cohérence plan structuré / BPMN), `packages/model/src/ops/outline.test.ts`, `apps/web/src/lib/mapping.test.ts`, `apps/api/src/cartography/cartography.int.test.ts` (PostgreSQL), `e2e/tests/z-visionneuse.spec.ts` (`E2E_SCREENSHOT=1` régénère `docs/wp/WP-19-visionneuse.png`).

## Cartographie : modification par dialogue (WP-20)

- Panneau « Modifier par dialogue » sous le panneau de l'élément (page Cartographie, onglet « Visionneuse »). Exemple avec le pilote enchaîné : ouvrir le niveau 2 d'un processus, écrire « ajoute une validation par le chef de mission après la révision », lire l'aperçu avant/après, « Appliquer » ou « Abandonner ». Le fournisseur factice reconnaît six consignes types (`packages/test-fixtures/src/pilot-edit.ts`).
- Routes (sous `/missions/:id`, `@RequiresPhase('mapping')`) : `GET dialogue`, `POST dialogue/messages` (corps `{ "text", "focus": { "diagram", "selectedId"? } }`), `POST dialogue/proposals/:proposalId/regenerate` ; applications par `GET|POST proposals/:id[/apply|/discard]` (WP-08). Le validateur reçoit 403.
- Tests : `packages/ai/src/edit/edit.test.ts`, `packages/model/src/ops/removal.test.ts`, `apps/web/src/lib/dialogue.test.ts`, `apps/api/src/dialogue/dialogue.int.test.ts` (PostgreSQL), `e2e/tests/z-dialogue.spec.ts` (`E2E_SCREENSHOT=1` régénère `docs/wp/WP-20-dialogue.png`).

## Validation de l'AS-IS et diagnostic (WP-21)

- Soumettre l'AS-IS : page Cartographie, encadré « Valider l'AS-IS » (« Soumettre l'AS-IS au validateur » ; les enchaînements non confirmés sont listés comme hypothèses exclues), ou `POST /missions/:id/submissions` avec `{ "kind": "as_is" }` (phase `mapping` requise). Le validateur lit la cartographie de la version figée (onglet « Cartographie » du portail : vues simplifiée et textuelle, commentaires par élément) et valide en bloc : la mission passe en phase `transformation`.
- Routes (sous `/missions/:id`) : `GET submissions/:sid/mapping` (soumission `as_is` : modèle figé, sans hypothèse, constat ni optimisation) ; `GET submissions/:sid/bpmn/:diagramId` (WP-27 : BPMN 2.0 du même modèle figé, lu par le validateur dans la vue « BPMN complet » ; mise en page recalculée, rien d'écrit) ; `GET diagnostic` (périmètre, nombre de constats, dernière exécution) ; `POST diagnostic/runs` (job `analysis.diagnostic` du worker : détecteurs déterministes, puis un appel `diagnostic` par macroprocessus ; suivi par `GET runs/:runId` ou `run.progress`) ; les constats se décident par `POST elements/:elementId/decision` (`accept` ou `reject`). Les routes du diagnostic répondent `409 PHASE_LOCKED` avant la validation de l'AS-IS, `403` au validateur, `409 DIAGNOSTIC_IN_PROGRESS` pendant une exécution.
- Page `/missions/<id>/diagnostic` (lien « Diagnostic » de la navigation) : constats par famille (gaspillages, flux et délais, organisation, risques et conformité), justification, origine (règle automatique ou IA), localisation (lien vers la visionneuse, élément sélectionné), « Confirmer » et « Rejeter ».
- Pour tester à la main : suivre la section WP-17 jusqu'aux enchaînements, confirmer les processus (`POST mapping/processes/:id/decision`), soumettre l'AS-IS, le faire valider par `validateur@processia.local`, puis lancer le diagnostic. Le fournisseur factice répond avec `packages/test-fixtures/src/pilot-diagnostic.ts` (constats scriptés des macroprocessus P04, P05, P06, P10 et P13, sur les quatre familles).
- Tests : `packages/diagnostic/src/detectors.test.ts` et `build.test.ts` (six détecteurs, positif et négatif), `packages/ai/src/diagnostic/diagnostic.test.ts`, `apps/api/src/diagnostic/pilot-diagnostic.test.ts` (critères 3 et 4 sur le pilote, sans base), `apps/api/src/diagnostic/diagnostic.int.test.ts` (PostgreSQL, MinIO, Mailpit, Chromium ; critère 1 de bout en bout), `apps/web/src/lib/diagnostic.test.ts`, `e2e/tests/z-diagnostic.spec.ts` (`E2E_SCREENSHOT=1` régénère `docs/wp/WP-21-validation-asis.png` et `WP-21-diagnostic.png`).

## TO-BE (préparation) : optimisations (WP-22)

- Page `/missions/<id>/to-be` (lien « TO-BE (préparation) ») : constats confirmés, « Proposer des optimisations », liste (gain avec hypothèses de calcul dépliables, effort, dépendances, éléments modifiés, « Voir avant / après »), matrice gain × effort (dessin SVG et tableau équivalent), « Confirmer » et « Rejeter », « Soumettre le TO-BE au validateur », dialogue d'ajustement (effort, hypothèse de gain, dépendance).
- Routes (sous `/missions/:id`, `@RequiresPhase('transformation')`, 403 pour le validateur) : `GET optimisations` ; `POST optimisations/runs` (job `analysis.optimisations`, 409 `OPTIMISATIONS_IN_PROGRESS` et `NOTHING_TO_OPTIMISE`) ; `POST optimisations/:id/confirm` (409 `DEPENDENCY_CYCLE`) ; `GET|POST optimisations/dialogue[/messages|/proposals/:pid/regenerate]` (fil `transformation`) ; rejet par `POST elements/:id/decision`. `GET submissions/preview?kind=to_be` et `POST submissions {kind:'to_be'}` répondent un blocage `NO_OPTIMISATION`, `DEPENDENCY_CYCLE`, `OPTIMISATION_CONFLICT` ou `DEPENDENCY_NOT_CONFIRMED`.
- Pour tester à la main : suivre la section WP-21 jusqu'au diagnostic, confirmer des constats, puis lancer la proposition. Consignes du fournisseur factice : « l'effort de OPT-02 est de 3 parce que… », « le volume annuel de OPT-02 est de 600 », « OPT-03 dépend de OPT-01 », « OPT-03 ne dépend plus de OPT-01 ».
- Tests : `packages/diagnostic/src/gains.test.ts` et `optimisations.test.ts`, `packages/model/src/ops/optimisations.test.ts`, `apps/api/src/optimisations/pilot-optimisations.test.ts` (sans base), `apps/api/src/optimisations/optimisations.int.test.ts` (PostgreSQL, MinIO, Mailpit, Chromium), `apps/web/src/lib/optimisations.test.ts`, `e2e/tests/z-optimisations.spec.ts` (`E2E_SCREENSHOT=1` régénère `docs/wp/WP-22-optimisations.png`).

## Validation du TO-BE (WP-23)

- Le validateur ouvre `/missions/<id>/validation` : la soumission `to_be` affiche une carte par optimisation (dépendances, optimisations refusées en cascade, gain, effort), « Accepter » / « Refuser » avec commentaire facultatif, une boîte annonçant la cascade avant tout refus qui en entraîne d'autres, « Acceptée sous réserve de … », puis « Clore la validation du TO-BE ». Le consultant lit la même vue et, après un refus direct, « Proposer une alternative » ; il la confirme sur la page TO-BE (préparation) puis soumet la manche suivante (les décisions déjà prises restent).
- Routes (sous `/missions/:id`) : `GET submissions/:sid/to-be` (vue et blocages de clôture), `GET submissions/:sid/to-be/optimisations/:oid/cascade`, `POST submissions/:sid/to-be/optimisations/:oid/decision` (`{ value, comment?, cascadeIds? }`), `POST submissions/:sid/to-be/close` (validateur, `submission.decide`) ; consultant : `POST optimisations/:oid/alternative` (`@RequiresPhase('transformation')`). Raisons de 409 : `CASCADE_CHANGED`, `DEPENDENCY_REJECTED`, `ALTERNATIVE_EXCLUSIVE`, `CLOSURE_BLOCKED`, `TOBE_CLOSED`, `NOT_REJECTED_DIRECTLY`, `ALTERNATIVE_EXISTS`, `COMPOSITION_FAILED`.
- Après la clôture, la tête est le TO-BE (version de cause `to_be_composition`) ; ses diagrammes se lisent par `GET bpmn/L0?version=<v>`.
- Clôture refusée (409 `CLOSURE_BLOCKED` ou `COMPOSITION_FAILED`) : `details` nomme les optimisations en cause (`blockers[].optimisation`, `dependencies`, `optimisation`) et l'interface du validateur affiche un message guidé (WP-27, zone `tobe-close-guidance`) ; aucun TO-BE n'est créé.
- Tests : `packages/model/src/ops/tobe.test.ts`, `apps/api/src/optimisations/pilot-tobe.test.ts` (sans base, XSD par `xmllint`), `apps/api/src/validation/tobe.int.test.ts` (PostgreSQL, MinIO, Mailpit, Chromium), `apps/web/src/lib/tobe.test.ts`, `e2e/tests/z-validation-tobe.spec.ts` (`E2E_SCREENSHOT=1` régénère `docs/wp/WP-23-validation-tobe.png`).

## Modèle de l'application (WP-28)

- Méta-modèle dans `packages/model/src/app` (`AppModel`, douze types `app_*`, `applyAppChangeSet`, `checkAppCoherence`, `diffAppModel`, `rebaseAppChangeSet`, `buildAppRollback`, fabriques de test `buildApp*`) ; persistance dans `apps/api/src/application` (`AppModelService`, tables `app_models` et `app_model_versions`, migration `0006_app_models`) ; ADR 0038 et 0039. Aucune route HTTP ni interface dans ce lot (WP-29).
- Phase `application` : la clôture de la validation du TO-BE (`POST submissions/:sid/to-be/close`) y fait passer la mission ; `@RequiresPhase('application')` verrouille une route (409 `PHASE_LOCKED`) jusqu'à là. Pour essayer à la main : `update missions set phase = 'application' where id = '<mission>'` (la base ne l'interdit pas ; l'API refuse un retour à `transformation` après une clôture du TO-BE).
- Écrire dans le modèle depuis un test ou un module : `AppModelService.commit(missionId, changeSet, { userId, actor })` ou `commitInTx` dans une transaction `withMission`. Le modèle du pilote écrit à la main (`buildPilotAppModel(toBe)`, `packages/test-fixtures/src/pilot-app.ts`) se construit sur le TO-BE du pilote : `buildPilotToBe()` (`apps/api/src/testing/pilot-tobe.ts`, fournisseur factice, une seconde environ).
- Tests : `packages/model/src/app/**/*.test.ts` (schémas, `applyAppChangeSet`, cohérence, différence, rebasage, retour arrière, références), `apps/api/src/application/pilot-app.test.ts` (modèle du pilote, sans base), `apps/api/src/application/app-model.int.test.ts` (PostgreSQL : versions, rebasage, retour arrière, RLS, phase), `packages/db/src/db.int.test.ts` (RLS de `app_models` et `app_model_versions`, 7 migrations), `apps/api/src/retention/purge-order.test.ts`, `apps/api/src/validation/tobe.int.test.ts` (phase après la clôture).

## Rapport de mission, Excel complet et export BPMN (WP-24)

- Page `/missions/<id>/exports` (lien « Exports ») : versions projetées (AS-IS validé, TO-BE recomposé ou tête), boutons « Rapport en Word / PDF / Excel » (tâche `export.create` du worker, suivie par `run.progress`), liste des fichiers produits, et « Télécharger le ZIP BPMN de l'AS-IS » / « du TO-BE ».
- Routes (sous `/missions/:id`, 403 pour le validateur) : `GET exports/overview` ; `GET exports/report` (rapports produits) ; `POST exports/report` (corps `{ "format": "docx" | "pdf" | "xlsx" }`, `@RequiresPhase('transformation')` : 409 `PHASE_LOCKED` tant que l'AS-IS n'est pas validé) ; `GET exports/bpmn.zip?scope=as_is|to_be` (`@RequiresPhase('mapping')` ; 409 tant que la version demandée n'existe pas : AS-IS non validé, TO-BE non clos). Le téléchargement du rapport passe par `GET exports/:artifactId/download-url`.
- Le rapport contient cinq parties (analyse, AS-IS avec images L0 à L2, diagnostic, TO-BE, gains) ; le classeur Excel reprend tous les tableaux du dossier d'analyse, puis « Constats », « Optimisations », « Décisions », « Matrice gain-effort », « Gains », « Hypothèses de calcul ». Le worker exige Chromium (images, PDF) et une police sans empattement (`Liberation Sans`).
- Pour tester à la main : suivre la section WP-23 jusqu'à la clôture de la validation du TO-BE (ou s'arrêter avant : le rapport signale alors « validation non close »), puis ouvrir la page Exports.
- Échantillons : `WP24_SAMPLES_DIR=<dossier>` avec `report.int.test.ts` écrit le rapport DOCX, PDF, XLSX et les deux ZIP BPMN du pilote ; `E2E_SCREENSHOT=1` régénère `docs/wp/WP-24-exports.png`.
- Tests : `packages/exports/src/report.test.ts` (unitaire : cinq parties, images, déterminisme, Excel), `packages/exports/src/modeler.int.test.ts` (aller-retour dans le `Modeler` de bpmn-js, Chromium requis), `apps/api/src/exports/report.int.test.ts` (PostgreSQL, MinIO, Mailpit, Chromium, `xmllint` pour le XSD), `apps/web/src/lib/exports.test.ts`, `e2e/tests/z-exports.spec.ts`.

### Export BPMN : ouverture manuelle dans Camunda Modeler et demo.bpmn.io (WP-24, critère 4)

Vérification **manuelle**, à faire avec un poste graphique (les agents n'en ont pas) :

1. Télécharger les deux archives depuis la page Exports, ou `curl` avec la session (voir « Comptes de développement ») : `GET /missions/<id>/exports/bpmn.zip?scope=as_is` puis `scope=to_be`.
2. Décompresser. Chaque diagramme est un fichier : `L0.bpmn` (macroprocessus), `L1-<id>.bpmn`, `L2-<id>.bpmn`, `L3-<id>.bpmn`, plus `cartographie-complete.bpmn` (tous les diagrammes dans un seul fichier, ouvert sur le niveau 0).
3. **Camunda Modeler** (8.x ou 5.x, schéma BPMN générique) : Fichier › Ouvrir, choisir `L0.bpmn`, puis un fichier `L2-….bpmn` et `cartographie-complete.bpmn`. Attendu : aucun message d'erreur ni de « contenu non analysable », couloirs (acteurs), tâches, passerelles et événements affichés, activités d'appel du niveau 0 repérables par leur symbole « + ». L'extension `processia` n'est pas affichée (elle est ignorée).
4. **demo.bpmn.io** : glisser le même fichier dans la page. Attendu : identique (aucun avertissement).
5. Joindre une capture au rapport du WP (la capture `docs/wp/WP-24-modeler.png` du dépôt vient du `Modeler` de bpmn-js, moteur commun aux deux outils, et non de l'application de bureau).

## Sécurité, journaux et conservation (WP-25)

- **En-têtes** : l'API pose helmet (CSP `default-src 'none'`, HSTS, nosniff, pas de `X-Powered-By`) ; le web pose une CSP à nonce par page (`apps/web/src/proxy.ts`, `apps/web/src/lib/csp.ts`) et les en-têtes fixes de `next.config.ts`. Une dépendance qui évalue du code (`eval`, `new Function`) est bloquée par la CSP : la console du navigateur signale « Content Security Policy » ; en développement `next dev` autorise `unsafe-eval`, pas `next start`. Pour examiner : `curl -sI http://localhost:3000/connexion` et `curl -sI http://localhost:3001/health`.
- **Journaux** : JSON pino sur la sortie standard (`service` : `api`, `worker`, `collab`). Un accès HTTP s'écrit `{"event":"http","method","route":"/missions/:missionId/…","status","durationMs","userId","missionId"}` : jamais l'URL réelle, le corps ni les cookies. `LOG_LEVEL=silent` les éteint ; `pino-pretty` n'est pas installé (lire avec `jq`).
- **Politique des routes** : `pnpm exec vitest run apps/api/src/policy/routes.test.ts` énumère toutes les routes et échoue si l'une n'a ni `@Can`, ni `@Public`, ni `@SessionOnly`, ni `@Authenticated`.
- **Conservation et purge** (administrateur seulement) : page `/administration/conservation` (lien « Conservation »), ou `GET /admin/retention`, `PUT /missions/:id/retention` (corps `{ "retentionUntil": "2027-06-30T00:00:00Z" | null }`), `POST /missions/:id/purge` (corps `{ "confirmName": "<nom exact de la mission>" }`). La purge supprime toutes les lignes de la mission, ses objets S3 (préfixe `missions/<id>/` des deux buckets) et ses documents Yjs ; elle est refusée (409) pendant une exécution. Trace : `select * from audit_log where action = 'mission.purged'`. Le test `apps/api/src/retention/retention.int.test.ts` crée sa propre mission : il ne touche pas à la mission du seed (MinIO est partagé).
- **E2E** : `e2e/tests/z-durcissement.spec.ts` (en-têtes, violations de CSP, axe-core sur toutes les pages pour trois rôles, clavier, annonces, purge).

## Images de production et démonstration (WP-25)

```bash
docker compose -f docker-compose.prod.yml up --build --wait     # http://localhost:3000
docker compose -f docker-compose.prod.yml down                  # arrête ; `down -v` supprime aussi les volumes de CE projet
```

- Un `Dockerfile` à la racine, quatre cibles : `api` (3001), `worker` (Chromium, Liberation Sans, `resvg`), `collab` (3002), `web` (3000, serveur autonome). Exemple : `docker build --target worker -t processia-worker:prod .`. `API_URL` (réécriture `/api` du web) est un argument de construction (`--build-arg API_URL=http://api:3001`, défaut du compose).
- Le compose (projet `processia-prod`, volumes propres, indépendant de `docker-compose.yml`) démarre postgres, minio, mailpit, la tâche `migrate` (rôles, migrations, seed de démonstration), api, worker, collab, web, avec le **fournisseur IA factice**. Les comptes sont ceux de « Comptes de développement » (mot de passe public) ; la double authentification s'enrôle à la première connexion. Courriels : http://localhost:8025. Ports : `PROCESSIA_WEB_PORT`, `PROCESSIA_COLLAB_PORT`, `PROCESSIA_S3_PORT`, `PROCESSIA_MAIL_PORT` (si les services de développement tournent, en changer au moins `PROCESSIA_S3_PORT` et `PROCESSIA_MAIL_PORT`).
- **Démonstration seulement** : secrets publics (`demo-only-…`), comptes au mot de passe public, TLS absent. Pour autre chose : définir `SESSION_SECRET`, `COLLAB_JWT_SECRET`, `MASTER_KEY`, `S3_SECRET_KEY`, `POSTGRES_PASSWORD`, `DB_OWNER_PASSWORD`, `DB_APP_PASSWORD` (aléatoires, 32 caractères ou plus), retirer `ALLOW_DEMO_SECRETS` du compose et `DEMO_SEED=0`, placer un proxy TLS devant le web et la coédition, régler `trust proxy` (le limiteur de débit voit sinon une seule IP).
- Environnement sans accès direct à Internet (proxy d'entreprise) : `docker build --network host --build-context extra-ca=<dossier contenant le certificat racine .crt> --target api …` (le proxy doit aussi être joignable par le démon).
- Vérifié (WP-25, voir `docs/wp/WP-25.md`) : construction des quatre cibles, démarrage du compose, connexion avec double authentification par le web, dépôt d'un document (S3 + worker), export PDF par Chromium du worker, téléchargement par URL présignée.

## Acceptation de l'incrément 1 (WP-26)

```bash
pnpm acceptance        # build, puis le scénario de bout en bout avec le fournisseur IA factice (moins de 15 minutes)
pnpm acceptance:live   # même scénario avec le fournisseur réel (manuel, payant : moins de 10 € estimés)
```

- Le scénario (`e2e/acceptance/increment-1.spec.ts`, ADR 0036) suit les huit étapes de la fiche WP-26 : administration et comptes, coédition à deux, questionnement, livrables et validation du dossier, enchaînements et cartographie des 14 processus, AS-IS, diagnostic et TO-BE avec refus en cascade et alternative, exports et BPMN. Il crée son propre client, ses comptes et sa mission (suffixe unique) : il ne touche pas à la mission du seed. Il utilise `processia_test` (voir « Tests » pour `DATABASE_TEST_URL`) et les mêmes serveurs que `pnpm e2e` ; il exige le même Chromium (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`), Mailpit et MinIO (`pnpm services:up`) et `xmllint`.
- **Limite de débit** : les configurations Playwright fixent `AUTH_RATE_LIMIT_PER_MINUTE=3000` pour l'API des tests (30 par défaut). La variable est refusée au démarrage en production.
- **Résultats** : `e2e/acceptance-results/acceptance-increment-1.json` (durée de chaque étape, écrans contrôlés par axe-core et la CSP) ; `e2e/acceptance-results/acceptance-state.json` (comptes, mission, codes des optimisations).
- **Reprise (développement)** : démarrer la pile à la main (API, collab, worker, web sur `processia_test`, `E2E_BASE_URL=http://localhost:3000`), puis `ACCEPTANCE_START=<n> pnpm --filter @processia/e2e acceptance` rejoue à partir de l'étape n avec l'état de l'exécution précédente.
- **Exécution réelle** : dans `.env` (jamais dans git), `ANTHROPIC_API_KEY=<clé>` et `ACCEPTANCE_AI_MODEL=<identifiant du modèle fourni par le fournisseur>` ; ne pas définir `AI_PROVIDER_OVERRIDE`. Le script refuse (code 2) sans clé ni modèle, en CI sans `AI_LIVE=1`, ou avec `AI_PROVIDER_OVERRIDE=fake`. La clé est saisie dans l'écran « Fournisseur IA » par le scénario. Après l'exécution : consulter la consommation chez le fournisseur et joindre le compte rendu à `docs/wp/WP-26.md` [PO-13].
- **Ouverture dans Camunda Modeler** : reste manuelle, voir « Export BPMN : ouverture manuelle » (WP-24). Le scénario écrit les deux archives téléchargées dans `e2e/test-results/` (dossier `bpmn` de l'étape 8, vidé à la prochaine exécution) : on peut s'en servir.

## Runner : exécuter du code généré en bac à sable (WP-32)

`apps/runner` exécute le code **non fiable** écrit par l'IA, jamais l'API ni le worker (ADR 0042 et 0043). Il consomme la file pg-boss `appgen.run` et n'ouvre aucun port.

```bash
pnpm --filter @processia/runner image:build   # une fois : image processia-runner-build:1 (Node 22, pnpm, Chromium)
pnpm services:up && pnpm --filter @processia/runner build && pnpm --filter @processia/runner start
# ou : pnpm --filter @processia/runner dev
```

- **Image de construction** : `apps/runner/image/Dockerfile` (base de l'image Playwright pour Chromium, Node 22 copié depuis `node:22-bookworm-slim`, pnpm 10 préparé hors ligne). Derrière un proxy d'entreprise : `RUNNER_EXTRA_CA_DIR=<dossier de *.crt> pnpm --filter @processia/runner image:build`. Le runner refuse de démarrer si l'image manque.
- **Docker** : le runner pilote le démon de la machine (`docker` du PATH). Toutes ses ressources portent le préfixe `RUNNER_RESOURCE_PREFIX` (`runner-`) et l'étiquette `processia.runner` ; `docker ps -a --filter label=processia.runner` les liste, `docker rm -f` d'un conteneur resté après un arrêt brutal est sans danger (le démarrage supprime aussi ceux de plus de 2 heures). Aucun volume ni conteneur d'autrui n'est touché.
- **Tâche** : voir `packages/contracts/src/runner/index.ts`. Exemple (depuis le worker ou l'API) : `boss.send('appgen.run', { kind: 'checks', taskId, missionId, source: { kind: 's3', key: 'workspaces/<mission>/<tâche>.tar.gz' }, steps: [{ command: 'install' }, { command: 'build' }, { command: 'test', reports: ['reports/tests.json'] }] })`. Le rapport est dans le bucket des artefacts (`runner/<mission>/<tâche>/report.json`) ; `output` du job donne `{ status, reportKey }`. L'archive est la **racine du projet** (pas de dossier englobant) ; les scripts attendus sont ceux du `package.json` (`typecheck`, `lint`, `test`, `build`, `test:e2e`, `test:a11y`).
- **Dépendances** : liste blanche `apps/runner/allowlist/dependencies.json` (versionnée). Ajouter un paquet au squelette : l'ajouter ici dans le même commit. Refus : code `DEPENDENCY_NOT_ALLOWED` du rapport.
- **Recette** : `recette.start` (compose en texte, images **déjà construites** dont le préfixe est dans `RUNNER_RECETTE_IMAGE_PREFIXES`, service et port d'entrée) publie l'application sur `http://127.0.0.1:<port>` (plage 18000-18999), `recette.stop` la détruit ; un environnement expire au bout de `RUNNER_RECETTE_TTL_SECONDS` (4 h). Le compose est durci (pas de `build`, de montage de l'hôte ni de privilège ; réseaux internes).
- **Chromium dans le bac à sable** : le conteneur est l'isolement ; Chromium doit y tourner sans son bac à sable interne (`CHROMIUM_NO_SANDBOX=1` est posée par le runner ; `RUNNER_SANDBOX=1` aussi).
- **Tests** : `pnpm exec vitest run apps/runner` (sans Docker) ; `pnpm exec vitest run --config vitest.int.config.ts apps/runner` (Docker, l'image `processia-runner-build:1`, `postgres:17`, MinIO et `node:22-bookworm-slim` en local ; `pnpm services:up` pour la file). Les tests utilisent le préfixe `runner-test-` et un faux registre npm ; aucune sortie vers Internet. Le projet d'exemple est `apps/runner/fixtures/sample-app`.
- **Kubernetes** : `RUNNER_DRIVER=kubernetes` est refusé jusqu'à WP-41 (correspondance prévue dans l'ADR 0042).

## Génération du code de l'application (WP-33)

L'agent (`packages/appgen`) écrit le code dans un dépôt Git par mission (bundle dans S3, `workspaces/<mission>/repo.bundle`), tâche par tâche, et fait passer les contrôles par le runner (ADR 0046 et 0047). Il s'exécute dans le **worker** (`apps/api/dist/worker.js`), qui exige le CLI `git` ; le runner doit tourner pour les contrôles réels.

- **Variables** : `APPGEN_BUDGET_EUR` (20, plafond proposé par génération), `APPGEN_CHECKS` (`runner` par défaut ; `simulated` : contrôles sans conteneur pour la démonstration et les E2E, refusé en production), `APPGEN_SKELETON_DIR` (par défaut `templates/app-skeleton` à la racine du dépôt), `APPGEN_CHECK_WAIT_SECONDS` (3300), `APPGEN_MAX_RUN_SECONDS` (21600 : échéance de l'agent, échec `TIMEOUT` relançable), `APPGEN_STALE_SECONDS` (génération active tenue pour abandonnée ; défaut : attente des contrôles + 30 min). Le worker vérifie au démarrage le squelette et `git`. Le fournisseur factice rejoue la génération enregistrée du pilote ; les modèles et tarifs viennent de la configuration IA du client (`AI_PRICE_TABLE`).
- **Phase** : les routes `missions/:id/application/generations` exigent la phase `generation` (pas encore posée par l'interface : WP-30). Pour essayer à la main : poser le modèle de l'application, puis `update missions set phase = 'generation'`.
- **Tests** : `pnpm exec vitest run packages/appgen` (agent, sans service) ; `pnpm exec vitest run --config vitest.int.config.ts apps/api/src/generation` (base, S3, contrôles simulés) ; `APPGEN_RUNNER_INT=1 … generation-runner.int.test.ts` (vrai runner, Docker, registre npm joignable depuis l'hôte ; désactivé tant que [PO-385] n'est pas tranchée) ; E2E `e2e/tests/z-generation.spec.ts`.
- **Reprise** : une génération en pause (plafond) ou en échec se relance depuis la page (nouveau plafond) ; les tâches faites ne sont pas refaites.

## Contrôles, relecture IA et approbation (WP-34)

Après l'écriture, la génération passe les contrôles de Processia (`packages/checks` : fichiers de contrôle, secrets, dépendances, contrôle d'accès, conformité au modèle) puis ceux du runner (dont `check:sast`), corrige jusqu'à trois tours par contrôle, puis lance la relecture IA `code.review` (état `reviewing`). Le consultant lit les constats et les différences dans la page « Génération », puis approuve ou demande une correction ; la recette reste impossible sans approbation de la révision de tête (ADR 0050).

- **Variables** : `APPGEN_CHECKS_E2E` (`false` : étape `e2e` du runner, Playwright et axe, non validée dans le bac à sable [PO-413]), `APPGEN_CONFORMITY_SCOPE` (`planned` ou `full` [PO-411]). Le modèle de la relecture se règle dans la configuration IA du client (pipeline `code.review`).
- **Routes** : `GET .../generations/:id/diff`, `GET .../recette`, `POST .../approve-code` (`acknowledgeFindings`), `POST .../request-correction` (`message`, `capEur`).
- **Tests** : `pnpm exec vitest run packages/checks packages/appgen` ; `pnpm exec vitest run --config vitest.int.config.ts apps/api/src/generation` ; E2E `e2e/tests/z-generation-review.spec.ts` (capture : `E2E_SCREENSHOT=1`) ; vrai runner : `pnpm turbo run build --filter=@processia/runner` puis `APPGEN_RUNNER_INT=1 pnpm exec vitest run --config vitest.int.config.ts apps/api/src/generation/generation-runner.int.test.ts` (environ 8 minutes, image `processia-runner-build:1` à construire une fois).
- **Migration** : `0010_app_generation_review` (la 0009 est réservée à WP-30).

## Fonctions métier générées (WP-35)

L'enregistrement `packages/test-fixtures/generation/pilot-functions` (12 tâches, fichiers `.fixture`) est rejoué par le fournisseur factice dès que le modèle contient le circuit des relances (modèle du pilote complet). Les consignes de réalisation sont les fragments `packages/ai/prompts/code.feature.*.fr.md`.

- **Rejeu et conformité** (sans service) : `pnpm exec vitest run packages/appgen/src/acceptance-functions.test.ts`.
- **Application réelle** : `APPGEN_FUNCTIONS_INT=1 pnpm exec vitest run packages/appgen/src/acceptance-functions.test.ts` écrit l'arbre généré dans un dossier temporaire, l'installe (hors ligne) puis lance lint, typecheck et tests du projet généré.
- **Scénarios Playwright P03 et P04** sur l'application générée : écrire l'arbre dans un dossier, copier `.env.example` en `.env` avec `DATABASE_URL` (base dédiée, à créer), S3 (`http://localhost:9000`, bucket à créer), SMTP (`1025`), puis `pnpm build`, `MAILPIT_URL=http://localhost:8025 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium flock /tmp/processia-e2e.lock pnpm --filter @app/e2e exec playwright test --trace off`. Ports : web 53000, API 53001, worker 53002. `parcours.spec.ts` enrôle l'administrateur et retient son secret ; les `scenario-*.spec.ts` s'exécutent après lui.
- **Horloge** : `asOf` (corps des transitions et de `POST /deadlines/scan`) rejoue les délais ; refusé en production.

## Documents, indicateurs et droits des personnes (WP-36)

- **Rejeu et conformité** (sans service) : `pnpm exec vitest run packages/appgen/src/acceptance-documents.test.ts` (23 tâches, conformité, 12 scénarios, génération incrémentale T13 à T23). `APPGEN_FUNCTIONS_INT=1` ajoute l'installation hors ligne, lint, typecheck et tests du projet généré (même fichier, et `acceptance-functions.test.ts`).
- **Générateur reproductible des enregistrements** : `cd packages/test-fixtures && node scripts/recording.mjs <commande> <profil> [dossier] [--upto Txx]`.
  - `build` : produit `recording.json` depuis `spec.json` (opérations `write`, `replace`, `delete` ; `extends` pour enchaîner un profil) et `files/*.fixture`, vérifie par rejeu, formate avec Prettier ;
  - `check` : échoue si `recording.json` n'est plus celui que produit `spec.json` ; `replay` : écrit l'arbre généré dans un dossier ; `copyback` : reporte les modifications d'un arbre rejoué dans les `.fixture`.
  - `replay` ne réécrit qu'un dossier **vide, inexistant ou déposé par un rejeu précédent** (fichier marqueur `.recording-replay`) ; il refuse la racine du dépôt, le dossier courant et leurs parents.
  - `copyback` compare l'arbre entier à un rejeu frais. Il échoue, sans rien copier, en listant les fichiers modifiés ou nouveaux qui n'ont pas de `write` dans ce profil (fichiers hérités de `pilot-functions`, du squelette ou d'une opération `replace`) : ajouter l'opération à la spec ou annuler la modification. Il ignore `.env`, `test-results`, `playwright-report`, `.turbo`, `node_modules`, `.next`, `dist`.
  - Modifier l'application pilote : `replay pilot-documents <dossier>`, éditer, `copyback`, puis `build` et `check`.
- **Scénarios Playwright de l'application générée** (P03 à P10, GED, droits des personnes, aide) : comme pour WP-35, avec une base dédiée (`createdb`, propriétaire `processia`), le bucket S3 `app-documents` (client S3 ou console MinIO, `http://localhost:9000`, identifiants de développement) et `MAILPIT_URL`. `scenario-p13-droits-personnes.spec.ts` s'exécute en dernier (il efface des données).
- **Tests d'intégration de l'application générée** (`app.int.test.ts` du squelette, `indicators.int.test.ts`) : dans l'arbre rejoué, `pnpm test:int` avec une base dédiée (`createdb app_x`, propriétaire `processia`) et les services partagés : `DATABASE_URL=postgres://processia:processia@localhost:5432/app_x S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY=processia S3_SECRET_KEY=processia-dev-secret SMTP_PORT=1025 MAILPIT_UI_PORT=8025 flock /tmp/processia-e2e.lock pnpm test:int` (bucket `app-documents` à créer). `MAILPIT_UI_PORT` est indispensable hors du compose du squelette : le test du worker lit l'interface de Mailpit (58025 par défaut, 8025 sur les services partagés). Les tests réinitialisent la base. Automatisé : `APPGEN_INT_DATABASE_URL=<base dédiée>` ajoute cette étape à `APPGEN_FUNCTIONS_INT=1` (variables facultatives `APPGEN_INT_S3_ENDPOINT`, `_S3_ACCESS_KEY`, `_S3_SECRET_KEY`, `_SMTP_PORT`, `_MAILPIT_UI_PORT`, valeurs par défaut des services partagés) ; lancer les deux fichiers avec `--no-file-parallelism` et sous `flock`.
- **IA de l'application générée** : fournisseur factice par défaut. Pour un fournisseur réel : `AI_PROVIDER=http`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` (jamais dans git).
- **Conservation** : `POST /gdpr/retention/run` (avec `asOf` hors production) ou la boucle du worker.

## Recette de l'application générée (WP-37)

- Page `/missions/<id>/recette` (phase `generation`, consultants seulement) : porte du code approuvé (ADR 0050), version de recette, onglets Scénarios, Comptes de test, Données fictives, Corrections, Versions, clôture. Routes sous `/missions/<id>/application/recette` : `GET` (vue d'ensemble), `POST` (ouvre la version), `GET :id`, `PUT :id/scenarios/:scenarioId` (`status`, `comment`), `POST :id/corrections` (traite les demandes ouvertes par la génération), `POST :id/close`.
- Déroulement : générer et approuver le code (page Génération), « Ouvrir la version 1 », noter chaque scénario ; un échec ouvre une demande de correction, « Traiter les corrections ouvertes » lance la correction de la génération, approuver la révision corrigée, « Ouvrir la version 2 », rejouer, clore. Les scénarios portent l'identifiant du marqueur `@scenario` des tests Playwright de l'application générée.
- Environnement : simulé quand `APPGEN_CHECKS=simulated`, sinon indisponible (le runner `recette.start` exige des images construites : [PO-451]). Les données fictives viennent du pipeline `testdata` (fournisseur factice par défaut, `packages/test-fixtures/src/pilot-testdata.ts`) ; les mots de passe des comptes de test sont dérivés de `MASTER_KEY`.
- Tests : `pnpm exec vitest run packages/model/src/app/recette.test.ts packages/appgen/src/acceptance-recette.test.ts apps/web/src/lib/recette-view.test.ts` ; intégration `apps/api/src/recette/recette.int.test.ts` (base dédiée) ; E2E `tests/z-recette.spec.ts` (capture : `E2E_SCREENSHOT=1`, écrit `docs/wp/WP-37-recette.png`), qui joue génération, approbation, échec, correction, version 2 et clôture. Les E2E partagent `processia_test` : sous `flock /tmp/processia-e2e.lock`.
- Migration : `pnpm db:migrate` lit aussi `DATABASE_OWNER_URL` et `DATABASE_APP_URL` du `.env` : avec une base dédiée, surcharger les trois (ou les poser dans `.env`), sinon la base de développement est migrée.

## Paquet de l'application générée (WP-38)

- Clé de signature de Processia : `APP_PACKAGE_SIGNING_KEY` (PEM Ed25519 PKCS#8, `\n` littéraux ou base64), jamais dans git ni dans les journaux. Sans clé, la création d'un paquet répond `409 SIGNING_KEY_MISSING`. Générer une clé de développement locale : `node -e "const c=require('node:crypto');const k=c.generateKeyPairSync('ed25519');console.log(k.privateKey.export({type:'pkcs8',format:'pem'}).toString('base64'))"` puis poser le résultat dans `.env` (non versionné). Aucune clé de développement n'est fournie.
- Autres variables : `APP_PACKAGE_IMAGES` (`none` par défaut ; `build` construit et exporte les images, hôte Docker exigé), `APP_PACKAGE_INFRA_IMAGES` (inclure postgres, minio, mailpit), `APP_PACKAGE_WORK_DIR`.
- Routes sous `/missions/<id>/application/packages` (vue d'ensemble, création, téléchargement par URL signée de 5 minutes, outil `processia-app`, clé publique). L'écran est la page « Versions » (WP-39).
- Côté machine cible : Docker seul suffit. `processia-app install <paquet.tar> --root <dossier>`, puis `update`, `rollback --yes`, `backup`, `status [--json]`. Le dossier d'installation contient `releases/`, `backups/`, `.env` (0600, secrets générés sur place) et `.processia/` (état, verrou, clé de confiance). Codes de sortie : 0 ok, 1 échec, 2 restauration impossible, 3 signature ou clé refusée, 64 usage.
- Tests : `pnpm exec vitest run packages/apppack` (65 tests, sans Docker) ; `apps/api/src/app-package/app-package.int.test.ts` (base dédiée) ; acceptation Docker « machine vierge » : `APP_PACKAGE_DOCKER_INT=1 pnpm exec vitest run --config vitest.int.config.ts packages/apppack/src/docker.int.test.ts` (environ 4 minutes, projets `wp38-*`, nettoie ses conteneurs, volumes, réseaux et images).
- Les tests d'intégration de l'API lisent `packages/apppack/dist` (l'outil livré) : lancer d'abord `pnpm --filter @processia/apppack build` (ou `pnpm typecheck`).
- Les tests d'export (PDF) exigent `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` dans l'environnement des agents.

## Versions, migration et versions parallèles (WP-39)

- Page `/missions/<id>/versions` (phase `generation`) : paquets (construction, téléchargement, outil), plan de passage de la version N à N+1, dossiers et retrait. Routes sous `/missions/<id>/application/versions` (`plans`, `plans/<id>`, `plans/<id>/validate`) ; le paquet d'un modèle plus récent que celui d'un paquet prêt exige un plan validé (`409 VERSION_PLAN_REQUIRED`).
- Parcours : construire le paquet 1.0.0, poser le modèle 2, générer et approuver le code, « Proposer la correspondance », choisir la table des dossiers (parmi celles du code généré), corriger les états, « Valider » (script généré et testé sur des tables d'essai, deux passes), construire le paquet 2.0.0 (le plan, le script et, en mode parallèle, la source de N y sont embarqués).
- Côté client : `processia-app update <paquet>` (test du script sur une copie de la base, puis application, restauration en cas d'échec), `status` (dossiers ouverts par version), `retire <version> --yes` (refusé tant qu'un dossier est ouvert sur cette version). Tant que N est actif, une autre mise à jour est refusée ; `--allow-model-jump` autorise un saut de modèle sans plan.
- Les versions parallèles exigent des migrations de schéma additives (PO-472) ; l'aiguillage est le seul service publié (`/__router/health` pour la santé).
- Base dédiée de test d'intégration : `DATABASE_TEST_URL` vers une base à soi (migrer avec `pnpm db:migrate`) ; `pnpm exec vitest run --config vitest.int.config.ts apps/api/src/app-versions/app-versions.int.test.ts`.
- Acceptation Docker réelle (migration, échec restauré, versions parallèles, aiguillage, retrait) : `APP_PACKAGE_DOCKER_INT=1 pnpm exec vitest run --config vitest.int.config.ts apps/api/src/app-versions/versions.docker.int.test.ts` (environ 5 minutes ; projets `wp39-mig` et `wp39-par`, ports 58391 et 58392, images `processia-app/wp39app-*` réétiquetées depuis les images du squelette `app-skeleton-*`, qui doivent exister ; nettoyage en fin de test, `WP39_KEEP=1` pour les garder). Lancer d'abord `pnpm --filter @processia/apppack build` (le test exécute l'outil compilé).
- E2E : `e2e/tests/z-versions.spec.ts` (clé de signature jetable créée par `playwright.config.ts`).

## Documentation de l'application (WP-40)

- La construction du paquet produit `docs/` : `README.md`, `guides/<rôle>.md`, `technique/*.md`, `captures/<rôle>/SCR-xx.png`, `documentation.json`. La page « Versions » la propose aussi à part (bouton « Documentation »). La prose vient du pipeline IA `docs` (fournisseur factice par défaut, scénarios `packages/test-fixtures/generation/pilot-docs` ; modèle réglé dans la configuration IA du client). Les paquets construits avant WP-40 n'en ont pas.
- Captures (facultatives). Démarrer une application de recette **à données fictives, jamais la production**, avec un compte par rôle ; extraire le paquet (`tar -xf`) ; écrire `comptes.json` : `{ "<clé de rôle>": { "email", "password", "totpSecret" } }`. Pour l'application pilote, sur une base **neuve** (migrée, administrateur d'amorçage seul), le jeu de données des captures crée les comptes, trois entreprises fictives et un enregistrement visible par rôle pour chaque objet, et écrit `comptes.json` (lecture réservée) : `node packages/test-fixtures/scripts/documentation-data.mjs --url http://localhost:53000 --accounts comptes.json` (hors machine locale : `--allow-remote`). Puis :

  ```bash
  pnpm --filter @processia/api build
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium \
    node apps/api/dist/cli/capture-docs.js --package <dossier extrait> --url <application> \
    --accounts comptes.json --out "$APP_DOCS_CAPTURES_DIR" [--enrol]
  ```

  Chaque capture montre la fenêtre (1280 × 800, français, heure de Paris) ; l'écran d'un formulaire placé sous une liste est capturé sur le formulaire. Un écran attend la fin de ses indicateurs de chargement (`data-loading`, `aria-busy`) ; un message `role="status"` permanent ne bloque pas. `--enrol` associe le double facteur des comptes qui n'en ont pas et ajoute le secret à `comptes.json` (lecture réservée). Les écrans manqués sont listés (`NO_ACCOUNT`, `LOGIN_FAILED`, `NO_RECORD` : aucun enregistrement à ouvrir, `PAGE_REFUSED` : connexion redemandée ou données refusées, `PAGE_TIMEOUT` : page non affichée dans le délai). Reconstruire ensuite le paquet : la reconstruction est permise quand une image attendue est arrivée ou a été remplacée depuis le dernier paquet prêt. `APP_DOCS_CAPTURES_DIR` est le même dossier pour l'API (vérification, purge de mission), le worker (lecture) et `capture-docs` (écriture). L'API doit pouvoir y **écrire et supprimer** : utilisateur ou groupe commun aux trois, droits d'écriture du groupe (par exemple dossier `2770`, `umask 007`). Si la suppression échoue à la purge d'une mission, celle-ci aboutit quand même ; le journal de l'API signale l'identifiant de la mission et la trace d'audit porte `capturesPurged: false` : supprimer alors `<APP_DOCS_CAPTURES_DIR>/<mission>/` à la main.

- Tests : `pnpm exec vitest run packages/appgen/src/docs apps/api/src/app-docs` ; `capture.int.test.ts` exige Chromium.

## Squelette des applications générées (WP-31)

Projet autonome dans `templates/app-skeleton/` (ADR 0040 et 0041), hors du workspace, du lint et des tests de Processia. Il a son `pnpm install`, son lockfile et ses commandes :

```bash
cd templates/app-skeleton
pnpm install
pnpm check            # lint, typecheck, tests, liste blanche, secrets, analyse statique, audit, empreinte
pnpm services:up      # projet compose app-skeleton : postgres 55432, minio 59000, mailpit 51025 / 58025
pnpm test:int         # intégration (base `app` du compose du squelette, réinitialisée par les tests)
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium pnpm e2e   # build, API 53001, worker 53002, web 53000
docker compose up --build --wait -d && docker compose down -v           # pile complète
```

- Derrière un proxy d'entreprise : `EXTRA_CA_DIR=<dossier de .crt>` pour le build des images.
- Modifier `checks/` ou un fichier de `CONTROL_FILES` : `node checks/fingerprint.mjs --write`, puis commiter `checks/MANIFEST.sha256`.
- Ajouter une dépendance : décision tracée, mise à jour de `allowlist/dependencies.json` (version exacte).
- Ne pas lancer `docker compose down -v` hors du dossier du squelette : les volumes de Processia (projet `processia`) sont distincts.

## Conception de l'application (WP-29)

- Page `/missions/<id>/conception` (phase `application`, c'est-à-dire après la clôture de la validation du TO-BE) ; routes sous `/missions/<id>/application` (409 `PHASE_LOCKED` avant).
- Fournisseur factice : « Proposer le modèle » rejoue le modèle du pilote (`buildPilotAppModel`) sur le TO-BE de la mission ; le dialogue comprend « Ajoute un champ « X » à l'objet « Y » », « Retire le champ », « Rends le champ obligatoire », « Renomme « A » en « B » ».
- Tests : `pnpm exec vitest run apps/api/src/application/app-design.test.ts` ; intégration `app-design.int.test.ts` (base de test dédiée) ; E2E `tests/z-conception.spec.ts` (capture : `E2E_SCREENSHOT=1`). Les E2E partagent `processia_test` : ne pas en lancer deux en même temps.

## Maquettes et validation de la conception (WP-30)

- Page `/missions/<id>/maquettes` (phase `application`) : « Générer les maquettes » lance le job `app.mockup` (fournisseur factice par défaut : texte d'exemple déterministe) ; seules les maquettes dont l'écran a changé sont recalculées. Chaque maquette s'affiche dans un cadre `sandbox` vide : aucun script, CSP stricte ; l'interaction est faite de CSS.
- Soumission : « Soumettre la conception au validateur » (type `app_design`). Blocages : modèle vide, hypothèses non décidées, erreurs de cohérence, maquettes manquantes. Le validateur la commente, la valide (la mission passe en phase `generation`) ou la refuse avec un commentaire obligatoire (statut `refused`, nouvelle soumission ensuite).
- La phase `generation` ne se pose pas à la main : `PATCH /missions/<id>` avec `generation` répond 409 `PHASE_LOCKED` tant que la conception n'est pas validée. Pour les tests : `update missions set phase = 'generation'` en base (voir `testing/seed-app-model.ts`).
- Tests : `pnpm exec vitest run apps/api/src/application/mockups.test.ts` ; intégration `mockups.int.test.ts` (base de test dédiée) ; E2E `tests/z-maquettes.spec.ts` (capture : `E2E_SCREENSHOT=1`, écrit `docs/wp/WP-30-maquettes.png`). Le E2E rejoue tout le parcours jusqu'au TO-BE clos (environ 2 minutes) puis pose le modèle de l'application du pilote, tout confirmé, directement en base.

## Réinitialiser

```bash
pnpm db:reset      # docker compose down -v (supprime les volumes), relance, migre et sème
                   # (les volumes docker sont PARTAGÉS entre worktrees : ne pas l'utiliser en parallèle)
pnpm services:down # arrête sans supprimer les données
```

## Variables d'environnement

Le schéma de référence est `packages/config/src/env.ts` ; `.env.example` en donne les valeurs de développement. Les scripts `dev` et `start` des applications lisent `../../.env` s'il existe (`node --env-file-if-exists`). Une variable invalide ou manquante arrête le démarrage avec la liste des variables en cause. Toute nouvelle variable : schéma, `.env.example`, ce tableau.

| Variable                                                              | Rôle                                                                                                                         |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `DATABASE_TEST_URL`                                   | PostgreSQL (base applicative, base de test)                                                                                  |
| `S3_*`                                                                | stockage objet : point d'accès, identifiants, buckets                                                                        |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM`                                 | courrier                                                                                                                     |
| `WEB_PORT`, `API_PORT`, `COLLAB_PORT`, `API_URL`, `WEB_ORIGIN`        | ports et URL des services                                                                                                    |
| `COLLAB_PUBLIC_URL`                                                   | URL WebSocket du serveur de coédition vue du navigateur (WP-10)                                                              |
| `SESSION_SECRET`, `COLLAB_JWT_SECRET`                                 | secrets (32 caractères minimum), WP-05 et WP-10                                                                              |
| `MASTER_KEY`                                                          | clé de chiffrement des clés API des fournisseurs IA (32 caractères minimum), WP-06                                           |
| `AI_PROVIDER`, `ANTHROPIC_API_KEY`                                    | fournisseur IA (`fake` par défaut)                                                                                           |
| `LOG_LEVEL`                                                           | niveau du journal pino : `fatal`, `error`, `warn`, `info` (défaut), `debug`, `trace`, `silent` (WP-25)                       |
| `AUTH_RATE_LIMIT_PER_MINUTE`                                          | appels par minute et par adresse sur `/auth/*` (30 par défaut) ; tests seulement, refusée en production (WP-26)              |
| `ACCEPTANCE_AI_MODEL`, `ACCEPTANCE_START`, `ACCEPTANCE_LIVE`          | modèle de `pnpm acceptance:live` ; reprise à l'étape n ; mode réel (posée par `acceptance:live`) (WP-26)                     |
| `S3_PUBLIC_ENDPOINT`                                                  | point d'accès S3 vu du navigateur, pour les URL présignées (WP-25) ; absent : `S3_ENDPOINT`                                  |
| `ALLOW_DEMO_SECRETS`                                                  | `1` autorise les secrets de démonstration en production (compose de démonstration seulement, WP-25)                          |
| `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`                                 | Chromium du rendu PDF du worker (optionnelle, WP-15)                                                                         |
| `AI_PROVIDER_OVERRIDE`, `AI_RECORD`, `AI_RECORDINGS_DIR`              | force le factice ; mode enregistrement ; dossier des enregistrements (WP-09)                                                 |
| `AI_PRICE_TABLE`, `AI_BASE_URL`                                       | table de prix JSON (estimation du coût) ; URL de base du fournisseur (tests)                                                 |
| `RUNNER_DRIVER`, `RUNNER_IMAGE`, `RUNNER_RESOURCE_PREFIX`             | pilote du bac à sable (`docker`), image de construction, préfixe des ressources (`runner-` ; tests : `runner-test-`) (WP-32) |
| `RUNNER_NPM_UPSTREAM`, `RUNNER_ALLOWLIST_PATH`                        | registre npm en amont du miroir ; liste blanche des dépendances (WP-32)                                                      |
| `RUNNER_CONCURRENCY`, `RUNNER_ALLOW_LOCAL_SOURCES`                    | tâches en parallèle ; accepte une source `local` (développement et tests) (WP-32)                                            |
| `RUNNER_POSTGRES_IMAGE`, `RUNNER_MINIO_IMAGE`, `RUNNER_GATEWAY_IMAGE` | images des services éphémères et de la passerelle de recette (WP-32)                                                         |
| `RUNNER_RECETTE_*`                                                    | préfixes d'images admis, plage de ports et durée de vie des environnements de recette (WP-32)                                |

`POSTGRES_USER` et `POSTGRES_PASSWORD` ne servent qu'à docker compose.

## Dépannage

- `typecheck` signale un module `@processia/...` introuvable : lancer `pnpm build` (les `.d.ts` des paquets sont produits dans `dist/`). Turborepo le fait déjà via `^build`.
- Port 3000, 3001 ou 5432 occupé : arrêter l'autre processus ou changer le port dans `.env` et `docker-compose.yml`.
- `/health` renvoie 503 : le corps indique la dépendance en échec (`{"db":"ok","s3":"error"}`). Vérifier `docker compose ps`.
- Les workflows GitHub se valident avec `actionlint` (ou `docker run --rm -v "$PWD:/repo" --workdir /repo rhysd/actionlint:1.7.12`).
