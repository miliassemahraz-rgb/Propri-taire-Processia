Rôles et droits du modèle (`app_role`, `app_permission`) :

- un seul tableau des droits (rôle, objet, actions, portée, restrictions de champ, délégations) ; chaque ligne est précédée de `// @model app_permission:<code en minuscules>` (`PRM-08` devient `prm_08`) ; les actions des routes en sont déduites, jamais écrites une seconde fois ;
- portée `all` : tous les enregistrements ; `assigned` : ceux qui sont affectés à la personne ; `owned` : les siens (client externe) ; le contrôle se fait côté serveur, dans la requête, pas à l'écran ;
- une restriction `hidden` retire le champ des réponses (liste, fiche, export) ; `readonly` refuse sa modification (403, code `FIELD_READONLY`) ; plusieurs droits d'une même personne se cumulent, la restriction la plus stricte l'emporte ; citer chaque champ restreint entre guillemets dans le fichier du droit ;
- une délégation est limitée par le droit du délégant : rôle destinataire, actions, durée maximale et approbation si le modèle l'exige ; elle ne lève jamais une restriction de champ ; elle est datée, révocable et tracée au journal ; citer chaque rôle destinataire entre guillemets ;
- un rôle du modèle sans équivalent technique est ajouté au projet par migration ; l'administrateur du modèle est le rôle `admin`.
