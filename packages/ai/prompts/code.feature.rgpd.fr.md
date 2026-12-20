Conservation et droits des personnes (`app_retention`) :

- un registre des durées de conservation, marqué `@model app_retention:<code en minuscules>` (par exemple `ret_01`), qui cite entre guillemets l'action à l'échéance (`anonymise`, `archive`, `delete`), avec la durée en mois et la base légale ;
- une tâche de conservation rejouable, sans effet de bord en double : elle applique l'action du modèle aux objets dont la durée est échue à la date de référence (`asOf`, refusée en production), l'inscrit dans la trace des demandes et la déclenche depuis le worker ; la suppression d'un objet supprime aussi ses documents du stockage ;
- l'export et l'effacement des données d'une personne se font par son courriel ; l'effacement anonymise (contact du client, compte du portail, destinataires des relances, notifications, courriels en attente) et conserve les pièces comptables et le journal d'audit, qui ne portent pas le courriel ; une confirmation répète le courriel ;
- la trace des demandes ne garde qu'une empreinte du courriel, jamais le courriel ni le contenu exporté ; aucune donnée personnelle dans les journaux ;
- la fiche de registre des traitements (finalité, catégories de données, personnes, destinataires, durée) se sert depuis le serveur ; export, effacement et registre sont sous des actions distinctes de la matrice des droits (`gdpr.export`, `gdpr.erase`, `gdpr.registry`).
