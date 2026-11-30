# Processia : spécification technique et plan de réalisation de l'incrément 2 (« Application générée »)

Statut : **proposition soumise au PO**. Aucun lot ne démarre avant sa validation.

Ce document prolonge `docs/specs/increment-1.md`. Les décisions de cadrage sont consignées dans `docs/po/DECISIONS.md` (PO-300 à PO-315, validées par le PO le 2026-11-30). Les questions qui restent ouvertes sont en section 8 (PO-316 et suivantes).

## 0. Objet, périmètre et principes directeurs

### 0.1 Contenu de l'incrément 2 (CDC 11.2, modifié par le cadrage)

À partir du TO-BE validé d'une mission, Processia :

1. propose un **modèle de l'application** (objets, champs, écrans par rôle, états et transitions, circuits de validation, règles, droits, délégations, notifications, documents, exceptions, indicateurs, conservation, charte), que le consultant ajuste par dialogue ;
2. produit des **maquettes interactives** des écrans principaux, validées par le client [PO-307] ;
3. fait **écrire le code complet de l'application par l'IA** [PO-304], dans la même technologie que Processia [PO-303], sous la forme d'un **projet autonome propre au client**, sans socle partagé [PO-302] ;
4. soumet ce code à des **contrôles automatiques**, à une **relecture IA séparée** et à la **relecture du consultant** avant la recette [PO-305] ;
5. déploie l'application dans un **environnement de recette**, avec des données fictives et des scénarios de test dérivés du TO-BE ; le PO, puis le cabinet, recettent [PO-313] ; le consultant corrige par dialogue ;
6. produit un **paquet autonome téléchargeable** (code, images, fichiers de déploiement, documentation) [PO-310] et une **commande unique** d'installation et de mise à jour (sauvegarde, migration, retour arrière) ;
7. gère les **versions** : pour chaque version, le consultant choisit, dossier par dossier ou en bloc, de migrer les dossiers en cours ou de les laisser se terminer sur l'ancienne version, les deux versions tournant alors côte à côte [PO-311].

Périmètre fonctionnel de l'application du pilote : **P03, P04, P05 (suivi), P06 et P10** [PO-300].

### 0.2 Critère d'acceptation (CDC 11.2)

L'application P03 à P06 et P10 du pilote est générée, recettée avec les scénarios générés, installée sur une machine du PO distincte de la plateforme [PO-308], puis mise à jour une fois avec migration de dossiers, une fois avec des dossiers terminés sur l'ancienne version, et une fois avec un échec provoqué suivi du retour arrière automatique.

### 0.3 Hors périmètre de l'incrément 2

- Connecteurs (Sage / ACD, paie, EDI, banque, signature électronique, SSO, messagerie et agenda) : incrément 3. La signature électronique de CDC 5.2 attend son fournisseur.
- Agents IA dans l'application (classement, extraction, anomalies, rédaction, aide à la décision) : incrément 4. Seuls l'**OCR par l'IA du client** [PO-312] et l'**assistant d'aide** (CDC 5.7) sont livrés ici.
- Simulation dynamique, transcription audio, process mining : incrément 4.
- Application mobile, canal de mise à jour automatique, chartes par client avancées : incrément 5.
- Hébergement de production chez le client : c'est lui qui l'exploite ; l'incrément fournit le paquet et la procédure.

### 0.4 Principes directeurs

