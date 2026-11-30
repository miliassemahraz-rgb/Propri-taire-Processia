# 0040. Squelette de départ des applications générées : emplacement, autonomie, contenu

- Statut : acceptée
- Date : 2026-11-30
- Références : `docs/specs/increment-2.md` sections 1.4, 3.5, 7 (WP-31) ; [PO-302], [PO-303], [PO-314], [PO-316] ; [PO-350] à [PO-355]

## Contexte

Une première génération complète du pilote dépasse largement le plafond de 20 € [PO-306] si l'IA doit réécrire à chaque client l'authentification, l'administration, la mise en page, les notifications ou les documents. [PO-316] retient un projet de départ écrit et testé une fois, copié dans chaque application puis modifié librement ; [PO-302] veut que chaque application reste autonome.

## Décision

1. **Emplacement** : `templates/app-skeleton/`, un projet pnpm indépendant (son `pnpm-workspace.yaml`, son `pnpm-lock.yaml`, ses scripts `lint`, `typecheck`, `test`, `test:int`, `e2e`, `check`). Il est hors du workspace de Processia (`pnpm-workspace.yaml` racine inchangé), hors de son ESLint (`templates/**` ignoré) et de Prettier (`.prettierignore`), hors de Vitest racine. Une CI dédiée (`.github/workflows/skeleton.yml`) le vérifie.
2. **Autonomie** : aucune dépendance `@processia/*` (interdit par ESLint et par la liste blanche). Ce qui servait (TOTP, chiffrement des secrets, CSP à nonce, i18n typé, reprise des courriels, matrice des droits) est **copié** et adapté. Le WP-33 copie le dossier tel quel dans l'espace de travail Git de la génération.
3. **Pile** (PO-303) : NestJS 11 (API et worker), Next.js 16 (App Router), PostgreSQL via `pg` (SQL paramétré, migrations en TypeScript), S3 (`@aws-sdk/client-s3`), `nodemailer`, `zod`, `@node-rs/argon2`. Pas d'ORM, pas de file de tâches (le worker est une boucle périodique) : le moins de dépendances possible, donc le moins de surface à contrôler et à faire relire. L'IA peut ajouter à la liste blanche (décision tracée, ADR 0041).
4. **Contenu** : connexion collaborateur (mot de passe argon2id, TOTP RFC 6238 enrôlé à la première connexion) et client externe (mot de passe seul, accès limité aux dossiers affectés, 404 sur tout autre) [PO-314] ; verrouillage après 5 échecs, session en base à nouvelle valeur à chaque étape, CSRF par jeton ; administration des utilisateurs, rôles et affectations ; délégation temporaire (rôles effectifs calculés à chaque requête) ; charte (`branding.ts` : nom, logo, couleurs, contrastes WCAG AA testés) ; interface française sans texte en dur ; composants accessibles ; journal en ajout seul (déclencheur SQL) ; centre de notifications et courriels avec reprise (5 essais, 30 s, 1, 2, 4 min) ; documents S3 versionnés ; conservation et purge (`PURGE_ORDER` vérifié par test) ; registre des dossiers portant `app_version` (spécification 5.3) ; `CONVENTIONS.md` (3.5).
5. **Politique de route** : comme Processia (ADR 0032), chaque route déclare `@Can`, `@Public`, `@SessionOnly` ou `@Authenticated` ; un test énumère les routes et fige les listes.
6. **Ports et noms** (pour cohabiter avec la pile de Processia) : projet compose `app-skeleton`, PostgreSQL 55432, MinIO 59000/59001, SMTP Mailpit 51025 (interface 58025), API 53001, sonde du worker 53002, web 53000 ; tous modifiables.
7. **Production** : l'API applique les migrations et crée le premier administrateur au démarrage (`BOOTSTRAP_ADMIN_*`) ; elle refuse les secrets de démonstration quand `NODE_ENV=production` sauf `ALLOW_DEMO_SECRETS=true` (démonstration locale du compose).

## Alternatives écartées

- Un paquet publié `@processia/app-core` partagé : contredit [PO-302] (pas de socle commun).
- Un sous-dossier du workspace de Processia : le lint, les frontières de paquets et le lockfile de Processia s'appliqueraient au squelette, et l'autonomie ne serait pas vérifiée.
- Drizzle, pg-boss, React Aria : déjà éprouvés dans Processia, mais plus de dépendances à faire passer en liste blanche, plus de code à faire écrire ou relire à l'IA ; reconsidérables si le plan de génération le justifie.

## Conséquences

- Un défaut du squelette se corrige dans `templates/` puis se reporte application par application (note de correctif, spécification 3.6).
- Le squelette a son propre `pnpm-lock.yaml` à maintenir : `pnpm audit` y est un contrôle bloquant (la mise à jour de Vitest en 4.1 a été nécessaire : la 3.2 tirait `tinypool` vulnérable).
- La CI du squelette tourne seulement quand ses fichiers changent.
