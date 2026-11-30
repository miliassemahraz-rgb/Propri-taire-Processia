# 0036. Scénario d'acceptation de l'incrément 1 et limite de débit des tests

- Statut : acceptée
- Date : 2026-11-30
- Références : section 7 (WP-26), CDC 11.2, ADR 0032, [PO-13], [PO-230], [PO-231], [PO-235]

## Contexte

Le critère d'acceptation de l'incrément 1 (CDC 11.2) est un parcours de bout en bout, en moins de 15 minutes, rejouable en CI avec le fournisseur IA factice et, une fois, avec un fournisseur réel. Deux contraintes pèsent sur lui : le limiteur de débit de `/auth/*` (30 appels par minute et par adresse, ADR 0032) force `loginAnyState` à attendre 25 s dès que plusieurs comptes se connectent de suite, et un parcours aussi long ne se débogue pas s'il faut le rejouer en entier à chaque erreur.

## Décision

1. **Un scénario, une configuration.** `e2e/acceptance/increment-1.spec.ts` (une suite série de neuf tests : les huit étapes de la fiche, puis un bilan) avec sa propre configuration `e2e/playwright.acceptance.config.ts` (mêmes serveurs que les E2E, `testDir` propre, `retries: 0`, `globalTimeout` de 15 minutes, soit le budget du CDC ; 60 minutes en mode réel). Commandes : `pnpm acceptance` (factice) et `pnpm acceptance:live` (réel). `pnpm e2e` ne le rejoue pas : une étape de CI distincte le fait.
2. **Limite de débit réglable en test.** Variable `AUTH_RATE_LIMIT_PER_MINUTE` (entier de 1 à 100 000, absente : 30). `rateLimitFromEnv()` (`apps/api/src/auth/guards.ts`) l'applique à `RateLimitGuard` ; hors production seulement : en production elle est ignorée par la garde et `loadEnv` **arrête le démarrage** si elle est définie. Les configurations Playwright la fixent à 3000 pour l'API des E2E.
3. **Données propres.** Le scénario crée son client, sa configuration IA, ses quatre comptes (invitation puis enrôlement TOTP par l'interface) et sa mission, avec un suffixe unique par exécution : il ne touche pas à la mission du seed et supporte une base ou un MinIO partagés.
4. **Interface d'abord, API pour le volume.** Chaque étape agit et vérifie dans l'interface. L'API ne sert que pour des écritures en volume qui n'ont pas d'intérêt visuel (décisions sur 45 processus, confirmation des constats, saisie des données/flux/règles/RACI que le scénario factice n'extrait pas), comme dans les E2E des lots.
5. **Contrôles transverses.** À chaque écran : axe-core (`serious` et `critical`) et absence de violation de CSP (`watchCsp` / `cspViolations`, déplacés dans `e2e/tests/support.ts`). La liste des écrans contrôlés et la durée de chaque étape vont dans `e2e/acceptance-results/acceptance-increment-1.json`.
6. **Reprise de développement.** L'état (comptes, mission, codes des optimisations) est écrit dans `e2e/acceptance-results/acceptance-state.json` après chaque étape ; `ACCEPTANCE_START=<n>` saute les étapes précédentes et se reconnecte (code de l'outil `dev:totp`). Inactif en CI.
7. **Contrôles BPMN automatiques.** Pour chaque fichier du ZIP de l'AS-IS et du TO-BE : `xmllint --schema BPMN20.xsd` (schéma de `bpmn-moddle`) et import dans le `Modeler` de bpmn-js (page vierge, hors CSP) sans le moindre avertissement. L'ouverture dans Camunda Modeler reste manuelle (RUNBOOK).
8. **Mode réel.** `e2e/acceptance/live.mjs` exige `ANTHROPIC_API_KEY` et `ACCEPTANCE_AI_MODEL` (aucun identifiant de modèle dans le code), refuse en CI sans `AI_LIVE=1`, refuse avec `AI_PROVIDER_OVERRIDE=fake`, sort avec le code 2 sans rien construire ni appeler. La clé est saisie dans l'écran d'administration comme par un administrateur, jamais écrite dans un fichier. Les assertions qui dépendent du contenu scripté du factice (libellés, nombres) sont conditionnées par `FAKE`.

## Alternatives écartées

- Un second compte de service sans limite : le limiteur est par adresse, pas par compte.
- Désactiver le limiteur en test : on veut le garder actif et testé (il l'est dans `auth.int.test.ts`) ; seule sa valeur change.
- Découper le scénario en plusieurs fichiers de la suite E2E : le scénario doit tourner sous un budget unique et chaque étape dépend de la précédente.
- Tout faire par l'API : ne prouverait pas le critère « l'outil produit » vu par un utilisateur.

## Conséquences

- La variable ne protège rien en production (elle y est refusée) : un déploiement de démonstration (`docker-compose.prod.yml`) ne peut pas la définir.
- Le mode réel n'a pas pu être exécuté par un agent (aucune clé) : ses branches non factices sont vérifiées par lecture seulement, à l'exception du refus sans clé [PO-230].
- La durée de 15 minutes est un budget de CI (machine de développement comparable), pas une garantie de performance du produit.
