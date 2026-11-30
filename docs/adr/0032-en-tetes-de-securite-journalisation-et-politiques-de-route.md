# 0032. En-têtes de sécurité, CSP à nonce, journalisation masquée et politique déclarée sur chaque route

- Statut : acceptée
- Date : 2026-11-29
- Références : spécification 1.1, 3.3 et section 7 (WP-25), CDC 5 (sécurité), ADR 0003, ADR 0012, [PO-220], [PO-221]

## Contexte

Le durcissement demande des en-têtes de sécurité (helmet, CSP de Next.js), une revue des gardes sur toutes les routes, une journalisation pino où ni contenu de mission ni clé n'apparaît, et la garantie que toute route nouvelle déclare sa politique. Les lots précédents ont laissé des routes sans `@Can` (lectures filtrées par le service), un journal Nest en clair (`console` et `Logger` avec `String(error)`, donc des paramètres SQL des erreurs Drizzle) et aucun en-tête.

## Décision

1. **API : helmet, CSP sans source.** `securityHeaders()` (`apps/api/src/security.ts`) : `default-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'`, HSTS un an, `Referrer-Policy: no-referrer`, `X-Content-Type-Options`. L'API ne sert ni page ni ressource. `X-Powered-By` retiré.
2. **Web : CSP à nonce posée par `src/proxy.ts`** (le « middleware » de Next 16). Un nonce aléatoire par requête, `script-src 'self' 'nonce-…' 'strict-dynamic'`, jamais `'unsafe-inline'` pour les scripts (`'unsafe-eval'` seulement hors production). Styles en `'unsafe-inline'` (React Aria, `bpmn-js` et les attributs `style` en posent ; une injection de style n'exécute pas de code). `connect-src` : l'origine du site et `COLLAB_PUBLIC_URL` (lu à l'exécution). `frame-ancestors 'none'`, `object-src 'none'`. Le layout racine est rendu dynamiquement (`dynamic = 'force-dynamic'`) : un nonce par requête interdit le prérendu. Les en-têtes fixes (nosniff, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, COOP, HSTS en production) sont dans `next.config.ts`.
3. **Zod en mode `jitless` dans le navigateur** (`instrumentation-client.ts`) : Zod 4 sonde `new Function`, que la CSP signale comme violation même si l'erreur est capturée. Le test E2E des violations de CSP l'a révélé.
4. **Une politique déclarée sur chaque route.** Un décorateur de plus, `@Authenticated()` (compte connecté, filtrage par le service ; sur `:missionId`, visibilité vérifiée par `PolicyGuard`, 404 sinon), avec `@Can`, `@Public` et `@SessionOnly`. Le test `policy/routes.test.ts` parcourt les modules de `AppModule`, lit les métadonnées de chaque route et échoue si l'une n'en a aucune. Il fige aussi les listes des routes publiques (3), sans double authentification (6) et `@Authenticated` (5), et interdit `@Authenticated` sur une écriture de mission. Une route nouvelle sans politique, ou une exception nouvelle, fait donc échouer la suite et force une décision.
5. **Verrou de phase des propositions.** `apply` et `discard` des propositions de WP-08 portent `@RequiresPhase('mapping')` (constat de WP-20 et WP-21).
6. **Journal pino, masqué par construction** (`@processia/config/logger`). Les champs sont filtrés par nom (`scrub` : secrets, jetons, cookies, courriel, texte, description, instruction, réponse, instantané…), les messages libres passent par `maskText` (paramètres d'une requête SQL échouée coupés, jetons, clés `sk-…`, mots de passe d'URL, cookies, troncature à 300 caractères), les erreurs sont réduites à leur type, leur code SQLSTATE et leurs lignes de pile. Le journal d'accès (`httpLogger`) n'écrit que le gabarit de la route (`/missions/:missionId/…`), le statut, la durée, l'identifiant du compte et celui de la mission : ni URL réelle, ni chaîne de requête, ni corps, ni en-tête. Tous les `new Logger(...)` des services passent par l'adaptateur Nest (`PinoNestLogger`), dans l'API, le worker et le serveur de coédition. Niveau : `LOG_LEVEL`.

## Alternatives écartées

- CSP statique dans `next.config.ts` avec `'unsafe-inline'` : plus simple, mais n'apporte presque rien contre une injection de script.
- `nestjs-pino` : ajoute une dépendance pour peu ; l'adaptateur fait 60 lignes et applique le masquage de bout en bout.
- Masquage par `redact` de pino seul : il exige de connaître les chemins ; le filtre par nom de champ et le masquage des messages couvrent aussi les objets imprévus.
- Inférer la politique des routes sans décorateur : une garde par défaut « tout refusé » casserait les routes de connexion ; la déclaration explicite se vérifie par test.

## Conséquences

- Toutes les pages sont dynamiques (pas de prérendu) : coût négligeable pour une application authentifiée.
- Une dépendance de plus dans l'API (`helmet`) et dans `@processia/config` (`pino`).
- `LOG_LEVEL` (défaut `info`) est une nouvelle variable.
- Une dépendance qui évalue du code (`eval`, `new Function`) serait bloquée par la CSP : le test E2E des violations (`z-durcissement.spec.ts`) l'attrape.
- Le limiteur de débit des routes `/auth/*` compte par IP vue par l'API : derrière le proxy du web, tous les clients partagent la même IP. À traiter avec un `trust proxy` configuré au déploiement (voir WP-25, « Suite »).
