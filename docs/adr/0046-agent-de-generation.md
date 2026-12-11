# 0046. Agent de génération : espace de travail Git, ports, budget et reprise

- Statut : acceptée
- Date : 2026-12-11
- Références : `docs/specs/increment-2.md` sections 1.2, 3.3, 7 (WP-33) ; ADR 0002, 0038, 0040, 0042 ; [PO-306], [PO-317], [PO-318], [PO-380] à [PO-383]

## Contexte

WP-33 écrit le code d'une application à partir du modèle de l'application (WP-28) en partant du squelette (WP-31) et en faisant vérifier le résultat par le runner (WP-32). Il faut un espace de travail versionné et cloisonné par mission, une IA qui ne peut rien exécuter, un coût plafonné et une génération qui reprend là où elle s'est arrêtée sans refaire les tâches faites.

## Décision

1. **Paquet `@processia/appgen`**, sans dépendance à Nest ni à la base : l'agent ne connaît que trois ports (`AiPort`, `CheckRunner`, `GenerationStore`) et un `GitWorkspace`. L'API et le worker fournissent les implémentations (ADR 0047) ; les tests unitaires utilisent un `MemoryGenerationStore`.
2. **Espace de travail Git** : le dépôt est créé dans un dossier temporaire du worker avec le CLI `git`, puis persisté en **un bundle** (`git bundle create --branches`) dans le bucket des artefacts, sous `workspaces/<mission>/repo.bundle` (cloisonné par mission, purgé avec elle, [PO-363]). Le bundle est réécrit après chaque commit : c'est le point de reprise. Une branche par version du modèle (`gen/v<N>`) ; la première génération copie `templates/app-skeleton` (un commit « squelette »), les suivantes partent de la branche de la dernière version générée. Un commit par tâche, correction comprise.
3. **Entrée** : `diffAppModel(précédent, courant)` ; refus (`MODEL_INCOHERENT`) si `checkAppCoherence` a des erreurs, refus (`NOTHING_TO_GENERATE`) si la différence est vide.
4. **Pipelines** dans `packages/ai` : `code.plan` (effort élevé, liste de tâches), `code.write` (une tâche, contexte réduit : éléments couverts, conventions, fichiers voisins bornés), `code.fix` (reçoit la fin de la sortie du contrôle en échec). **Le schéma de sortie n'offre que `write`, `replace` et `delete` de fichiers** : aucune commande shell n'existe dans le contrat, donc rien à filtrer. Modèles lus de la configuration du client (`AI_PROVIDER`, `models` par pipeline, [PO-317]) ; aucun identifiant de modèle dans le code (test `guards.test.ts`).
5. **Fichiers de contrôle intouchables** : `GitWorkspace.apply` refuse, tout ou rien, les chemins sous `checks/`, `allowlist/`, les `CONTROL_FILES` de `checks/fingerprint.mjs` (liste dupliquée dans `packages/ai/src/appgen/paths.ts`, égalité vérifiée par test), `package.json`, `pnpm-lock.yaml`, `tsconfig*.json`, ainsi que les chemins absolus ou sortant de l'arbre. Les dépendances manquantes sont signalées (`missingDependencies`) pour décision, jamais ajoutées.
6. **Budget** [PO-306] : 20 € par génération, modifiable au lancement [PO-380]. Le coût de chaque appel est calculé par l'agent avec `estimateCostEur` et la table `AI_PRICE_TABLE`, **y compris pour le fournisseur factice** (qui ne facture rien), de sorte que la pause se teste. Avant chaque appel : si `dépensé >= plafond`, la génération passe en `paused_budget` ; la tâche en cours se termine (son commit est fait). Le budget mensuel du client (`AiBudgetExceeded`) a le même effet.
7. **Reprise** : une relance crée une **nouvelle ligne** `app_generations` chaînée par `resumes_id`, qui copie le plan, les tâches faites (avec leurs commits), le compte des tours de correction et l'indicateur « contrôles dus », avec un nouveau plafond. Seules les tâches non faites s'exécutent, sur le dépôt tel que le bundle l'a gardé. Le coût cumulé d'une version est la somme des générations de cette version. Une seule génération active par mission (index unique partiel).
8. **Boucle de correction** [PO-318] : contrôles après chaque lot de 5 tâches et à la fin ; au plus 3 tours de `code.fix` par contrôle en échec (compteur `fixRounds`), puis `failed` avec `CHECKS_FAILED`. Un tour dont les modifications sont refusées compte quand même.
9. **Aucun contenu dans les journaux** : les erreurs d'une génération sont des codes stables ; les sorties de contrôles sont stockées (tronquées) dans `app_generation_checks`, jamais journalisées.

## Alternatives écartées

- Dépôt Git sur disque persistant du worker : non cloisonné, perdu à chaque conteneur, incompatible avec plusieurs workers.
- Un dépôt par version : duplique l'historique ; les branches d'un même dépôt suffisent.
- Laisser l'IA proposer des commandes filtrées ensuite : une liste de refus se contourne ; un contrat sans commande, non.
- Reprendre dans la même ligne : perd la trace du plafond de chaque relance et le coût par passage.

## Conséquences

- Le worker doit disposer de `git` (image de production à compléter, voir « Suite » de WP-33).
- Le bundle croît avec l'historique ; sa conservation suit celle de la mission.
- WP-34 ajoute des contrôles (e2e, accessibilité, sécurité) en étendant `AVAILABLE_CHECKS` et la relecture ; WP-35 enrichit les pipelines et le contexte.
