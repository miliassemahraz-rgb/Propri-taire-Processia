Indicateurs du modèle (`app_indicator`) :

- un registre des indicateurs, marqué `@model app_indicator:<clé>`, qui cite entre guillemets chaque état observé (`fromStateKey`, `toStateKey`, `stateKey`), la mesure, l'unité, les seuils d'alerte et les rôles qui les voient ;
- chaque valeur se calcule côté serveur depuis l'historique des circuits (durée entre deux entrées d'état, taux de refus, retards d'après les échéances du circuit) et les tables métier ; aucune valeur n'est saisie ni écrite à la main ;
- le niveau (`ok`, `warning`, `critical`) suit les seuils du modèle ; un indicateur sans seuil reste « ok » ;
- les routes sont sous `@Can('indicator.read')` et chaque indicateur n'est servi qu'aux rôles du modèle (403 sinon) ; une date de référence (`asOf`, refusée en production) permet de rejouer les délais ;
- un écran de tableau de bord par ensemble d'indicateurs (valeur, unité, niveau et seuils), accessible, sans texte en dur.
