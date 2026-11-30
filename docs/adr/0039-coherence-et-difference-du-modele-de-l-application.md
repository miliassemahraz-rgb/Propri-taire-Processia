# 0039. Cohérence et différence stable du modèle de l'application

- Statut : acceptée
- Date : 2026-12-01
- Références : `docs/specs/increment-2.md` sections 2, 3.1 et WP-28, ADR 0038, [PO-344] à [PO-348]

## Contexte

`checkAppCoherence` décide si un modèle est prêt à être soumis au validateur puis à servir de plan de génération ; `diffAppModel` est « la base de la génération incrémentale et des correspondances de migration » (spécification 2). L'IA n'étant pas déterministe (PO-304), ces deux fonctions sont les points fixes qui bornent ce qu'elle doit écrire : elles doivent donc être pures, exhaustives et stables.

## Décision

### Cohérence

- Un constat porte `code`, `severity` (`error` ou `warning`), `elementId`, `path` (localisation précise, ex. `transitions[valider]`), `message` (français) et, au besoin, `relatedIds`. Les constats ne bloquent jamais l'enregistrement ; `appCoherenceErrors` isole les erreurs, qui interdisent la soumission au validateur et la génération (décision de WP-29 et WP-33).
- **Erreurs** (le modèle est inexploitable) : référence vers un élément absent (`DANGLING_REFERENCE`) ou du mauvais type (`REFERENCE_WRONG_KIND`, vérifié par nom de propriété : `entityId` vise un objet, `roleIds` des rôles...), clé en double (`DUPLICATE_KEY`, entre éléments d'un type et entre sous-éléments), champ, état ou transition inconnus (`UNKNOWN_FIELD_REFERENCE`, `UNKNOWN_STATE_REFERENCE`, `UNKNOWN_TRANSITION_REFERENCE`), champ de type incohérent (énumération sans valeur, référence sans objet, document sans type de pièce : `FIELD_TYPE_MISMATCH`), connexion contraire à PO-314 (`ROLE_AUTH_MISMATCH`), circuit sans exactement un état initial (`WORKFLOW_INITIAL_STATE`), charte absente ou multiple.
- **Avertissements** (à compléter) : écran sans rôle ou sans cible, objet sans champ, sans écran, sans droit de lecture ou, s'il porte des données personnelles, sans durée de conservation, rôle sans écran (sauf l'administrateur : ses écrans viennent du squelette), circuit sans état final, état inatteignable ou sans sortie, transition sans rôle, tâche sans responsable, règle incomplète (sans entrée, sortie ou ligne, ligne qui teste une entrée inconnue ou omet une sortie), règle ambiguë en politique `unique`, règle de transition non rattachée à sa transition, droit en double ou sans action, délégation à soi-même ou au-delà des droits du rôle, notification sans destinataire ou canal, indicateur dont la mesure exige un état absent ou aux seuils inversés, exception sans circuit, contraste de la charte sous 4,5 (RGAA, calcul WCAG), élément sans `fromIds` et sans justification (`FROM_IDS_MISSING`).
- **Lien avec le TO-BE** : avec `options.toBe`, chaque `fromIds` (de l'élément et de ses sous-éléments) doit désigner un élément qui existe encore (`FROM_ID_UNKNOWN`, avertissement : le TO-BE a évolué). `appElementsAffectedBy(model, ids)` répond à la question inverse (quels éléments de l'application découlent de ces éléments du TO-BE).
- **Ordre de sortie** : par élément (type dans l'ordre de dépendance `APP_KIND_ORDER`, code en ordre naturel, identifiant), puis code de constat, chemin, message. Aucun constat ne dépend de l'ordre d'insertion ni de la machine (`compareNatural`, pas de `localeCompare`).
- `applyAppChangeSet` ne renvoie en avertissements que les constats nouveaux (clé `code | élément | chemin`).

### Différence

- `AppModelDiff` : `added`, `removed`, `modified` (entrées `{ id, kind, code, label }` : un élément retiré se décrit sans relire l'ancien modèle) et `toBeVersion` (`{ from, to }` ou `null`). Une entrée modifiée porte `fields` (propriétés de premier niveau modifiées hors `meta`, triées), `content` (faux si seuls `provenance`, `fieldProvenance`, `status` ou `tags` ont changé : aucun code à écrire) et `items` : les sous-éléments ajoutés, retirés ou modifiés, par propriété et par clé (`fields`, `constraints`, `states`, `transitions`, `inputs`, `outputs`, `fieldRestrictions`, `delegations`, champs d'écran). `APP_ITEM_COLLECTIONS` liste ces collections ; les autres tableaux (lignes d'une règle, circuit d'une exception) se comparent en bloc.
- Stabilité : même couple de modèles, même sortie, octet pour octet, quel que soit l'ordre d'insertion ; ordre des types selon `APP_KIND_ORDER` (dépendances d'abord), codes en ordre naturel (`ENT-2` avant `ENT-10`), clés triées. Testé sur le pilote et sur des modèles dont l'ordre des entrées est inversé.
- Renommer une clé technique apparaît comme un retrait et un ajout : c'est ce que `migration.map` (WP-39) devra rapprocher, sur décision du consultant.

## Alternatives écartées

- **Constats bloquants à l'enregistrement** : empêcherait l'IA de proposer un modèle partiel, et le consultant de le compléter par dialogue ; on garde le principe du modèle métier (CDC 4.2).
- **Différence au niveau du JSON brut** (RFC 6902) : illisible pour le plan de génération et instable (indices de tableaux).
- **`localeCompare` pour trier** : dépend de la langue de la machine, donc de l'environnement de l'agent de génération.

## Conséquences

- WP-29 affiche les constats (erreurs d'abord) à côté de l'arbre du modèle ; WP-33 prend `diffAppModel` comme entrée de `code.plan` ; WP-34 réutilise l'inventaire (« présence de chaque objet, écran, état et rôle du modèle ») ; WP-39 réutilise `items` pour `migration.map`.
- Tout nouveau type d'élément ou de sous-élément ajoute ses références (`APP_REF_PATHS`), ses sous-éléments à clé (`APP_ITEM_COLLECTIONS`), ses contrôles et un test.
