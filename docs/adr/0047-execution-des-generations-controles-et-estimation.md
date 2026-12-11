# 0047. Exécution des générations : file, contrôles du runner, vérificateur simulé, estimation

- Statut : acceptée
- Date : 2026-12-11
- Références : `docs/specs/increment-2.md` sections 1.3, 7 (WP-33) ; ADR 0016, 0042, 0043, 0046 ; [PO-381], [PO-384], [PO-385]

## Contexte

La génération dure plusieurs minutes (appels IA, installation et build dans le bac à sable). Elle ne peut pas vivre dans une requête HTTP, ne doit pas être rejouée sans décision, et l'API ne doit jamais exécuter de code généré. Le plan et l'écriture sont séparés par une validation du consultant.

## Décision

1. **File pg-boss `appgen.generate`** (`retryLimit: 0`, expiration 4 h), consommée par le worker (`GenerationService.process`). Deux phases : `plan` (`planning` → `plan_ready`) et `run` (`writing` → … → `completed`). Un job dont la génération n'est pas dans l'état attendu est ignoré (idempotence). Les routes sont sous `missions/:missionId/application/generations` (`@Can('mission.read_workspace')` en lecture, `@Can('model.edit')` en écriture, `@RequiresPhase('generation')`) : liste et estimation, détail, création, `approve`, `resume`, `cancel`.
2. **Contrôles par le runner** : `QueueCheckRunner` dépose l'archive (`git archive`) sous `workspaces/<mission>/<tâche>.tar.gz`, envoie une tâche `checks` sur la file `appgen.run` (`retryLimit: 0`, catalogue fermé : install, typecheck, lint, test, build ; `keepGoing: true` pour avoir tous les rapports d'un coup), interroge l'état du job toutes les 2 s jusqu'à `APPGEN_CHECK_WAIT_SECONDS` (3 300 s), lit `report.json` dans S3, le valide par `runnerChecksReportSchema` et le réduit (`summariseRunnerReport`, sorties tronquées). L'archive est supprimée ensuite. Un refus, un délai ou une erreur du runner terminent la génération en `failed` (`CHECKS_REFUSED` / `CHECKS_ERROR`), relançable.
3. **Vérificateur simulé** (`APPGEN_CHECKS=simulated`) : sans conteneur, il ne reconnaît que le défaut volontaire du pilote. Il sert à la démonstration, aux E2E et à `test:int` ; ses rapports sont marqués `simulated` (affiché sur la page) et la configuration le **refuse en production**.
4. **Fournisseur factice** : `pilotCodeScenarios()` (enregistrées au démarrage par `registerFakeScenario`) rejoue l'enregistrement `packages/test-fixtures/generation/pilot/` (fichiers `.fixture`, jamais compilés ni vérifiés par les contrôles de Processia). Aucun appel réel sans clé configurée.
5. **Estimation de coût** (`estimate.ts`) : fonction pure de la taille du modèle (tâches par type d'élément) et des coefficients de jetons (documentés dans le code et dans WP-33), valorisée avec `AI_PRICE_TABLE` et les modèles configurés par pipeline. Bas = aucune correction ; attendu = 1,5 tour par lot ; haut = 3 tours par lot. Affichée sur la page avant le lancement, puis recalculée sur les tâches réelles avec le plan.
6. **Tables** (migration 0008) : `app_generations`, `app_generation_tasks`, `app_generation_checks`, toutes cloisonnées par `mission_id` (RLS, `MISSION_SCOPED_TABLES`, `PURGE_ORDER`). La purge d'une mission supprime aussi les préfixes S3 `workspaces/<mission>/` et `runner/<mission>/` [PO-363].

## Alternatives écartées

- Exécuter les contrôles dans le worker : exécuterait du code généré hors du bac à sable.
- Appeler le runner par HTTP : l'ADR 0042 a retenu la file.
- Une seule phase sans validation du plan : le consultant doit voir le plan et l'estimation avant tout coût.
- Estimer en appelant l'IA : l'estimation est précisément ce qui évite de dépenser avant la décision.

## Conséquences

- Le worker lance `git` : à prévoir dans l'image de production.
- L'attente des contrôles occupe un emplacement du worker pendant la tâche (jusqu'à 55 minutes) ; la concurrence du worker doit en tenir compte.
- Le test d'intégration avec le vrai runner est écrit mais désactivé tant que la liste blanche du runner refuse le squelette ([PO-385]).
