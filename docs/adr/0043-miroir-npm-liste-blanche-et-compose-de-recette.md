# 0043. Miroir npm en liste blanche et durcissement du compose de recette

- Statut : acceptée
- Date : 2026-11-30
- Références : `docs/specs/increment-2.md` sections 3.2, 3.4, 4.3 ; ADR 0042 ; [PO-302], [PO-362], [PO-364]

## Contexte

Le bac à sable n'a aucun accès réseau, mais l'installation des dépendances en exige un : le code généré a besoin de Next.js, NestJS, etc. La spécification demande un miroir npm en lecture et une liste blanche versionnée (3.4). Par ailleurs, l'environnement de recette est décrit par un fichier compose écrit (ou modifié) par l'IA : lancé tel quel sur le démon Docker de l'hôte, un compose hostile (`privileged`, montage de `/`, `network_mode: host`) serait une évasion complète.

## Décision

### Liste blanche et miroir

1. **Liste blanche versionnée** : `apps/runner/allowlist/dependencies.json` (`{ version: 1, dependencies: [noms] }`), construite à partir des dépendances de Processia (même technologie, [PO-303]) : frameworks, ORM, tests, composants accessibles, documents, outils. Elle porte sur les **dépendances directes** déclarées par les `package.json` du projet. Pas de plage de versions : la version est celle du verrou et de l'audit (WP-34).
2. **Contrôle préalable** (`checkManifests`, avant toute commande du projet) : tous les `package.json` de l'espace de travail (hors `node_modules`) sont lus par le runner ; tout nom hors liste est refusé (`DEPENDENCY_NOT_ALLOWED`, rapport `refused`, étapes sautées, rien n'a été exécuté ni téléchargé). Une version doit viser le **registre** : les formes Git, URL, `file:`, `link:`, alias `npm:` (qui contourneraient la liste) sont refusées (`DEPENDENCY_SPEC_FORBIDDEN`), de même dans `overrides`, `resolutions` et `pnpm.overrides`. `workspace:` n'est admis que pour un paquet de l'espace de travail. Une **décision du consultant** (`allowDependencies` dans la tâche) lève le refus pour les noms cités ; le rapport répète ces noms dans `extraDependencies` ([PO-362]).
3. **Miroir** (`apps/runner/src/mirror.ts`, autonome, copié dans un conteneur voisin de la tâche) : seule voie de sortie, présente **pendant l'étape `install` seulement**. Il est sur le réseau interne (alias `registry`, port 4873) et sur un réseau avec sortie. Il n'accepte que `GET` et `HEAD`. Un paquet est servi si son nom est dans la liste (étendue des décisions du consultant) ou s'il a été déclaré comme dépendance, dépendance optionnelle ou de pair par les métadonnées d'un paquet autorisé déjà servi : les dépendances **transitives** passent sans allonger la liste, mais pas un paquet que rien d'autorisé ne référence. Les adresses d'archives des métadonnées sont réécrites vers le miroir. Refus : 403 avec le nom. C'est la deuxième ligne : le contrôle préalable laisse passer un nom autorisé, le miroir arrête ce qui ne l'est pas, même si le projet contourne le contrôle (script de pnpm, `.pnpmfile.cjs`).
4. **Installation** : `pnpm install --ignore-scripts --ignore-pnpmfile --registry http://registry:4873/`, après suppression des `.npmrc` du projet (ils pourraient désigner un autre registre) ; `CI=true` fait exiger le verrou (`--frozen-lockfile`) quand il existe. Le squelette (WP-31) ne doit donc pas dépendre d'un `.npmrc`. L'amont est `RUNNER_NPM_UPSTREAM` (registre officiel par défaut ; un miroir d'entreprise ou un faux registre en test).
5. **Limite connue** : le miroir juge sur le **nom**, pas sur la version ni sur le contenu. L'audit des vulnérabilités (`pnpm audit` demande le réseau) et la recherche de paquets malveillants relèvent de WP-34.

### Compose de recette

6. **Le compose est de la donnée hostile** : ce que le runner lance est la configuration **réécrite**, jamais le texte reçu. Étapes : (a) refus des clés qui lisent des fichiers de l'hôte à la résolution (`env_file`, `include`, `extends`, `secrets`, `configs`) ; (b) résolution par `docker compose config --format json --no-interpolate --no-env-resolution --no-path-resolution` dans un dossier vide, avec un environnement réduit à `PATH`, `HOME` et aux variables Docker (rien du runner : ni base, ni S3, ni clés) ; (c) validation de la configuration résolue (`compose.ts`) ; (d) démarrage de cette configuration par `docker compose up -d --wait --no-build`.
7. **Refusé** : `privileged`, `cap_add`, `devices`, `pid`, `ipc`, `uts`, `network_mode`, `userns_mode`, `volumes_from`, `sysctls`, `cgroup_parent`, `runtime`, `gpus`, `build`, montages de l'hôte (`bind`) ou volume non déclaré, volumes et réseaux externes ou à options, pilotes autres que `local`/`bridge`, plus de 12 services, image hors des préfixes de `RUNNER_RECETTE_IMAGE_PREFIXES` (`IMAGE_NOT_ALLOWED`). **Pas de `build`** : une construction d'image exécuterait le Dockerfile du projet avec l'accès réseau du démon ; les images de l'application sont construites en amont (WP-37/WP-38) et chargées dans le démon.
8. **Réécrit** : `ports`, `labels`, `container_name`, `extra_hosts`, `dns`, `logging`, `deploy` retirés (les étiquettes `processia.runner*` d'un service ne doivent pas permettre d'usurper une passerelle) ; `security_opt: no-new-privileges` ; limites par service (512 Mo sans swap, 1 processeur, 256 processus) que le compose ne peut que réduire ; **tous les réseaux deviennent `internal: true`**. Les noms issus de la résolution (projet factice) sont retirés des réseaux et volumes.
9. **Publication** : un conteneur **passerelle** du runner (`RUNNER_GATEWAY_IMAGE`, relais TCP de 12 lignes, lecture seule, sans privilège, 128 Mo) est rattaché aux réseaux du projet après leur démarrage et publie `127.0.0.1:<port>` vers le service d'entrée (`entry`). L'application est donc joignable sur son seul port, et ne peut pas sortir ([PO-364]). Les étiquettes de la passerelle portent mission, port et expiration : `recette.stop` vérifie la mission ; le balayage détruit les expirés. La destruction (`down`) retire par étiquette de projet conteneurs, réseaux et volumes, sans dépendre du binaire compose ni du fichier d'origine.
10. **Disponibilité** : le démarrage n'est déclaré réussi qu'après une réponse HTTP (statut < 500) du chemin de `readiness` à travers la passerelle ; sinon tout est détruit et le rapport est `failed`.

## Alternatives écartées

- **Allowlist avec fermeture transitive précalculée** (résoudre l'arbre à l'avance) : lourd, à recalculer à chaque version, et inutile : la règle « déclaré par un paquet autorisé » donne le même effet sans calcul.
- **`--offline` avec un magasin pnpm préchauffé** : exige de figer toutes les versions dans l'image ; l'IA choisirait parmi un catalogue figé. Possible plus tard comme optimisation de la vitesse.
- **Analyser le YAML du compose soi-même** : sources d'erreurs (ancres, fusions, interpolation). `docker compose config` normalise et c'est la configuration normalisée qu'on valide et qu'on lance.
- **Autoriser `build` avec `network: none`** : un Dockerfile qui installe des dépendances a besoin du réseau ; `none` rendrait la recette inutilisable.
- **Publier le port du service directement** : le réseau devrait alors avoir une passerelle, donc une route de sortie ; la passerelle propre du runner supprime ce compromis.

## Conséquences

- La recette de l'incrément exige des **images prêtes** : WP-37 doit les produire (construction dans le bac à sable, puis `docker load`, ou registre local) et ajouter leur préfixe à `RUNNER_RECETTE_IMAGE_PREFIXES` (`processia-app-` par défaut).
- Le compose du paquet client (WP-38) peut publier des ports et utiliser des étiquettes : elles sont ignorées en recette. Une recette qui doit sortir (OCR avec la clé du PO, [PO-322]) demandera une exception explicite par hôte ([PO-364]).
- Les dépendances ajoutées au squelette (WP-31) doivent l'être aussi à la liste blanche, dans le même commit.
- Un nom autorisé reste un risque de chaîne d'approvisionnement (version malveillante) : le miroir ne le couvre pas (point 5).
