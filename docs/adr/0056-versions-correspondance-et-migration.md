# 0056. Versions de l'application : correspondance d'états, script de migration, plan embarqué

- Statut : acceptée
- Date : 2026-12-21
- Références : `docs/specs/increment-2.md` sections 5.1 à 5.3 et 7 (WP-39) ; [PO-320] ; [PO-470] à [PO-474] ; ADR 0002, 0050, 0054, 0055

## Contexte

Quand le modèle de l'application change, les dossiers en cours chez le client (états d'un circuit, champs) doivent rejoindre la nouvelle version, ou se terminer sur l'ancienne (PO-320, choix par processus et par version). Le modèle ne dit pas le nom des tables du code généré ; la plateforme ne voit jamais les données du client. Le script de migration agit sur la base du client : il doit être testé avant d'être appliqué, et rien ne doit changer sans décision du consultant.

## Décision

1. **`migration.map`** (`packages/model/src/app/versions.ts`, schéma Zod `MigrationMapSchema`) : un enregistrement par circuit de la version N (états de départ → états d'arrivée, table des dossiers, colonne d'état, décision `migrate` ou `finish_old`) et la liste des champs renommés. Il est **proposé** par `proposeMigrationMap` à partir de `diffAppModel` : états de même clé reconduits, puis rapprochés par libellé, puis par éléments du TO-BE (`fromIds`) ; champ renommé = un champ disparu et un champ ajouté de même type dans le même objet. La décision par défaut est la migration (sauf circuit disparu : fin sur l'ancienne version imposée). Un processus est traité comme un circuit (PO-320).
2. **Le consultant décide** : la proposition est un brouillon (`app_version_plans`, migration 0015, RLS, `PURGE_ORDER`). Il corrige les états, choisit la table (candidates lues dans les `CREATE TABLE` du code généré), la décision par circuit, puis **valide**. `validateMigrationMap` refuse un plan avec des anomalies ; modifier un plan validé le remet en brouillon (révision optimiste).
3. **Le script SQL est une projection déterministe de la correspondance validée** (`generateMigrationScript`), jamais écrit par l'IA : même plan, même script, même empreinte. Blocs `DO` idempotents (`to_regclass`, états inconnus refusés avec `MIGRATION_STATE_UNKNOWN`, trace dans `workflow_history` si la table existe, version de l'application passée à N+1 avec `SET DEFAULT`, recopie des champs renommés).
4. **Deux tests, deux lieux.** À la validation, la plateforme exécute le script deux fois sur des tables temporaires (une ligne par état de départ, transaction annulée) : états attendus, version à jour, seconde exécution sans effet. Chez le client, `processia-app update` crée une copie de la vraie base (`CREATE DATABASE … TEMPLATE`), y exécute le script deux fois dans une transaction, supprime la copie, et seulement alors l'applique ; un échec restaure l'ancienne version.
5. **Plan embarqué** : le paquet du modèle N+1 contient `migration/plan.json` (`VersionPlan` : mode, versions, modèles, empreinte du script, tables du registre, décisions), `migration/migrate.sql` régénéré avec les vraies versions du paquet, et, en mode parallèle, la source de N (ADR 0057). Tous les rangs de reconstruction du même modèle l'embarquent. Le manifeste déclare `migration.strategy` (`on-start`, `script`, `parallel`).
6. **Garde-fou de création** : si un paquet prêt existe pour un modèle plus ancien, construire le paquet suivant exige un plan validé (`409 VERSION_PLAN_REQUIRED`).
7. **Côté client** : le plan s'applique si le modèle installé est `fromModel` ; un paquet du même modèle ignore le plan ; un modèle plus récent sans plan est refusé (`MIGRATION_MISSING`, `--allow-model-jump` pour forcer). Ordre : arrêt, sauvegarde, infrastructure, migrations de schéma, test sur copie puis script, démarrage, santé.

## Alternatives écartées

- Script écrit par l'IA : non déterministe, non relisible par le PO ; la correspondance, elle, est lisible et corrigeable. Aucune sortie de l'IA ne touche donc le modèle ni les données.
- Inférer la table depuis le modèle : impossible, le code généré décide des noms ; le consultant choisit parmi des candidates.
- Tester uniquement sur la plateforme : les vraies données du client n'y sont pas ; le test sur copie est refait chez lui.

## Conséquences

- Le script suppose le schéma N+1 déjà appliqué (migrations de l'application) ; les changements de types de colonnes sont à écrire dans ces migrations.
- Les identifiants SQL sont limités à `^[a-z][a-z0-9_]{0,62}$` et toujours quotés ; aucun texte libre n'entre dans le script.
- Dette : le test de la plateforme utilise des données synthétiques ; une table partagée par deux circuits au vocabulaire d'états différent n'est pas gérée.
