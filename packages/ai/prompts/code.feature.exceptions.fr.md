Exceptions du modèle (`app_exception`) :

- un registre des circuits d'exception (déclencheur, étapes par rôle et action, état de reprise), marqué `@model app_exception:<clé>`, qui cite entre guillemets le rôle de chaque étape ;
- une exception s'ouvre quand son déclencheur se produit (délai dépassé détecté par le worker, ou signalement manuel) ; l'ouverture est idempotente pour une même entrée dans l'état ; elle notifie les rôles des étapes ;
- elle se lève par le rôle de la dernière étape (ou l'administrateur) ; la levée rend l'enregistrement à l'état de reprise du modèle et remet l'horloge de l'état à zéro ; tout est tracé au journal d'audit.
