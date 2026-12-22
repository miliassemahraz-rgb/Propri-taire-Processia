# 0058. Documentation de l'application générée

- Statut : acceptée
- Date : 2026-12-22
- Références : spécification increment-2 sections 5.1 et 6 ; [PO-480] à [PO-485] ; WP-40

## Contexte

Le paquet livré au client doit contenir un guide par rôle et une documentation technique, produits à
partir du modèle de l'application et vérifiés contre l'application, avec des captures automatiques. La
plateforme n'exécute jamais le code généré hors du bac à sable (spécification 1.3) et ne démarre pas
d'environnement de recette ([PO-451]).

## Décision

1. **Déterministe d'abord.** La documentation technique (modèle de données, circuits, règles, écrans,
   routes de l'API) et la structure des guides sont des projections du modèle et du code approuvé
   (`packages/appgen/src/docs`). Les routes viennent de `scanControllers`, les écrans des marqueurs
   `@model app_screen:<clé>` des pages (`packages/checks`, importé sans modification).
2. **L'IA ne rédige que la prose** : pipeline `docs`, un appel par rôle, qui rend une introduction et
   une phrase d'usage par écran. Le contrôle sémantique refuse un code d'écran absent du rôle ou une
   adresse, un lien ou un chemin relatif dans le texte ; la prose est échappée avant écriture. Le
   contexte de l'appel est un texte fixe : nom de l'application et rôle sont dans les données
   balisées.
3. **Un écran n'est cité que s'il existe** : présent dans le modèle et réalisé par une page. Les autres
   sont comptés dans le résumé du paquet. Une vérification relit les fichiers produits (guide par
   rôle, renvois vers les écrans et images écrits par le code, codes cités par la prose, adresses,
   couverture technique ; un code d'écran cité dans un texte du modèle n'est pas un renvoi) ; un défaut fait échouer le paquet
   (`DOCUMENTATION_INVALID`).
4. **Format** : Markdown sous `docs/` dans le paquet, plus une archive `.tar` à part, téléchargeable
   depuis la page « Versions » (route `GET …/packages/:packageId/documentation`,
   `@Can('mission.read_workspace')`, journal d'audit).
5. **Captures hors du worker** : la commande `capture-docs` se connecte, avec un compte par rôle, à
   une application de recette démarrée par l'opérateur, et dépose les images dans
   `APP_DOCS_CAPTURES_DIR/<mission>/<révision>/<rôle>/`. Le worker les lit à la construction ; une
   image d'un rôle n'apparaît que dans le guide de ce rôle. Une reconstruction du paquet du même
   code (version 1.1.0, [PO-461]) est permise quand, pour un couple rôle/écran que la documentation
   peut montrer, une image est arrivée ou a été remplacée (taille ou date) depuis le **dernier**
   paquet prêt. La vérification ne lit que taille, date et signature ; le contenu est lu par le
   worker. La purge d'une mission (ADR 0033) supprime son dossier de captures ; un échec de suppression est journalisé et noté dans la trace d'audit (`capturesPurged: false`) sans faire échouer la purge.
6. Colonnes `app_packages.documentation` (résumé) et `documentation_key` (migration 0017) : aucune
   table nouvelle.

## Alternatives écartées

- Faire rédiger la documentation entière par l'IA : non vérifiable, coûteuse, non déterministe.
- Démarrer l'application depuis le worker pour la photographier : exécution de code généré hors du
  bac à sable.
- PDF ou HTML : demande une bibliothèque de rendu nouvelle ou un rendu maison ([PO-480]).

## Conséquences

- Sans passage de `capture-docs`, le paquet est livré sans images (le résumé l'affiche).
- Une erreur du fournisseur d'IA ou un budget épuisé empêche la construction du paquet ([PO-482]).
- La commande dépend de `playwright-core` (déjà utilisé par `packages/exports`) et d'un Chromium.
