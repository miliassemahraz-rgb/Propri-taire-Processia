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
  status [--json]        version installée, services, sauvegardes, dossiers par version
  retire <version> --yes retire l'ancienne version une fois tous ses dossiers clos (versions parallèles)

Options communes :
  --dir <dossier>        dossier d'installation (défaut : $PROCESSIA_APP_DIR ou ~/processia-app)
  --public-key <fichier> clé publique de la plateforme (install ; défaut : platform.pub de l'outil)

Options d'install : --project <nom> --web-port <port> --web-bind <adresse> --admin-email <adresse>
  --url <adresse publique> --smtp-host <hôte> --smtp-port <port> --no-mailpit
Options de update : --allow-downgrade --allow-model-jump (sans migration des dossiers en cours)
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
  stepSchema: 'Schéma de la nouvelle version',
  stepMigration: 'Migration des dossiers en cours (test sur une copie, puis application)',
  stepRetire: 'Retrait de l’ancienne version',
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
  PLAN_INVALID:
    'Le plan de migration du paquet est invalide : mise à jour refusée, rien n’a été arrêté.',
  PLAN_BASE_MISMATCH:
    'Ce paquet migre depuis une autre version que celle installée : installez d’abord les versions intermédiaires.',
  LEGACY_STILL_ACTIVE:
    'Une ancienne version termine encore ses dossiers : retirez-la (processia-app retire <version> --yes) avant une autre mise à jour.',
  MIGRATION_MISSING:
    'Ce paquet porte un modèle plus récent sans plan de migration : les dossiers en cours ne seraient pas migrés (--allow-model-jump pour forcer).',
  SCHEMA_FAILED: 'Les migrations du schéma de la nouvelle version ont échoué.',
  MIGRATION_COPY_FAILED: 'La copie de la base pour tester la migration a échoué.',
  MIGRATION_TEST_FAILED:
    'Le script de migration a échoué sur la copie de la base : rien n’a été appliqué.',
  MIGRATION_FAILED: 'Le script de migration a échoué : la transaction est annulée.',
  CONFIRM_REQUIRED_RETIRE:
    'Le retrait arrête l’ancienne version et sa sauvegarde est conservée. Relancez avec --yes.',
  NO_LEGACY:
    'Aucune ancienne version à retirer : l’application ne tourne pas en versions parallèles.',
  LEGACY_VERSION_MISMATCH: 'Cette version n’est pas l’ancienne version en cours de fin.',
  REGISTRY_UNREADABLE:
    'Le registre des dossiers n’a pas pu être lu : l’opération est refusée (aucun dossier n’est supposé absent).',
  LEGACY_STOP_FAILED:
    'Les services de l’ancienne version n’ont pas pu être arrêtés et supprimés : retrait annulé.',
  OPEN_CASES_REMAIN: 'Des dossiers sont encore ouverts sur l’ancienne version : retrait refusé.',
  HASH_MISMATCH: 'Une empreinte ne correspond pas au manifeste signé : paquet altéré, refusé.',
};