- **Le modèle de l'application est la source de l'intention ; le code en est une réalisation.** Le code écrit par l'IA n'est pas reproductible à l'identique [PO-304] : la traçabilité passe par le modèle versionné, le journal de génération et les contrôles, pas par le déterminisme.
- **Aucun code n'atteint la recette sans les trois contrôles** [PO-305] : automatiques, relecture IA séparée, approbation du consultant sur les différences.
- **Aucune sortie de l'IA ne modifie le modèle de l'application sans décision humaine** (même règle que l'incrément 1).
- **Chaque application est un projet autonome** [PO-302] : un correctif d'un défaut commun doit être reporté application par application ; Processia aide à ce report (section 3.6) sans le rendre automatique.
- **Budget IA par génération : 20 €** [PO-306]. Une génération qui atteint le plafond s'arrête proprement à un point de reprise ; le consultant relance.
- **Aucune donnée de production ne transite par la plateforme.** La recette n'utilise que des données fictives.
- Les règles de l'incrément 1 restent en vigueur (CLAUDE.md) : interface en français sans texte en dur, RGAA, cloisonnement des missions, politique déclarée sur chaque route, journaux sans contenu.

### 0.5 Décisions de cadrage (rappel)

| Réf.   | Décision                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------ |
| PO-300 | Processus de l'application du pilote : P03 à P06 et P10                                                                  |
| PO-301 | Le code de l'application est généré (et non interprété par un moteur commun)                                             |
| PO-302 | Chaque application est un code autonome complet, sans socle commun ; les correctifs sont reportés application par application |
| PO-303 | Même technologie que Processia : TypeScript, Next.js, NestJS, PostgreSQL, stockage S3                                     |
| PO-304 | C'est l'IA qui écrit le code                                                                                             |
| PO-305 | Contrôles avant recette : automatiques, relecture par le consultant, relecture IA séparée                                 |
| PO-306 | Plafond de coût IA : 20 € par génération                                                                                 |
| PO-307 | Étape « Conception de l'application » avec maquettes interactives validées par le client                                  |
| PO-308 | Installation de test « client » sur une machine du PO, avec Docker                                                        |
| PO-309 | Scaleway, ouvert en fin d'incrément pour la plateforme et les recettes                                                    |
| PO-310 | Livraison par paquet téléchargeable seulement (pas de dépôt Git ni de registre par client)                                |
| PO-311 | Mise à jour : migration des dossiers ou fin sur l'ancienne version, au choix du consultant, comme le CDC                   |
| PO-312 | OCR de la GED par le fournisseur d'IA du client                                                                          |
| PO-313 | Recette par le PO, puis session guidée avec le cabinet avant l'acceptation                                                |
| PO-314 | Connexion : double facteur pour les collaborateurs, mot de passe seul pour les clients externes                           |
| PO-315 | Un lot initial solde les dettes de l'incrément 1                                                                          |

## 1. Architecture

### 1.1 Vue d'ensemble

```
Processia (plateforme)
 ├─ apps/web          + espaces « Conception », « Génération », « Recette », « Versions »
 ├─ apps/api          + modules AppDesign, Mockups, Generation, Review, Acceptance (recette), Releases
 ├─ apps/worker       + files appgen.* (génération, contrôles, relecture, paquet)
 ├─ apps/runner  NEW  exécute le code généré dans un bac à sable (build, tests, axe, analyses, démarrage de recette)
 └─ packages
     ├─ model         + méta-modèle de l'application (app-model) et ses opérations
     ├─ ai            + pipelines app.propose, app.edit, mockup, code.plan, code.write, code.fix, code.review, testdata, docs, migration.map
     ├─ appgen  NEW   orchestration de l'agent de génération : plan, découpage en tâches, budget, reprise, espace de travail
     ├─ checks  NEW   contrôles automatiques et rapports (compilation, lint, tests, axe, sécurité)
     └─ release NEW   paquet, signature, commande processia-app (installation, mise à jour, retour arrière)

Application générée (un projet autonome par client et par version)
 ├─ web  (Next.js)   ├─ api (NestJS)   ├─ worker (tâches, OCR, courriels)
 ├─ PostgreSQL       ├─ stockage S3 (MinIO dans le paquet)
 └─ processia-app    commande d'installation et de mise à jour, livrée dans le paquet
```

### 1.2 Espace de travail de génération

- Chaque génération travaille dans un **espace de travail Git local** (dépôt nu stocké dans le stockage S3 de la plateforme, cloisonné par mission). Chaque étape de l'agent est un commit ; l'historique sert de journal et de point de reprise.
- Une génération est **incrémentale** : l'agent part du code de la version précédente et ne réécrit que les parties touchées par la différence de modèle (`diffAppModel`). Une première génération part d'un **squelette de départ** (voir PO-316).
- Le dépôt n'est jamais publié : le client reçoit un paquet [PO-310]. L'export de l'historique Git peut être joint au paquet (PO-319).

### 1.3 Bac à sable d'exécution (`apps/runner`)

Le code écrit par l'IA n'est **jamais exécuté dans le processus de l'API ni du worker**. Le runner :

- reçoit une tâche (révision du code, commandes autorisées), lance un conteneur jetable à partir d'une image de construction fixe (Node, pnpm, Chromium, PostgreSQL et MinIO éphémères) ;
- n'a **aucun accès réseau sortant**, hormis un miroir de paquets npm en lecture (liste blanche des dépendances, section 3.4) ;
- limite le temps, la mémoire et le disque, et renvoie les journaux et rapports ;
- démarre aussi les **environnements de recette** (section 4).

En développement, le runner pilote Docker sur la machine ; sur Scaleway, il crée des pods dans un espace de noms dédié (ADR à écrire).

### 1.4 Ce que contient l'application générée

Le code est autonome [PO-302] mais doit offrir les fonctions de CDC 5.2 limitées au périmètre de 0.3 :

| Fonction                   | Exigence minimale vérifiée par les contrôles                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Données                    | Schéma PostgreSQL issu du dictionnaire de données ; import et export CSV/Excel                                         |
| Écrans                     | Liste, recherche, fiche et formulaire pour chaque objet et chaque rôle ; conformes aux maquettes validées              |
| Workflows                  | États, transitions, tâches affectées, délais, relances, conformes au TO-BE                                             |
| Circuits de validation     | Enchaînements de validation et de correction du TO-BE                                                                 |
| Règles                     | Tables de décision du registre des règles, appliquées côté serveur                                                     |
| Droits                     | Par rôle, par enregistrement (« mes dossiers »), par champ ; délégation temporaire                                     |
| Notifications              | Centre de notifications, liste de tâches, courriels (SMTP fourni par le client), y compris aux externes               |
| Documents                  | GED : stockage, classement, versions, recherche plein texte, OCR par l'IA du client [PO-312] ; génération de documents |
| Tableaux de bord           | Indicateurs du TO-BE (délais par étape, retards, taux de rejet, charge par acteur)                                     |
| Traçabilité                | Journal append-only : qui, quoi, quand                                                                                 |
| Exceptions                 | Circuit par exception modélisée ; signalement générique d'une situation imprévue                                       |
| RGPD                       | Durées de conservation, export et effacement des données d'une personne, fiche de registre                             |
| Administration             | Utilisateurs, rôles, affectations, configuration SMTP et IA                                                            |
| Connexion                  | Collaborateurs : mot de passe et TOTP ; clients externes : mot de passe seul, accès à leurs seuls dossiers [PO-314]    |
| Aide                       | Aide contextuelle et assistant IA (fournisseur du client), guide par rôle                                              |
| Accessibilité, langue      | RGAA (axe-core sans violation `serious` ni `critical`), français, textes externalisés                                  |
| Versions parallèles        | Chaque dossier porte la version de l'application qui le traite (section 5.3)                                           |

## 2. Méta-modèle de l'application (`packages/model/app`)

Le modèle de l'application (`AppModel`) est un document JSON versionné, comme le modèle métier, rattaché à une mission en phase `application` (nouvelle phase après la clôture du TO-BE). Chaque élément référence les éléments du TO-BE dont il découle (`fromIds`), ce qui permet de signaler les écarts quand le TO-BE évolue.

| Concept                | Contenu principal                                                                                              |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| `AppEntity`            | Objet métier persistant ; champs typés (texte, nombre, montant, date, énumération, référence, document) ; contraintes |
| `AppRole`              | Rôle applicatif (issu des acteurs du TO-BE), interne ou externe                                                 |
| `AppScreen`            | Écran (liste, fiche, formulaire, tableau de bord, tâches) ; rôles ; champs affichés, masqués, en lecture seule   |
| `AppWorkflow`          | États, transitions (rôle, condition, règle), tâches, délais, relances, escalades                                 |
| `AppRule`              | Table de décision (entrées, sorties, lignes), rattachée à une transition ou à un champ                         |
| `AppPermission`        | Rôle × objet × action, portée d'enregistrement, restrictions de champs ; délégations                           |
| `AppNotification`      | Événement, destinataires, canal, gabarit                                                                        |
| `AppDocumentType`      | Type de pièce, classement, conservation, OCR                                                                    |
| `AppIndicator`         | Formule sur les états et horodatages, seuils                                                                     |
| `AppException`         | Circuit d'exception modélisé                                                                                     |
| `AppRetention`         | Durées de conservation par objet, base légale                                                                    |
| `AppBranding`          | Nom, logo, couleurs (contrastes RGAA vérifiés)                                                                   |

Opérations pures, comme pour le modèle métier : `applyAppChangeSet`, `checkAppCoherence` (écrans sans rôle, transition sans rôle, champ référencé inconnu, règle incomplète…), `diffAppModel` (base de la génération incrémentale et des correspondances de migration).

## 3. Génération du code par l'IA

### 3.1 Déroulement

1. **Plan** (`code.plan`) : à partir de `diffAppModel` et de la description du squelette, l'IA produit une liste de tâches (fichiers à créer ou modifier, ordre, tests attendus). Le plan est affiché au consultant avec l'estimation de coût.
2. **Écriture** (`code.write`) : une tâche à la fois, avec en contexte le modèle de l'application réduit à la tâche, les conventions du projet généré et les fichiers voisins. Chaque tâche se termine par un commit dans l'espace de travail.
3. **Contrôles** (section 3.2) dans le runner après chaque lot de tâches.
4. **Correction** (`code.fix`) : en cas d'échec, l'IA reçoit le rapport et corrige ; au plus **3 tours** par contrôle en échec (PO-318), puis arrêt avec rapport.
5. **Relecture IA séparée** (`code.review`) : un appel indépendant, sans l'historique de l'écriture, relit la différence complète sur la sécurité (injections, contrôle d'accès, secrets, cloisonnement des données d'un client externe) et la conformité au modèle ; les constats sont classés par gravité.
6. **Relecture du consultant** : la page « Génération » montre la différence de code par fichier, les rapports de contrôle et les constats de la relecture IA. Le consultant approuve ou demande une correction par dialogue. Sans son approbation, rien ne part en recette.

### 3.2 Contrôles automatiques (`packages/checks`)

| Contrôle                | Outil                                                                             | Bloquant |
| ----------------------- | --------------------------------------------------------------------------------- | -------- |
| Installation            | pnpm, dépendances de la liste blanche uniquement                                  | oui      |
| Compilation et typage   | tsc strict                                                                        | oui      |
| Lint                    | ESLint (règles fixées par Processia, non modifiables par l'IA)                    | oui      |
| Tests unitaires         | Vitest, écrits par l'IA                                                           | oui      |
| Scénarios du TO-BE      | Playwright : un scénario par chemin du processus, exceptions comprises (section 4.2) | oui   |
| Accessibilité           | axe-core sur chaque écran                                                         | oui (`serious`, `critical`) |
| Sécurité                | audit des dépendances, recherche de secrets, analyse statique (règles OWASP)      | oui (gravité haute) |
| Conformité minimale     | présence de chaque objet, écran, état et rôle du modèle (inventaire déterministe) | oui      |

Les fichiers de configuration des contrôles sont **hors de portée de l'IA** : elle ne peut ni les modifier ni désactiver un test pour passer un contrôle (vérification par empreinte).

### 3.3 Budget et reprise [PO-306]

- Chaque appel est journalisé dans `ai_calls` avec son coût, comme à l'incrément 1. Le compteur de la génération s'arrête au plafond de 20 € : la tâche en cours se termine, l'état est commité, la génération passe à `paused_budget`.
- Le consultant relance une nouvelle génération, qui reprend au point d'arrêt avec un nouveau plafond. Le coût cumulé de la version est affiché.
- Les contrôles (runner) ne consomment pas d'IA. La relecture IA séparée compte dans le budget.
- Estimation : une première génération complète de l'application du pilote demandera **plusieurs relances** (voir risques, section 8.2).

### 3.4 Dépendances autorisées

Une liste blanche versionnée dans Processia (frameworks, ORM, bibliothèques de composants accessibles, OCR, PDF, etc.) ; toute dépendance hors liste fait échouer l'installation et est signalée au consultant, qui peut l'ajouter (décision tracée).

### 3.5 Conventions du code généré

Le squelette de départ et un fichier `CONVENTIONS.md` placé dans chaque projet généré fixent la structure (modules par objet, migrations, i18n, tests). Ce fichier fait partie du contexte de chaque appel `code.write`.

### 3.6 Report d'un correctif commun [PO-302]

Quand un défaut est corrigé dans une application, Processia enregistre la correction comme **note de correctif** (description, différence de code). Pour chaque autre application, le consultant peut demander à l'IA d'appliquer la note : c'est une génération ordinaire, soumise aux mêmes contrôles et relectures.

## 4. Conception, maquettes et recette

### 4.1 Conception de l'application et maquettes [PO-307]

- Pipeline `app.propose` : depuis le TO-BE clos, l'IA propose le modèle de l'application (tout en `hypothesis`) ; le consultant confirme, corrige ou rejette, et modifie par dialogue (`app.edit`, sur le modèle du dialogue de l'incrément 1).
- Pipeline `mockup` : pour chaque écran principal (une liste, une fiche, un formulaire et le tableau de tâches par rôle), une maquette interactive HTML statique produite à partir du modèle et de la charte, sans données réelles.
- Les maquettes et le modèle de l'application sont soumis au validateur par le circuit de l'incrément 1 (nouveau type de soumission `app_design`). Le validateur commente et valide ; la génération n'est possible qu'après cette validation.

### 4.2 Données fictives et scénarios de recette

- Pipeline `testdata` : jeux de données fictifs réalistes par objet (clients, dossiers, pièces de test), sans aucune donnée réelle.
- Scénarios : un par chemin du processus du TO-BE, exceptions comprises, produits **à partir du modèle** (énumération des chemins du graphe d'états) puis rédigés en étapes lisibles ; ils servent à la fois aux tests Playwright et à la recette humaine.

### 4.3 Environnement de recette

- Pendant l'incrément : conteneurs lancés par le runner sur la machine de développement [PO-309]. En fin d'incrément : sur Scaleway, un environnement par mission et par version de recette, détruit après la livraison.
- Page « Recette » : lien vers l'application de recette, comptes de test par rôle, liste des scénarios à dérouler avec un état (réussi, échec, bloqué) et un commentaire ; un échec ouvre une demande de correction que le consultant traite par dialogue (nouvelle génération incrémentale).
- La recette est close quand tous les scénarios sont réussis ou acceptés avec réserve par le PO.

## 5. Paquet, installation, mise à jour, versions

### 5.1 Paquet [PO-310]

Archive `.tar` signée (signature Ed25519, clé de la plateforme), contenant : le code source, les images de conteneurs exportées, `compose.yaml`, la commande `processia-app`, la documentation (guide par rôle, documentation technique), le modèle de l'application et sa version, un manifeste avec les empreintes. Elle est téléchargeable depuis la page « Versions » de la mission.

### 5.2 Commande `processia-app`

- `install` : vérifie la signature et les prérequis, crée les secrets locaux, lance les conteneurs, applique les migrations, crée le premier administrateur.
- `update <paquet>` : vérifie la signature, **sauvegarde** la base et les documents, applique la décision de migration de la version (section 5.3), vérifie la santé de l'application ; en cas d'échec, **restaure** la sauvegarde et relance l'ancienne version.
- `rollback`, `backup`, `status`.

### 5.3 Versions et sort des dossiers en cours [PO-311]

Pour chaque nouvelle version, le consultant choisit :

- **Migration** : `migration.map` propose les correspondances d'états et de champs à partir de `diffAppModel` ; le consultant les valide ; l'IA écrit le script de migration, testé dans le runner sur une copie des données fictives de recette.
- **Fin sur l'ancienne version** : les dossiers ouverts restent sur la version N ; les nouveaux dossiers démarrent sur N+1. Le paquet N+1 contient alors les **deux applications** et un **aiguillage** (proxy inverse) qui route chaque dossier vers sa version d'après le registre des dossiers ; les données communes (utilisateurs, rôles, documents) sont partagées par un service commun. Quand le dernier dossier de N est clos, une mise à jour retire N.
- Le choix peut être différent par processus (PO-320).

## 6. Documentation et aide

Pipeline `docs` : guide utilisateur par rôle et documentation technique (modèle de données, workflows, règles, API), produits à partir du modèle de l'application et vérifiés contre l'application (captures automatiques par Playwright). Aide contextuelle par écran ; assistant IA de l'application, alimenté par le guide et le modèle, avec le fournisseur du client.

## 7. Lots de travail (WP-27 à WP-42)

Même organisation qu'à l'incrément 1 : planification et revue par l'orchestrateur, développement par des agents en worktree, fusion, vérification complète (lint, typecheck, test, test:int, build, E2E) et poussée sur GitHub après chaque lot. Plages PO et ADR attribuées à chaque agent au lancement.

### WP-27 Dettes de l'incrément 1 et CI [PO-315]

- **Dépend de** : rien.
- **Périmètre** : CI GitHub verte (lint, typecheck, test, test:int, build, E2E) ; relecture de la phase de mission sans rechargement ; reprise des courriels non envoyés ; scénario factice robuste à l'insertion de texte ; route BPMN sur version figée pour le validateur ; message guidé en cas de recomposition bloquée.
- **Acceptation** : la CI passe sur `main` ; chaque dette corrigée a son test.

### WP-28 Méta-modèle de l'application

- **Dépend de** : WP-27.
- **Périmètre** : schémas zod de 2., opérations `applyAppChangeSet`, `checkAppCoherence`, `diffAppModel`, persistance versionnée (tables `app_models`, `app_model_versions`), phase `application`.
- **Acceptation** : tests unitaires de chaque opération ; un modèle de l'application du pilote écrit à la main passe la cohérence ; `diffAppModel` produit des différences stables.

### WP-29 Conception de l'application : proposition et dialogue

- **Dépend de** : WP-28.
- **Périmètre** : pipelines `app.propose` et `app.edit`, scénario factice du pilote, page « Conception » (arbre du modèle, détail, décisions, dialogue, historique).
- **Acceptation** : depuis le TO-BE clos du pilote, un modèle de l'application cohérent est proposé en `hypothesis` ; une modification par dialogue crée une version ; axe-core sur la page.

### WP-30 Maquettes interactives et validation de la conception

- **Dépend de** : WP-29.
- **Périmètre** : pipeline `mockup`, rendu dans un cadre isolé, soumission `app_design` dans le circuit de validation, portail du validateur étendu.
- **Acceptation** : les maquettes des écrans principaux de P03 à P06 et P10 sont produites, commentées et validées par le validateur de test ; la génération est verrouillée avant cette validation.

### WP-31 Squelette de départ des applications générées

- **Dépend de** : WP-27. **Peut avancer en parallèle de WP-28 à WP-30.**
- **Périmètre** : projet de départ copié dans chaque application (PO-316) : authentification [PO-314], administration des utilisateurs et rôles, mise en page avec charte, i18n, composants accessibles, journal de traçabilité, centre de notifications et courriels, stockage de documents, conservation, `CONVENTIONS.md`, configuration des contrôles.
- **Acceptation** : le squelette seul passe tous les contrôles de 3.2 ; il démarre dans le runner.

### WP-32 Runner et bac à sable d'exécution

- **Dépend de** : WP-27.
- **Périmètre** : `apps/runner`, image de construction, isolement réseau, miroir npm en liste blanche, limites, rapports ; démarrage et arrêt d'environnements de recette.
- **Acceptation** : un code qui tente un accès réseau ou une écriture hors de son espace échoue ; un build et des tests du squelette s'exécutent et rapportent ; tests d'intégration.

### WP-33 Agent de génération : plan, écriture, budget, reprise

- **Dépend de** : WP-28, WP-31, WP-32.
- **Périmètre** : `packages/appgen`, pipelines `code.plan`, `code.write`, `code.fix`, espace de travail Git, budget 20 € et reprise, page « Génération » (plan, progression, coût, journal), fournisseur factice qui rejoue une génération enregistrée.
- **Acceptation** : avec le fournisseur factice, une génération du pilote produit un code qui compile ; un plafond atteint met en pause et la relance reprend au bon point ; aucun identifiant de modèle IA en dur.

### WP-34 Contrôles, relecture IA et relecture du consultant

- **Dépend de** : WP-33.
- **Périmètre** : `packages/checks` (3.2), boucle de correction, pipeline `code.review`, vue des différences et approbation du consultant.
- **Acceptation** : un défaut injecté de chaque catégorie (test en échec, violation axe, secret, dépendance hors liste, contrôle d'accès manquant) est détecté ; la modification d'un fichier de configuration des contrôles par l'IA est refusée ; sans approbation, la recette est impossible.

### WP-35 Fonctions métier générées : données, écrans, droits, workflows, règles

- **Dépend de** : WP-34.
- **Périmètre** : prompts, conventions et contrôles de conformité pour les objets, écrans, droits par champ et par enregistrement, délégations, workflows, circuits de validation, règles, relances, escalades, exceptions ; scénarios Playwright du TO-BE.
- **Acceptation** : l'application du pilote générée passe les scénarios de P03 et P04 (réels ou rejoués par le fournisseur factice).

### WP-36 Fonctions générées : GED, OCR, documents, indicateurs, RGPD, aide

- **Dépend de** : WP-35.
- **Périmètre** : GED (versions, recherche, OCR par l'IA du client [PO-312]), génération de documents, tableaux de bord, conservation et droits des personnes, fiche de registre, aide contextuelle et assistant IA.
- **Acceptation** : scénarios de P05, P06 et P10 ; un export et un effacement des données d'une personne sont vérifiés ; l'OCR passe par le fournisseur configuré (factice en test).

### WP-37 Données fictives, scénarios et environnement de recette

- **Dépend de** : WP-35.
- **Périmètre** : pipeline `testdata`, scénarios lisibles, page « Recette », demandes de correction, clôture de la recette.
- **Acceptation** : la recette du pilote se déroule dans le navigateur : scénarios réussis, un échec ouvre une correction qui produit une nouvelle version de recette.

### WP-38 Paquet et commande `processia-app`

- **Dépend de** : WP-37.
- **Périmètre** : construction et signature du paquet, téléchargement, `install`, `update`, `rollback`, `backup`, `status`.
- **Acceptation** : le paquet s'installe sur une machine vierge avec Docker ; une signature altérée est refusée ; un échec provoqué pendant `update` restaure l'ancienne version.

### WP-39 Versions, migration et versions parallèles

- **Dépend de** : WP-38.
- **Périmètre** : page « Versions », `migration.map`, script de migration testé sur copie, aiguillage et service commun pour la fin sur l'ancienne version.
- **Acceptation** : une version N+1 avec migration fait passer des dossiers en cours au bon état ; une version N+1 avec fin sur l'ancienne version laisse les dossiers ouverts sur N et ouvre les nouveaux sur N+1 ; le retrait de N après clôture du dernier dossier fonctionne.

### WP-40 Documentation générée

- **Dépend de** : WP-36.
- **Périmètre** : pipeline `docs`, guide par rôle, documentation technique, captures automatiques, inclusion dans le paquet.
- **Acceptation** : chaque rôle du pilote a son guide ; chaque écran cité existe ; la documentation technique couvre objets, workflows, règles et API.

### WP-41 Plateforme sur Scaleway [PO-309]

- **Dépend de** : WP-38. Démarre quand le PO a ouvert le compte.
- **Périmètre** : infrastructure décrite en code (Kubernetes managé, PostgreSQL managé, stockage objet, registre), déploiement de Processia et des recettes, sauvegardes, supervision minimale.
- **Acceptation** : Processia tourne sur Scaleway ; une recette y est démarrée et détruite ; coût mensuel mesuré et dans le budget.

### WP-42 Acceptation de bout en bout de l'incrément 2

- **Dépend de** : WP-39, WP-40, WP-41.
- **Périmètre** : scénario d'acceptation de 0.2 (automatisé jusqu'au paquet ; installation sur la machine du PO guidée par une procédure), session de recette avec le cabinet [PO-313], rapport d'acceptation.
- **Acceptation** : critère de 0.2 ; compte rendu de la recette avec le cabinet ; coût IA réel de la génération du pilote mesuré.

### Récapitulatif des dépendances

```
WP-27 ─┬─ WP-28 ─ WP-29 ─ WP-30
       ├─ WP-31 ─┐
       └─ WP-32 ─┴─ WP-33 (après WP-28) ─ WP-34 ─ WP-35 ─┬─ WP-36 ─ WP-40 ─┐
                                                          └─ WP-37 ─ WP-38 ─┬─ WP-39 ─┤
                                                                            └─ WP-41 ─┴─ WP-42
```

WP-30 doit être validé avant la première génération réelle du pilote (WP-35 en mode réel).

## 8. Risques et décisions à faire valider par le PO

### 8.1 Questions ouvertes (valeur par défaut appliquée tant que le PO n'a pas tranché)

| Réf.   | Question                                                         | Valeur par défaut proposée                                                                                                                                                                                                                                                                                                  |
| ------ | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PO-316 | Squelette de départ                                              | Un projet de départ (authentification, administration, mise en page, i18n, accessibilité, traçabilité, notifications, stockage) écrit et testé une fois, **copié** dans chaque application puis modifié librement par l'IA. Chaque application reste autonome [PO-302], mais l'IA n'a pas à réécrire ces briques à chaque client, ce qui rend le plafond de 20 € tenable. |
| PO-317 | Modèle IA de la génération de code                               | Le modèle le plus capable du fournisseur pour `code.plan` et `code.review`, le modèle intermédiaire pour `code.write` et `code.fix` ; configurables par le PO, jamais en dur.                                                                                                                                                |
| PO-318 | Nombre de tours de correction par contrôle en échec              | 3, puis arrêt avec rapport au consultant.                                                                                                                                                                                                                                                                                   |
| PO-319 | Historique Git dans le paquet                                    | Non par défaut ; joignable sur demande (réversibilité, CDC 9.7).                                                                                                                                                                                                                                                            |
| PO-320 | Choix migration ou fin sur l'ancienne version                    | Par processus, pour chaque version.                                                                                                                                                                                                                                                                                         |
| PO-321 | Qui valide la conception et les maquettes                        | Le validateur de la mission (le client), par le circuit de l'incrément 1.                                                                                                                                                                                                                                                   |
| PO-322 | Clé IA de l'application de recette                               | Fournisseur factice en recette, sauf pour vérifier l'OCR et l'assistant, avec la clé du PO.                                                                                                                                                                                                                                 |
| PO-323 | SMTP des applications                                            | Fourni par le client à l'installation ; Mailpit en recette.                                                                                                                                                                                                                                                                 |

### 8.2 Risques

| Risque                                                                                                                                                         | Probabilité | Impact | Réponse                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| **Plafond de 20 € insuffisant** : une première génération complète du pilote représente plusieurs dizaines de milliers de lignes, soit plusieurs fois ce plafond en jetons | Élevée      | Moyen  | Squelette de départ (PO-316), génération incrémentale, relances successives ; coût cumulé mesuré au WP-33 et rapporté au PO avant WP-35        |
| Code écrit par l'IA non reproductible : deux générations du même modèle diffèrent                                                                              | Certaine    | Moyen  | Traçabilité par le modèle, l'espace de travail Git et les contrôles ; génération incrémentale plutôt que complète                             |
| Défauts de sécurité dans le code généré                                                                                                                        | Moyenne     | Élevé  | Trois contrôles [PO-305], configuration des contrôles hors de portée de l'IA, bac à sable sans réseau                                          |
| Versions parallèles (fin sur l'ancienne version) complexes à générer et à exploiter                                                                           | Élevée      | Élevé  | Lot dédié (WP-39) ; aiguillage et service commun écrits dans le squelette, pas par l'IA                                                       |
| Applications autonomes : correctifs à reporter un par un [PO-302]                                                                                              | Certaine    | Moyen  | Notes de correctif et report assisté (3.6) ; coût de maintenance à refléter dans le contrat (section 12 du CDC)                                |
| Problèmes de déploiement découverts tard (cloud ouvert en fin d'incrément [PO-309])                                                                            | Moyenne     | Moyen  | Runner et paquet testés tôt avec Docker ; WP-41 démarrable dès le compte ouvert                                                               |
| Cabinet non engagé pour la session de recette [PO-313]                                                                                                         | Moyenne     | Élevé  | Prévenir le cabinet dès la validation de la conception (WP-30)                                                                                |
| OCR par l'IA du client : coût par pièce et envoi des pièces au fournisseur [PO-312]                                                                            | Certaine    | Moyen  | Mention dans la fiche de registre RGPD générée ; désactivable par l'administrateur du client                                                  |

### 8.3 Coûts récurrents de l'incrément 2 (estimation)

| Poste                                   | Quand                     | Ordre de grandeur                                        |
| --------------------------------------- | ------------------------- | -------------------------------------------------------- |
| IA de génération de code                | Dès WP-35 en mode réel    | 20 € par génération ; plusieurs générations par version |
| Scaleway (plateforme, recettes)         | WP-41, fin d'incrément    | 100 à 250 € par mois (CDC 11.3)                          |
| IA de l'OCR et de l'assistant           | Chez le client            | À la charge du client                                    |
