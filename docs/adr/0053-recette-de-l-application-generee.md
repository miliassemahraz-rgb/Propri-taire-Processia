# 0053. Recette de l'application générée : scénarios, données fictives, résultats, corrections

- Statut : acceptée
- Date : 2026-12-20
- Références : `docs/specs/increment-2.md` sections 3.2, 4.2, 4.3, 7 (WP-37) ; ADR 0002, 0033, 0046, 0050, 0051, 0052 ; [PO-450] à [PO-454]

## Contexte

Après la relecture et l'approbation du code (ADR 0050), le PO puis le cabinet recettent l'application. La spécification demande des données fictives, un scénario par chemin du TO-BE (lisible par le client, utilisé aussi par les tests Playwright), une page « Recette » avec un état par scénario, des demandes de correction et une clôture. Le runner ne peut démarrer une recette qu'à partir d'images déjà construites (ADR 0043), que l'incrément ne produit pas avant le paquet.

## Décision

- **Scénarios dérivés du modèle, rédigés par l'interface.** `buildRecetteScenarios` (`@processia/model`) reprend `enumerateProcessScenarios` (même identifiant que le marqueur `@scenario` du test Playwright généré) et les écrit en **étapes structurées** (début, transition avec rôles et condition, fin ; déclencheur, étapes et reprise d'une exception). Le texte français est composé par la page via `@processia/i18n` : aucune phrase en dur côté serveur, le même scénario sert la recette humaine et les tests.
- **Données fictives par le pipeline `testdata`.** L'entrée est la description des objets (champs, types, valeurs permises), jamais de donnée de mission ; la sortie est normalisée (`normalizeTestdata`) : champs inconnus retirés, valeurs bornées, jeu minimal pour un objet omis. Le fournisseur factice est le défaut ; l'appel passe par `AiService` (journal, budget).
- **Une version de recette = un code approuvé.** `app_recettes` (révision, version du modèle, jeux de données, état de l'environnement), `app_recette_scenarios` (définition lisible, résultat, commentaire, auteur) et `app_recette_corrections` (constat, état, version qui l'a reprise), toutes cloisonnées par RLS et purgées (migration 0013). La création exige la porte de WP-34 (`recetteGate`, `isApproved`) revérifiée sous verrou ; deux versions ne portent pas sur la même révision.
- **Un échec ouvre une correction ; elle passe par la génération.** Le consultant traite les demandes ouvertes en une fois : leur texte devient la demande de correction de la génération existante (`requestCorrection` : `code.fix`, contrôles, relecture). L'approbation de la révision corrigée précède la version suivante, qui rejoue tous les scénarios et marque ceux qui avaient échoué ; la version remplacée est `superseded` et ses corrections `in_progress` sont reprises (`resolved`).
- **Clôture.** Tous les scénarios sont réussis ou acceptés avec réserve (commentaire obligatoire) ; sinon `409 RECETTE_SCENARIOS_PENDING`. Une version non ouverte n'accepte plus de résultat (`RECETTE_NOT_OPEN`).
- **Environnement sans hébergement.** Simulé quand les contrôles le sont (aucun conteneur ; les résultats se notent sur la page), sinon « indisponible » : le démarrage réel par `recette.start` attend des images construites (paquet, WP-38). Aucun appel au runner, aucune infrastructure cloud, aucun changement de la liste blanche ([PO-451]).
- **Comptes de test** : un par rôle du modèle, courriel sur un domaine réservé aux essais, mot de passe fictif dérivé par HMAC de la clé maîtresse et de la version de recette : ni stocké, ni journalisé.
- **Routes** sous `missions/:id/application/recette`, verrouillées par la phase `generation` ; lecture `mission.read_workspace`, écriture `model.edit` ; le validateur est refusé.

## Conséquences

L'IA n'écrit rien dans le modèle : les données fictives sont informatives, les corrections modifient le code par la génération, sous contrôle du consultant. Le démarrage réel de l'application de recette, le chargement des données fictives dans l'application et l'enchaînement avec le paquet restent à faire ([PO-451], [PO-452]).
