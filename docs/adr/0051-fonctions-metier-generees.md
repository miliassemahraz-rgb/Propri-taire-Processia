# 0051. Fonctions métier générées : droits, circuits, règles, exceptions et scénarios

- Statut : acceptée
- Date : 2026-12-18
- Références : `docs/specs/increment-2.md` sections 3.2, 4.2, 7 (WP-35) ; ADR 0002, 0041, 0046, 0050 ; [PO-430] à [PO-436]

## Contexte

WP-33 génère l'objet « Dossier client » et un écran. WP-35 doit générer les fonctions métier du pilote (P03, P04) : droits par objet, par champ et par enregistrement, délégations, circuits et tâches, règles, notifications, exceptions, écrans, et les scénarios de bout en bout du TO-BE. Le contrôle de conformité de WP-34 ne vérifiait que objets, écrans, rôles et circuits.

## Décision

- **Une source par famille dans le code généré** : tableau des droits unique (les actions de route en sont déduites), moteur de circuit pur, registre de règles (tables de décision), registre des notifications, registre des exceptions. Chaque élément porte `@model <type>:<clé>` ; un droit, sans clé, se désigne par son code en minuscules (`markerKey`, `@processia/model`).
- **Conformité étendue** (`packages/checks`) : les types `app_rule`, `app_permission`, `app_notification`, `app_exception` entrent dans l'inventaire ; les transitions, colonnes de règle, champs restreints, rôles délégataires et rôles d'étape doivent être cités entre guillemets dans le fichier de l'élément (codes `TRANSITION_MISSING`, `RULE_COLUMN_MISSING`, `FIELD_RESTRICTION_MISSING`, `DELEGATION_MISSING`, `EXCEPTION_STEP_MISSING`). Les contrôles existants (secrets, dépendances, contrôle d'accès, fichiers de contrôle) ne changent pas.
- **Scénarios** : `enumerateProcessScenarios` (`@processia/model`) énumère, de façon déterministe, les chemins simples de chaque circuit, un détour par transition non couverte et un scénario par exception ; un test `e2e/tests/*.spec.ts` le porte par `// @scenario <id>`. Le contrôle `SCENARIO_MISSING` fait partie de `conformity` et n'est exigé que lorsque plus aucune tâche d'écriture n'est en attente (les tests s'écrivent en dernier).
- **Consignes de réalisation** : fragments `code.feature.*.fr.md` joints à `code.plan` et `code.write` (bloc `<consignes_metier>`, seulement les familles concernées) ; les pipelines passent en version 2.
- **Rejeu** : l'enregistrement `generation/pilot-functions` est rejoué par le fournisseur factice quand le plan reçoit le circuit des relances ; il est distinct de l'enregistrement de WP-33.

## Conséquences

Le modèle reste la source de vérité : un droit, une règle ou un circuit absent du code est un échec de conformité. Les actions `import` et `delete`, l'export Excel et la GED restent à faire (suite). Aucun contrôle de sécurité n'est modifié : les routes déclarent toutes `@Can`.
