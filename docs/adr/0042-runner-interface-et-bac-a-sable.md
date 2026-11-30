# 0042. Runner : interface par file pg-boss et bac à sable jetable

- Statut : acceptée
- Date : 2026-11-30
- Références : `docs/specs/increment-2.md` sections 1.2, 1.3, 3.2, 4.3 et fiche WP-32 ; ADR 0003, 0005, 0016, 0032, 0033 ; [PO-304], [PO-305], [PO-360] à [PO-364]

## Contexte

À partir de l'incrément 2, du code écrit par l'IA doit être compilé, testé et lancé. Ce code est **non fiable** : il peut contenir une erreur grossière (boucle sans fin, fuite mémoire), une vulnérabilité ou une instruction hostile (injection par un document de la mission, dépendance piégée). Il ne doit jamais tourner dans l'API ni dans le worker, qui détiennent les accès à la base, au stockage et aux clés IA. WP-33 (agent), WP-34 (contrôles) et WP-37 (recette) ont besoin d'un même service qui exécute des commandes sur un espace de travail et rend des rapports, et WP-41 devra le faire tourner sur Kubernetes.

## Décision

1. **Un service séparé, `apps/runner`, sans port ouvert.** Il consomme la file pg-boss **`appgen.run`** (schéma `pgboss`, rôle propriétaire, comme l'API et le worker). Les producteurs (WP-33, WP-34, WP-37, côté API ou worker) déposent une tâche ; le runner écrit le rapport dans le bucket des artefacts (`runner/<mission>/<tâche>/report.json`) et renvoie `{ status, reportKey }` comme sortie du job. Pas de nouvelle tentative automatique (`retryLimit: 0`) : une exécution de code n'est jamais rejouée sans décision de l'appelant. Une tâche invalide fait échouer le job sans rien exécuter ni journaliser de son contenu.
2. **Contrat dans `@processia/contracts` (`runner/`)** : trois sortes de tâches (`checks`, `recette.start`, `recette.stop`) validées par zod, et leurs rapports. Une tâche ne contient **aucune ligne de commande** : une liste d'étapes tirées d'un catalogue fermé (`install`, `typecheck`, `lint`, `test`, `build`, `e2e`, `a11y`, `script`), où `script` nomme un script du `package.json` du projet. Le code arbitraire du projet ne s'exécute que par ces scripts, dans le bac à sable. Ni variable d'environnement ni secret ne passent par la tâche.
3. **Source** : archive `.tar.gz` de l'espace de travail, dans S3 sous `workspaces/<mission>/` (le runner refuse une clé hors du préfixe de la mission : cloisonnement ADR 0003) ; une source `local` n'est acceptée qu'avec `RUNNER_ALLOW_LOCAL_SOURCES` (développement et tests). La **révision** (commit) est un libellé recopié au rapport : l'extraction `git archive` d'une révision est faite par l'appelant (WP-33, qui possède l'espace de travail Git), pas par le runner, afin que le runner n'exécute aucun outil Git sur un dépôt produit par l'IA.
4. **Un conteneur jetable par tâche** (pilote Docker), créé à partir de l'image fixe `processia-runner-build` (`apps/runner/image/Dockerfile` : Node 22, pnpm 10 préparé hors ligne, Chromium et polices de l'image Playwright). Garanties, toutes vérifiées par `runner.int.test.ts` :
   - réseau **interne** créé pour la tâche (`docker network create --internal`) : aucune route vers l'extérieur ni vers l'hôte ;
   - utilisateur 10001 non root, `--cap-drop ALL`, `no-new-privileges`, `--init`, aucune liaison de dossier de l'hôte, jamais le socket Docker ;
   - système de fichiers de l'image **en lecture seule** ; seuls `/workspace` et `/tmp` sont inscriptibles, en `tmpfs` bornés (`diskMb`) ;
   - mémoire sans swap, processeurs, nombre de processus (`--pids-limit`, contre les fork-bombs), descripteurs de fichiers ;
   - durée : délai par étape et pour la tâche ; au dépassement le **conteneur entier est tué** et les étapes suivantes sont sautées ; mémoire dépassée : étape `oom` ;
   - l'archive est **extraite dans le conteneur** (`tar` en entrée standard), jamais sur l'hôte ;
   - environnement de base minimal, sans aucune variable de la plateforme ; tout est supprimé à la fin (`finally`), et un balayage (`sweep`) retire au démarrage les ressources abandonnées par un arrêt brutal. Les ressources portent le préfixe `RUNNER_RESOURCE_PREFIX` et des étiquettes `processia.runner*` : le nettoyage ne touche jamais autre chose (les tests utilisent `runner-test-`).
5. **Contrôle des dépendances avant toute exécution** et miroir npm : voir ADR 0043.
6. **Services voisins éphémères** à la demande (`services: ['postgres', 'minio']`) : conteneurs `postgres:17` et MinIO sur le réseau interne de la tâche (alias `postgres`, `s3`), données en `tmpfs`, mot de passe aléatoire par tâche transmis aux seules commandes du projet (`DATABASE_URL`, `S3_*`), buckets créés à la demande.
7. **Environnements de recette** (`recette.start` / `recette.stop`) : compose d'une application sur un nom de projet et un port dédiés ; validation et réécriture du compose décrites dans l'ADR 0043. Un environnement porte la mission (étiquette) : seule cette mission peut l'arrêter ; il expire (4 heures par défaut, [PO-361]) et le runner balaie les expirés toutes les minutes.
8. **Abstraction du pilote** (`SandboxDriver`, `SandboxSession`, `EnvironmentDriver` dans `driver.ts`) : le runner ne parle qu'à ces interfaces. `DockerDriver` est le seul pilote livré ; `createDriver` refuse `RUNNER_DRIVER=kubernetes` jusqu'à WP-41. Correspondance prévue pour Kubernetes :

   | Docker (WP-32)                        | Kubernetes (WP-41)                                                                             |
   | ------------------------------------- | ---------------------------------------------------------------------------------------------- |
   | conteneur de session                  | pod par tâche, `restartPolicy: Never`, `activeDeadlineSeconds`                                 |
   | `--read-only`, `--cap-drop`, `--user` | `readOnlyRootFilesystem`, `capabilities.drop: [ALL]`, `runAsNonRoot`, seccomp `RuntimeDefault` |
   | réseau `--internal`                   | `NetworkPolicy` « tout refuser » ; seul le pod du miroir sort                                  |
   | `tmpfs` borné                         | `emptyDir` `medium: Memory` avec `sizeLimit`                                                   |
   | conteneurs voisins                    | conteneurs du même pod (`localhost`)                                                           |
   | compose de recette + passerelle       | espace de noms par environnement, service et `Ingress` internes                                |

## Alternatives écartées

- **API HTTP interne authentifiée** : ouvre un port sur le service le plus dangereux de la plateforme et impose un secret partagé entre l'API et le runner. La file pg-boss est déjà authentifiée par la base, durable, observable, et n'expose rien. Le prix est l'attente : le producteur interroge `getJobById` ou attend l'événement `run.progress` de son module (un appel synchrone n'existe pas).
- **Exécuter dans le worker avec `child_process` ou `vm`** : aucun isolement réseau ni mémoire, accès aux secrets du worker. Écarté par la spécification (1.3).
- **Docker dans Docker, ou socket Docker monté dans un conteneur** : le pilote parle au démon de l'hôte du runner. En production, le runner devra tourner sur sa propre machine (ou sous Kubernetes) : un accès au socket Docker équivaut à root. C'est une raison de plus de ne pas l'empaqueter dans `docker-compose.prod.yml` (voir WP-32, « Suite »).
- **Volume Docker nommé et disque réel pour l'espace de travail** : le disque n'a pas de quota portable avec Docker (`--storage-opt size` dépend du système de fichiers). Un `tmpfs` borné respecte la limite partout, au prix de la mémoire : la limite de mémoire de la tâche couvre aussi l'espace de travail (voir Conséquences).
- **Un conteneur par commande** : chaque commande repartirait d'un espace de travail vide (installation à refaire) ; un conteneur par tâche partage `node_modules` entre les étapes.
- **Arrêter seulement le processus fautif au dépassement de délai** : un code qui a dépassé son délai (ou saturé les processus) n'est plus digne de confiance, et `docker exec` n'a pas de moyen sûr de tuer un arbre de processus. On tue le conteneur.

## Conséquences

- **Mémoire** : `/workspace` et `/tmp` sont en mémoire vive et comptent dans `memoryMb` (3 Go par défaut). Un projet dont `node_modules` et les compilations dépassent cette taille doit demander plus ([PO-360]) ; sur Scaleway, la taille des nœuds en dépendra.
- **Journaux** : le runner journalise par pino (masqué) des identifiants, des codes et des durées ; la sortie des commandes, qui peut contenir du code du client, n'est que dans le rapport (bucket cloisonné). Aucune route : `routes.test.ts` n'a rien à couvrir, et `policy.test.ts` du runner vérifie qu'aucun serveur HTTP (hors miroir et test de port libre) ni `console.*` n'y est ajouté.
- **Conservation** : le préfixe `runner/<mission>/` et `workspaces/<mission>/` du bucket n'est pas encore purgé avec la mission (ADR 0033) : [PO-363], dette de WP-32.
- **Pas de contrôle de configuration par empreinte** (spécification 3.2, « hors de portée de l'IA ») : c'est le rôle de `packages/checks` (WP-34), qui fournira ses fichiers de configuration dans l'archive ; le runner garantit seulement l'isolement.
- **Sécurité de Chromium** : le profil seccomp par défaut de Docker interdit le bac à sable interne de Chromium ; le projet généré doit lancer Chromium sans son bac à sable quand `CHROMIUM_NO_SANDBOX=1` (variable posée par le runner). Le conteneur lui-même est l'isolement.
- **Nouvelles variables** `RUNNER_*` dans `@processia/config` et `.env.example` ; nouvelle frontière `apps/runner` → `config`, `contracts`, `db`.
