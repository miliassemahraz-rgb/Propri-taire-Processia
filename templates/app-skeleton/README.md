# Squelette des applications générées

Projet de départ **autonome** (PO-302, PO-316), copié dans chaque application générée par Processia puis étendu par l'IA. TypeScript : NestJS (API et worker), Next.js (web), PostgreSQL, stockage S3 (MinIO), Mailpit en développement. Aucune dépendance `@processia/*`. Spécification : `docs/specs/increment-2.md` (1.4, 3.2, 3.5) ; décisions : ADR 0040 et 0041.

Fonctions : connexion collaborateur (mot de passe + TOTP) et client externe (mot de passe seul, accès limité à ses dossiers) ; utilisateurs, rôles, affectations ; délégation temporaire ; charte (nom, logo, couleurs, contrastes vérifiés) ; interface en français sans texte en dur ; composants accessibles ; journal en ajout seul ; centre de notifications et courriels avec reprise ; documents S3 versionnés ; conservation et purge ; registre des dossiers avec version de l'application.

## Démarrer

```bash
pnpm install
pnpm services:up          # postgres 55432, minio 59000, mailpit 51025 (interface 58025)
pnpm db:migrate           # migrations + premier administrateur (BOOTSTRAP_ADMIN_* de .env.example)
pnpm dev                  # API 53001, web 53000 ; worker : pnpm --filter @app/api dev:worker
```

Pile complète en conteneurs : `docker compose up --build --wait` (projet `app-skeleton`). Derrière un proxy d'entreprise : `EXTRA_CA_DIR=<dossier de .crt>`.

## Contrôles

```bash
pnpm check        # lint, typecheck, tests, liste blanche, secrets, analyse statique, audit, empreinte
pnpm test:int     # intégration (services requis)
pnpm e2e          # build puis Playwright + axe-core (PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH si Chromium déjà installé)
```

Voir `checks/README.md` et `CONVENTIONS.md`.
