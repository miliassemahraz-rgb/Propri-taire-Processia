Notifications du modèle (`app_notification`) :

- un registre unique des notifications : événement (transition, rappel, escalade), destinataires (rôle ou champ de l'enregistrement), canaux, modèle de message ; chaque entrée est précédée de `@model app_notification:<clé>` ;
- le service d'événements est appelé par le moteur après la transition et par le worker pour les échéances ; il ne contient aucun texte métier de l'interface ;
- le canal `in_app` crée une notification pour chaque personne du rôle visé qui peut voir l'enregistrement ; le canal `email` passe par la file des courriels existante ; un destinataire externe est un champ de l'enregistrement ;
- les modèles de message n'emploient que des champs simples de l'enregistrement (jamais de contenu de document) ; un message sans variable résolue n'est pas envoyé.
