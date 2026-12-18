Scénarios de bout en bout du TO-BE :

- un test Playwright par chemin d'un circuit et par circuit d'exception du périmètre, dans `e2e/tests/*.spec.ts`, précédé du commentaire `// @scenario <identifiant>` ; l'identifiant d'un chemin est `<circuit>:<transition>><transition>…`, celui d'une exception `exception:<clé>` (les identifiants attendus sont donnés dans la tâche) ;
- le test rejoue le chemin avec les rôles du modèle (un compte par rôle, créés par l'administrateur), vérifie l'état final, l'historique et, au moins une fois par règle, le refus de la règle ; les délais se rejouent avec `asOf`, jamais avec une pause ;
- chaque écran nouveau est visité avec le contrôle d'accessibilité du projet, sans violation grave ;
- les fichiers de `e2e/` ne portent aucun marqueur `@model` et ne modifient pas la configuration Playwright.
