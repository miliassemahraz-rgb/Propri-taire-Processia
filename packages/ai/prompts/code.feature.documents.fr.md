Types de documents du modèle (`app_document_type`) et GED :

- un registre des types de documents, marqué `@model app_document_type:<clé>`, qui cite entre guillemets chaque format accepté (type MIME), la taille maximale, le classement, les rôles qui déposent, le caractère versionné et la reconnaissance du texte ;
- un document par version, rattaché à un enregistrement parent (pièce, relance, contrôle) : seul l'accès au parent ouvre l'accès au document ; le dépôt vérifie le rôle, le format, la taille et le nom du fichier (assaini) avant d'écrire dans le stockage objet ;
- une nouvelle version ne remplace jamais la précédente ; un type non versionné refuse un second dépôt (409) ;
- la reconnaissance du texte (OCR) passe par le fournisseur d'IA configuré du client, derrière un port : fournisseur factice par défaut, adaptateur HTTP dont l'adresse, la clé et le modèle viennent de la configuration, jamais du code. Un échec ne bloque pas le dépôt : le document passe en `failed` et la reconnaissance se relance ;
- le texte reconnu, le nom et le contenu des documents n'apparaissent jamais dans les journaux ; seuls le fournisseur, un code et un compte de caractères y figurent ;
- la recherche plein texte porte sur le nom et le texte reconnu, restreinte aux enregistrements parents visibles de la personne ;
- les documents générés (lettre, compte rendu) sont produits côté serveur depuis les valeurs de l'enregistrement visible, sans nouvelle dépendance, puis déposés dans la GED ;
- le décompte des pièces manquantes d'un dossier se calcule depuis la GED, jamais depuis une saisie de l'utilisateur.
