# 0034. Images de production et démonstration docker compose

- Statut : acceptée
- Date : 2026-11-29
- Références : spécification 1.1 et section 7 (WP-25), ADR 0001, ADR 0016, ADR 0023, ADR 0031, [PO-224], [PO-226]

## Contexte

Seules des images de développement existaient (`apps/*/Dockerfile.dev`, code copié, outils de test) et un `Dockerfile.worker` jamais construit. Le périmètre demande des Dockerfiles de production multi-étapes et un `docker-compose.prod.yml` qui démarre l'ensemble avec le fournisseur factice. WP-24 a laissé une exigence : le worker doit embarquer Chromium, une police sans empattement et le binaire natif de `resvg`.

## Décision

1. **Un seul `Dockerfile` à la racine, quatre cibles** : `api`, `worker`, `collab`, `web`. L'étape `build` installe (`--frozen-lockfile`), compile avec Turborepo, puis extrait pour l'API et le serveur de coédition leurs seules dépendances de production avec `pnpm deploy --legacy --prod`. Les cibles ne contiennent ni tests ni outils de développement et tournent sans privilèges (`node`, ou `pwuser` pour le worker).
2. **Web : serveur autonome Next.js** (`NEXT_OUTPUT=standalone`, tracé depuis la racine du monorepo). `API_URL` (réécriture `/api`) est figée à la construction (argument de build, `http://api:3001` par défaut) ; `turbo.json` la déclare pour qu'elle atteigne `next build` et entre dans la clé de cache. `COLLAB_PUBLIC_URL`, lue par `proxy.ts`, reste une variable d'exécution.
3. **Worker : image Playwright** (`mcr.microsoft.com/playwright:v1.65.1-noble`), qui apporte Chromium (version couplée à `playwright-core` 1.65.1) et `fonts-liberation`. Le Node de l'image est remplacé par celui des autres cibles (22), et `fontconfig` associe `sans-serif` à Liberation Sans (l'image désignait sinon une police CJK) : même rendu que sur un poste de développement. Le binaire `@resvg/resvg-js` (linux-x64-gnu) est celui de la dépendance installée.
4. **Dépendances de production corrigées** : `@processia/test-fixtures` passe en dépendance de l'API : le fournisseur factice (par défaut, ADR 0006) rejoue les scénarios du pilote qui y vivent. Sans cela, l'image ne démarrait pas.
5. **`docker-compose.prod.yml`** (projet `processia-prod`, volumes distincts de ceux du développement) : `postgres`, `minio` + `minio-init`, `mailpit`, `migrate` (tâche unique : rôles, migrations, et en démonstration le seed), `api`, `worker`, `collab`, `web`. Aucun port de l'API n'est publié (le navigateur passe par `/api`). Les ports se règlent par `PROCESSIA_WEB_PORT`, `PROCESSIA_COLLAB_PORT`, `PROCESSIA_S3_PORT` et `PROCESSIA_MAIL_PORT`.
6. **S3 vu du navigateur** : `S3_PUBLIC_ENDPOINT` (facultative) sert à signer les URL de téléchargement, l'API continuant à joindre S3 par son nom interne.
7. **Secrets** : aucun vrai secret dans git. Le compose porte des valeurs de démonstration publiques (préfixe `demo-only-`) ; en production, `loadEnv` refuse un secret qui contient `dev-only`, `demo-only`, `change-me` ou la clé de développement de MinIO, sauf `ALLOW_DEMO_SECRETS=1`, que seul le compose de démonstration pose. `load-env.mjs` tolère l'absence de `.env` (les scripts de migration tournent dans l'image).
8. **Proxy d'entreprise à la construction** : un contexte nommé facultatif `--build-context extra-ca=<dossier de .crt>` installe un certificat racine pour Node pendant `pnpm install`.
9. **CI** : un job `images` construit les quatre cibles, démarre la démonstration et vérifie `/api/health` et la CSP.

## Alternatives écartées

- Un Dockerfile par application : quatre fois l'installation et la compilation ; la mise en cache de BuildKit sur une seule étape `build` est plus simple.
- Worker sur `node:22-bookworm-slim` avec `apt install chromium fonts-liberation` : image plus petite (environ 1 Go de moins), mais non constructible dans l'environnement des agents (dépôts Debian bloqués) et version de Chromium décorrélée de Playwright.
- Image distroless pour l'API : pas de shell pour les contrôles de santé `node -e` ; gain faible.
- Secrets générés par le compose : le démarrage ne serait plus reproductible ; une variable d'environnement les remplace.

## Conséquences

- L'image du worker pèse environ 4 Go (Chromium, Firefox, WebKit de l'image Playwright) ; réduire en n'installant que Chromium est une amélioration possible [PO-226].
- Le compose de démonstration sème des comptes au mot de passe public (`DEMO_SEED=0` le désactive) : à ne jamais exposer [PO-224].
- Les images ne sont ni signées, ni analysées, ni publiées dans un registre.
