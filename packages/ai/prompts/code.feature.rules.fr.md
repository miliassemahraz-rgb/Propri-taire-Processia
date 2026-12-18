Règles du modèle (`app_rule`) :

- une règle = une table de décision (colonnes d'entrée et de sortie, lignes, politique `first` ou `unique`) évaluée par un évaluateur pur et testé ; le fichier du registre porte `@model app_rule:<clé>` et cite entre guillemets chaque colonne ;
- la règle est attachée à la transition du modèle : la sortie désignée l'autorise ou la refuse (409, `RULE_NOT_SATISFIED`) ; une entrée manquante est une erreur métier (`RULE_INPUT_MISSING`), jamais un passage implicite ;
- les entrées viennent des données de l'enregistrement ou de la demande ; une entrée calculée (délai dépassé) se calcule côté serveur à partir de l'horloge ;
- chaque ligne de la table a un test unitaire.
