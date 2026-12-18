Objets et écrans du modèle (`app_entity`, `app_screen`) :

- un objet = une table (migration), un schéma zod à l'entrée de l'API, un service et un contrôleur sous `@Can` ; les noms de colonnes et de champs reprennent les clés du modèle ; les champs calculés (numéro, état) ne se saisissent jamais ;
- les champs obligatoires, les valeurs possibles et les clés uniques du modèle sont réalisés en base ET dans le schéma ; une clé unique violée renvoie un code d'erreur métier (409), jamais une erreur interne ;
- chaque liste d'objets sort uniquement les enregistrements que les droits de la personne rendent visibles, avec les champs masqués retirés ;
- un écran de liste, de fiche et de formulaire par objet, avec les composants du projet ; tous les textes passent par le catalogue français, chaque champ a une étiquette, les erreurs sont annoncées ; l'écran porte le marqueur `@model app_screen:<clé>`.
