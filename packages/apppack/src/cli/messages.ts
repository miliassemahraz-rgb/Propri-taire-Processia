/**
 * Messages de `processia-app` (français). L'outil est livré seul chez le client : il n'utilise pas
 * le catalogue de Processia. Aucun message ne contient de secret, de mot de passe ni de contenu de
 * dossier.
 */
export const M = {
  usage: `Usage : processia-app <commande> [options]

Commandes :
  install <paquet.tar>   installe l'application (vérifie la signature, crée les secrets, démarre)
  update <paquet.tar>    met à jour (sauvegarde, démarre la nouvelle version, restaure en cas d'échec)
  rollback --yes         revient à la version précédente et restaure la sauvegarde qui la précède
  backup                 sauvegarde la base et les documents
  status [--json]        version installée, services, sauvegardes

Options communes :
  --dir <dossier>        dossier d'installation (défaut : $PROCESSIA_APP_DIR ou ~/processia-app)
  --public-key <fichier> clé publique de la plateforme (install ; défaut : platform.pub de l'outil)

Options d'install : --project <nom> --web-port <port> --web-bind <adresse> --admin-email <adresse>
  --url <adresse publique> --smtp-host <hôte> --smtp-port <port> --no-mailpit
Options de update : --allow-downgrade
`,
  stepPrereq: 'Vérification des prérequis (Docker, Compose)',
  stepVerify: 'Vérification de la signature et des empreintes (rien n’est extrait avant)',
  stepExtract: 'Extraction du paquet',
  stepSecrets: 'Création des secrets locaux (.env, lecture réservée à votre compte)',
  stepImages: 'Chargement des images',
  stepStart: 'Démarrage des conteneurs et migrations',
  stepHealth: 'Contrôle de santé',
  stepQuiesce: 'Arrêt de l’ancienne version (les données restent en place)',
  stepBackup: 'Sauvegarde de la base et des documents',
  stepRestore: 'Restauration de la sauvegarde',
  stepRestart: 'Redémarrage de l’ancienne version',
  stepSwitch: 'Bascule vers la nouvelle version',
} as const;

export const ERRORS: Record<string, string> = {
  DOCKER_MISSING: 'Docker est introuvable ou ne répond pas : démarrez Docker et réessayez.',
  COMPOSE_MISSING: 'Docker Compose v2 est requis (commande « docker compose »).',
  KEY_MISSING: 'Clé publique de la plateforme introuvable : fournissez --public-key <fichier>.',
  ALREADY_INSTALLED: 'Une application est déjà installée dans ce dossier : utilisez « update ».',
  NOT_INSTALLED: 'Aucune application installée dans ce dossier (option --dir).',
  LOCKED: 'Une autre opération est en cours dans ce dossier (fichier .processia/lock).',
  WRONG_APP: 'Ce paquet appartient à une autre application que celle installée.',
  NOT_NEWER:
    'La version du paquet n’est pas plus récente que la version installée (--allow-downgrade pour forcer).',
  NO_PREVIOUS: 'Aucune version précédente à restaurer.',
  CONFIRM_REQUIRED:
    'Le retour arrière restaure la sauvegarde précédente : les données saisies depuis seront perdues. Relancez avec --yes.',
  NO_BACKUP: 'Aucune sauvegarde disponible pour cette version.',
  BACKUP_CORRUPT: 'La sauvegarde est altérée (empreinte différente) : restauration refusée.',
  START_FAILED: 'Les conteneurs n’ont pas démarré correctement.',
  HEALTH_FAILED: 'L’application n’est pas en bonne santé après le démarrage.',
  IMAGES_FAILED: 'Le chargement des images a échoué.',
  BACKUP_DB_FAILED: 'La sauvegarde de la base a échoué.',
  BACKUP_FILES_FAILED: 'La sauvegarde des documents a échoué.',
  USAGE: 'Commande ou option inconnue.',
  RESTORE_FAILED:
    'La restauration automatique a échoué : la sauvegarde est conservée, voir ci-dessus.',
  SIGNATURE_INVALID:
    'Signature invalide : le paquet a été altéré ou n’a pas été signé par la plateforme. Rien n’a été extrait.',
  SIGNATURE_MISSING: 'Paquet non signé ou illisible : refusé, rien n’a été extrait.',
  KEY_MISMATCH: 'Le paquet annonce une autre clé de signature que celle de confiance : refusé.',
  HASH_MISMATCH: 'Une empreinte ne correspond pas au manifeste signé : paquet altéré, refusé.',
};
