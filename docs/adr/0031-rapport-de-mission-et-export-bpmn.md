# 0031. Rapport de mission, images des diagrammes et export BPMN

- Statut : acceptée
- Date : 2026-11-29
- Références : spécification 6.2, 6.4 et section 7 (WP-24), CDC 3.5, 4.8, ADR 0002, ADR 0012, ADR 0023, ADR 0026, ADR 0030, [PO-210] à [PO-216]

## Contexte

Le moteur d'exports (ADR 0023) produit le dossier d'analyse à partir de `deliverableView`. Le rapport de mission doit couvrir l'analyse, l'AS-IS avec ses diagrammes, le diagnostic, le TO-BE et les gains, et l'export BPMN doit sortir l'AS-IS validé et le TO-BE recomposé. L'AS-IS est la version de la soumission `as_is` validée ; le TO-BE est la version de cause `to_be_composition` (ADR 0030).

## Décision

1. **Un constructeur pur de plus, le même document neutre.** `buildReport` (`packages/exports/src/report/build.ts`) produit un `DossierDocument` (cinq parties et une annexe) et la liste des tableaux du classeur. Les blocs `heading` et `figure` s'ajoutent à `DocBlock` ; `DocTable.numericColumns` marque les colonnes que Excel écrit en nombres. Les adaptateurs DOCX, PDF et XLSX existants restituent le document ; les images sont passées à part (`images: Map<identifiant de figure, PNG>`), de sorte que le document reste sérialisable et que les rendus sans image fonctionnent (texte « image indisponible »).
2. **Aucune hypothèse.** L'AS-IS et le TO-BE passent par `deliverableView` ; les décisions viennent de `Optimisation.decision` (TO-BE recomposé) ou, tant que la validation n'est pas close, des décisions en vigueur (`activeDecisions`).
3. **Versions figées au lancement.** `startReport` calcule l'AS-IS validé et le TO-BE (recomposition, sinon la tête) et les place dans la tâche `export.create` (`report`), comme `modelVersion` pour le dossier. Le rapport se produit dès l'AS-IS validé (409 `PHASE_LOCKED` avant). Les artefacts ont la finalité `mission_report` (liste `GET exports/report`, séparée des livrables).
4. **Images : `bpmn-js` puis `resvg`, comme la spécification 6.4.** `toBpmn` (disposition mémorisée de la version du TO-BE, qui conserve les positions de l'AS-IS) → un seul Chromium, `importXML` puis `saveSVG` (toute importation avec avertissement échoue) → PNG par `@resvg/resvg-js`. `bpmn-js` écrit les pointes de flèche en `url('#id')` : `resvg` ne les lit que sans guillemets, d'où `unquoteUrls`. Les polices viennent du système (`Liberation Sans` par défaut) : l'image du worker doit en embarquer une.
5. **Déterminisme.** Mêmes octets pour un même modèle : la bibliothèque `docx` numérote les images avec un compteur global au processus, `normalizeZip` remet les identifiants `wp:docPr` à plat.
6. **ZIP BPMN par version, sans stockage.** `CartographyService.exportZip` (`GET exports/bpmn.zip?scope=as_is|to_be`, `@RequiresPhase('mapping')`) lit la version figée, applique `deliverableView` (la disposition de la tête pour l'AS-IS) et appelle `exportBpmnZip`. Le XML est déterministe : aucune écriture de disposition à cette lecture.
7. **Interface.** Page « Exports » (`/missions/<id>/exports`) : versions projetées, boutons Word, PDF et Excel du rapport (même panneau que les livrables, `ExportPanel`), liste des fichiers produits, deux téléchargements de ZIP (`apiDownload`).

## Alternatives écartées

- Un second type de document pour le rapport : doublerait les adaptateurs ; un seul `DossierDocument` à blocs variés les réutilise.
- Images en `screenshot` de Chromium : plus simples, mais la spécification demande SVG puis `resvg`, et le SVG est la base d'une éventuelle intégration vectorielle.
- Joindre le rapport à la soumission du TO-BE : le validateur lirait le diagnostic et les gains de l'équipe ([PO-212]).
- Stocker les ZIP BPMN : le calcul est déterministe et rapide (quelques secondes pour le pilote), sans empreinte à tenir à jour.

## Conséquences

- Nouvelles dépendances de `@processia/exports` : `bpmn-js` (version déjà utilisée par le web) et `@resvg/resvg-js`.
- Le worker exige toujours Chromium ; pour le rapport, il exige aussi une police sans empattement installée (WP-25, images Docker).
- Un rapport du pilote dure une dizaine de secondes (images comprises) ; Word environ 1 Mo, PDF environ 1,7 Mo.
- Aucune migration (0005 libre).
