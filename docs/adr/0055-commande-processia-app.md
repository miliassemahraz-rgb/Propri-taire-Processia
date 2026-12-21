# 0055. Commande `processia-app` : installation, mise à jour avec restauration, retour arrière, sauvegarde

- Statut : acceptée
- Date : 2026-12-21
- Références : `docs/specs/increment-2.md` sections 5.2 et 7 (WP-38) ; ADR 0054 ; [PO-462] à [PO-467]

## Contexte

Le client exploite l'application sur sa machine, avec Docker. La mise à jour ne doit jamais laisser l'application dans un état inconnu : si la nouvelle version ne démarre pas ou n'est pas saine, l'ancienne revient avec ses données.

## Décision

- **Un outil Node sans dépendance, lancé par un script POSIX.** `bin/processia-app` utilise le Node 22 de la machine, sinon copie le binaire de l'image `node:22-bookworm-slim` (`docker create` puis `docker cp`, sans conteneur) : Docker reste le seul prérequis [PO-462]. Docker est piloté par `execFile` sans shell (aucun argument interprété) ; le port d'exécution est injectable, ce qui permet de tester toutes les étapes avec un Docker simulé.
- **Installation (`install <paquet>`).** Prérequis (démon Docker, Compose v2) ; vérification complète de la signature **avant** toute écriture ; extraction dans `releases/<version>` ; création du `.env` (secrets aléatoires, mode 0600, jamais écrasé ni affiché) ; copie de l'outil et de la clé de confiance (`.processia/`) ; `docker load` ; `docker compose up -d --wait` (l'API applique les migrations et crée le premier administrateur à son démarrage) ; contrôle de santé (tous les services sains, `/health` : base, stockage et **version attendue**) ; écriture de l'état. En cas d'échec le projet est arrêté (`down`, sans `-v`) et aucun état n'est écrit : la commande se relance.
- **Mise à jour (`update <paquet>`).** Vérification et extraction ; refus d'une autre application, d'une version qui n'est pas plus récente ou d'une autre clé ; chargement des images ; arrêt de l'ancienne version (`web`, `worker`, `api`) ; **sauvegarde** de la base (`pg_dump -Fc`) et du volume des documents ; démarrage de la nouvelle version (`up --wait`) puis contrôle de santé. Tout échec à partir de la sauvegarde déclenche la **restauration** : arrêt de la nouvelle version, remplacement du volume des documents, recréation de la base (`DROP DATABASE … WITH (FORCE)`, `CREATE DATABASE`, `pg_restore`), redémarrage de l'ancienne version et contrôle de santé ; l'état enregistre `failed_restored`, l'étape et un code stable. Si la restauration échoue elle-même : code de sortie 2, état `failed`, sauvegarde conservée et son chemin indiqué. Un échec avant la sauvegarde relance simplement l'ancienne version. La migration est celle de la version (`on-start`) ; WP-39 ajoutera la décision de migration et les versions parallèles.
- **Sauvegarde (`backup`).** Dossier `backups/<horodatage>-<motif>-v<version>/` (0700) : `db.dump`, `files.tar.gz`, `meta.json` (SHA-256 et taille de chaque fichier). Les noms ne contiennent ni secret ni nom de dossier ; aucune valeur de `.env` n'apparaît dans les sorties (les secrets du `.env` sont masqués dans les messages d'erreur de Docker). Une sauvegarde est contrôlée (empreintes) avant toute restauration (`BACKUP_CORRUPT`).
- **Retour arrière (`rollback --yes`).** Sauvegarde de sécurité de l'état courant, puis restauration de la sauvegarde prise avant la dernière mise à jour et redémarrage de la version précédente, dont les images sont conservées. Sans `--yes`, la commande explique la perte de données et s'arrête [PO-465].
- **État (`status`).** Version courante et précédente, services (état et santé), sauvegardes, dernière opération ; `--json` pour les scripts ; aucun secret.
- **Exclusion mutuelle et reprise.** Un verrou (`.processia/lock`, création exclusive) interdit deux opérations simultanées ; l'état est écrit de façon atomique (fichier temporaire puis renommage).
- **Données.** Les volumes nommés (`<projet>_postgres-data`, `<projet>_minio-data`) survivent aux versions ; `down` n'est jamais lancé avec `-v`. Le nom du projet Docker est choisi à l'installation (`--project`).

## Conséquences

Le retour arrière perd les données saisies depuis la mise à jour (la sauvegarde de sécurité les conserve). La sauvegarde du volume des documents se fait services applicatifs arrêtés pendant une mise à jour ; la commande `backup` autonome copie à chaud (base cohérente par `pg_dump`, documents au mieux). Pas de rétention automatique des sauvegardes ni des anciennes versions [PO-465]. Les contrôles de santé s'appuient sur `/health` du squelette ; une application dont l'API change ce contrat devra adapter l'outil. Les versions parallèles, la page « Versions » et `migration.map` restent à faire (WP-39).
