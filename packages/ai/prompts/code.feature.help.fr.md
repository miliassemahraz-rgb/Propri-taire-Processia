Aide contextuelle et assistant :

- des sujets d'aide servis par l'API, un par écran, repliés dans un panneau de la page (accessible au clavier) ; les titres passent par les messages de l'interface ;
- un assistant qui interroge le fournisseur d'IA configuré du client derrière le même port que la reconnaissance du texte : fournisseur factice par défaut, aucun appel réel sans clé, aucun identifiant de modèle dans le code ;
- l'assistant reçoit les sujets d'aide et la question, jamais de donnée de dossier ni de droit ; la question n'est pas écrite dans les journaux (seuls le sujet et le fournisseur le sont) ;
- les routes sont sous des actions dédiées de la matrice (`help.read`, `assistant.ask`) ; l'assistant ne modifie aucune donnée.
