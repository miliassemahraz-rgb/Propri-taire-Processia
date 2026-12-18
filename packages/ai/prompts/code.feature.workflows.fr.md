Circuits du modèle (`app_workflow`) :

- un moteur pur (états, transitions, rôles autorisés) séparé de l'accès aux données et testé seul ; un fichier par circuit, marqué `@model app_workflow:<clé>`, qui cite entre guillemets chaque clé d'état et de transition ;
- une transition s'exécute sous verrou de l'enregistrement (`SELECT … FOR UPDATE`) : elle contrôle le rôle, évalue la règle attachée, change l'état, date l'entrée dans l'état, écrit l'historique et le journal d'audit dans la même transaction ; un état final n'accepte plus de transition ;
- la tâche d'un état est affectée au rôle indiqué avec son délai ; la liste « Mes tâches » est calculée à partir de l'état et des droits, jamais stockée ;
- les rappels et escalades du délai d'une tâche sont déclenchés par le worker, une seule fois par entrée dans l'état (table d'alertes à clé unique) ;
- l'horloge est injectable (`asOf`) hors production seulement, pour que les tests de bout en bout rejouent les délais.
