# 0057. Versions parallèles : aiguillage par dossier, service commun, retrait

- Statut : acceptée
- Date : 2026-12-21
- Références : `docs/specs/increment-2.md` section 5.3 et 7 (WP-39) ; [PO-320] ; [PO-471] à [PO-474] ; ADR 0054, 0055, 0056

## Contexte

Quand un circuit « finit sur l'ancienne version », les dossiers ouverts restent sur N pendant que les nouveaux s'ouvrent sur N+1. Le paquet N+1 doit alors contenir les deux applications, un aiguillage qui route chaque dossier vers sa version, et un service commun (utilisateurs, sessions, documents), puis l'ancienne version se retire après la clôture du dernier dossier.

## Décision

1. **Service commun = infrastructure partagée.** Une seule base PostgreSQL, un seul stockage objet et un seul service de courriels, avec les mêmes secrets pour les deux versions : comptes, sessions et documents sont donc communs. Le paquet N+1 déclare `legacy-api`, `legacy-worker`, `legacy-web` (profil Compose `legacy`, construits depuis `previous/source`) à côté des services N+1.
2. **Aiguillage** (`packages/apppack/src/router/router.ts`, sans dépendance, exécuté dans l'image de l'API N+1) : seul port publié. Il lit la version du dossier (colonne `app_version` des tables du registre du plan) à partir de l'identifiant UUID présent dans le chemin ou la requête, et envoie la requête à la version correspondante (étiquette exacte, ou par numéro majeur ou majeur.mineur). Sans identifiant de dossier : version la plus récente. Un UUID que le registre ne connaît pas (document, utilisateur, affectation) laisse la page sur sa version : le cookie existant est suivi et n'est jamais réécrit ; seule une réponse du registre (`reason: registry`) pose le cookie. Un cookie `processia_app_version` fait suivre les ressources et appels d'API de la page ; une navigation RSC entre versions reçoit une réponse qui force une vraie navigation. En-tête `x-processia-app-version`, santé `/__router/health`. `ROUTER_LEGACY_URL` vide retire N des destinations.
3. **Deux réseaux** : `default` (N+1 et infrastructure) et `legacy` (alias `api` et `web` pour N) : le code de N garde ses noms de services.
4. **Exigence de schéma** : N et N+1 partagent la base, donc les migrations de N+1 doivent être additives (expand/contract). Une instruction destructive nouvelle (`DROP TABLE|COLUMN`, `RENAME`, changement de type, `SET NOT NULL`) dans N+1 est détectée à la validation (`PARALLEL_UNSAFE_SCHEMA`) et à la construction : le mode parallèle est refusé, la migration reste possible.
5. **Retrait** : `processia-app retire <version> --yes` refuse (`OPEN_CASES_REMAIN`) tant qu'un dossier est ouvert sur cette version (états non finaux du registre), sauvegarde (motif `retire`), arrête et supprime les services de N (`stop` puis `rm -sf`, erreur `LEGACY_STOP_FAILED` si l'une échoue), vérifie qu'aucun conteneur `legacy-*` ne subsiste, et seulement alors retire le profil et la destination de l'aiguillage (`.env` restauré en cas d'échec) ; une lecture impossible du registre (`REGISTRY_UNREADABLE`, seule une table absente vaut « aucun dossier ») refuse le retrait et le test du script ; l'état local mémorise la version retirée. Tant que N est actif, une autre mise à jour est refusée (`LEGACY_STILL_ACTIVE`). `status` affiche les dossiers par version.
6. **Compatibilité** : un paquet de même modèle que celui installé ignore le plan (reconstruction du code) ; la retraite d'un échec de mise à jour restaure `.env`, profils et ancienne version.

## Alternatives écartées

- Deux bases (une par version) : les comptes et documents ne seraient plus communs, et la migration des données de N+1 serait doublée.
- Aiguillage par Traefik ou Nginx : il faudrait lire la base pour router par dossier ; un petit routeur dédié, testé, est plus simple et n'ajoute aucune dépendance.
- Aiguillage par préfixe d'URL (`/v1`, `/v2`) : casse les liens et l'application générée.

## Conséquences

- Limites connues (PO-472 à PO-474) : l'aiguillage dépend de la présence d'un UUID de dossier dans l'URL ; une route générée sans lui suit le cookie ou la version la plus récente. Il n'a pas été exercé avec les navigations RSC réelles de Next.js au-delà du scénario Docker.
- L'image de l'aiguillage est celle de l'API N+1 (elle porte `pg`) ; le script est monté depuis `tool/lib`.
