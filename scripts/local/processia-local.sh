#!/usr/bin/env bash
# Lanceur local de Processia (Linux ou WSL 2 sous Windows), pour un essai sur un poste.
# Usage : processia-local.sh [start|stop|status]
#   start  (défaut) prépare puis démarre la plateforme ; Ctrl+C l'arrête.
#   stop   arrête les services Docker (postgres, minio, mailpit) ; les données sont gardées.
#   status affiche l'état des services.
# Rien n'est envoyé ailleurs que vers GitHub, npm et Docker Hub. La clé de l'IA se saisit dans
# l'application (Administration, Fournisseur IA), jamais dans ce script ni dans .env.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STATE="$ROOT/.processia-local"
LOGS="$STATE/logs"
ACTION="${1:-start}"
WEB_URL="http://localhost:3000"
# GitHub Codespaces : la plateforme est jointe par les adresses HTTPS que transfère GitHub.
CODESPACE=0
if [ "${CODESPACES:-}" = "true" ] && [ -n "${CODESPACE_NAME:-}" ]; then
  CODESPACE=1
  FWD="${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
  url_of() { printf 'https://%s-%s.%s' "$CODESPACE_NAME" "$1" "$FWD"; }
  WEB_URL="$(url_of 3000)"
fi

say() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m%s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mErreur : %s\033[0m\n' "$*" >&2; exit 1; }

cd "$ROOT"

need_docker() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && return 0
  die "Docker n'est pas joignable. Sous Windows : démarrer Docker Desktop, puis Settings > Resources > WSL integration, activer la distribution Ubuntu, et relancer."
}

if [ "$ACTION" = "stop" ]; then
  need_docker
  say "Arrêt des services Docker (les données sont conservées)"
  docker compose stop
  exit 0
fi
if [ "$ACTION" = "status" ]; then
  need_docker
  docker compose ps
  exit 0
fi
[ "$ACTION" = "start" ] || die "action inconnue : $ACTION (start, stop ou status)"

mkdir -p "$LOGS"

# --- 1. Outils système -------------------------------------------------------
missing=()
for c in git curl openssl xmllint; do command -v "$c" >/dev/null 2>&1 || missing+=("$c"); done
if [ ${#missing[@]} -gt 0 ]; then
  if command -v apt-get >/dev/null 2>&1; then
    say "Installation des outils manquants (${missing[*]}) : le mot de passe Ubuntu peut être demandé"
    sudo apt-get update -qq
    sudo apt-get install -y -qq git curl openssl libxml2-utils fonts-liberation
  else
    die "outils manquants : ${missing[*]}. Les installer puis relancer."
  fi
fi
need_docker

# --- 2. Node 22 et pnpm -------------------------------------------------------
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=12)?0:1)'
}
if ! node_ok; then
  export NVM_DIR="$HOME/.nvm"
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    say "Installation de nvm (gestionnaire de versions de Node) dans $NVM_DIR"
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | PROFILE=/dev/null bash
  fi
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh"
  say "Installation de Node 22"
  nvm install 22 >/dev/null
  nvm use 22 >/dev/null
  node_ok || die "Node 22.12 ou plus récent est exigé."
fi
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
command -v pnpm >/dev/null 2>&1 || corepack enable >/dev/null 2>&1 || corepack enable --install-directory "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"

# --- 3. Code à jour et dépendances -------------------------------------------
if [ -d .git ] && git diff --quiet && git diff --cached --quiet; then
  say "Mise à jour du code (git pull)"
  git pull -q --ff-only || warn "Mise à jour impossible : la version déjà présente est utilisée."
fi
say "Installation des dépendances (pnpm install)"
pnpm install --frozen-lockfile --reporter=silent

# --- 4. Configuration locale (.env) ------------------------------------------
if [ ! -f .env ]; then
  say "Création de .env avec des secrets aléatoires propres à ce poste"
  cp .env.example .env
  for k in SESSION_SECRET COLLAB_JWT_SECRET MASTER_KEY; do
    v="$(openssl rand -hex 24)"
    sed -i "s|^$k=.*|$k=$v|" .env
  done
  printf '\nAPP_DOCS_CAPTURES_DIR=%s\n' "$STATE/captures" >> .env
  chmod 600 .env
  warn "Garder ce fichier .env : MASTER_KEY chiffre la clé de l'IA enregistrée dans l'application."
fi
mkdir -p "$STATE/captures"
set_env() { # clé, valeur : remplace ou ajoute la ligne dans .env
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else printf '%s=%s\n' "$1" "$2" >> .env; fi
}
if [ "$CODESPACE" = 1 ]; then
  set_env WEB_ORIGIN "$WEB_URL"
  set_env COLLAB_PUBLIC_URL "wss://$(url_of 3002 | sed 's|^https://||')"
  set_env S3_PUBLIC_ENDPOINT "$(url_of 9000)"
fi

# --- 5. Services, base, build -------------------------------------------------
say "Démarrage des services Docker (postgres, minio, mailpit)"
docker compose up -d --wait
say "Migrations de la base"
pnpm db:migrate >"$LOGS/migrate.log" 2>&1 || { tail -20 "$LOGS/migrate.log"; die "migrations en échec (journal : $LOGS/migrate.log)"; }
if [ ! -f "$STATE/seeded" ]; then
  say "Données de démonstration (comptes de développement)"
  pnpm db:seed >"$LOGS/seed.log" 2>&1 || { tail -20 "$LOGS/seed.log"; die "seed en échec"; }
  touch "$STATE/seeded"
fi
if [ "$CODESPACE" = 1 ] && [ ! -f "$STATE/comptes.txt" ]; then
  say "Mots de passe propres à cette instance (l'adresse est joignable depuis Internet)"
  ( set -a; . ./.env; set +a; umask 077; node scripts/local/instance-passwords.mjs > "$STATE/comptes.txt.tmp" ) \
    || die "remplacement des mots de passe en échec"
  mv "$STATE/comptes.txt.tmp" "$STATE/comptes.txt"
fi
say "Construction de la plateforme (plusieurs minutes la première fois)"
pnpm build >"$LOGS/build.log" 2>&1 || { tail -30 "$LOGS/build.log"; die "build en échec (journal : $LOGS/build.log)"; }
# Variables de .env chargées après le build : NODE_ENV=development casse `next build`.
set -a
# shellcheck disable=SC1091
. ./.env
set +a
if [ ! -f "$STATE/chromium" ]; then
  say "Chromium pour les exports PDF (le mot de passe Ubuntu peut être demandé)"
  if pnpm --filter @processia/api exec playwright install --with-deps chromium >"$LOGS/chromium.log" 2>&1; then
    touch "$STATE/chromium"
  else
    warn "Chromium non installé (journal : $LOGS/chromium.log) : les exports PDF échoueront."
  fi
fi
if ! docker image inspect processia-runner-build:1 >/dev/null 2>&1; then
  say "Image du bac à sable de génération (une fois, environ 5 à 10 minutes)"
  pnpm --filter @processia/runner image:build >"$LOGS/runner-image.log" 2>&1 \
    || { tail -30 "$LOGS/runner-image.log"; die "image du runner en échec"; }
fi

# --- 6. Démarrage --------------------------------------------------------------
PIDS=()
stop_all() {
  trap - INT TERM HUP EXIT
  say "Arrêt de la plateforme"
  for p in "${PIDS[@]}"; do kill -- "-$p" 2>/dev/null || kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  echo "Plateforme arrêtée. Les services Docker restent démarrés (action « stop » du lanceur pour les arrêter)."
  exit 0
}
trap stop_all INT TERM HUP EXIT

launch() { # nom, dossier, commande...
  local name="$1" dir="$2"; shift 2
  (cd "$ROOT/$dir" && exec setsid "$@") >"$LOGS/$name.log" 2>&1 &
  PIDS+=("$!")
}
say "Démarrage : API, worker, coédition, web, bac à sable"
launch api apps/api node dist/main.js
launch worker apps/api node dist/worker.js
launch collab apps/collab node dist/main.js
launch runner apps/runner node dist/main.js
launch web apps/web env NODE_ENV=production pnpm exec next start --port 3000

wait_url() { # url, nom, secondes
  local i
  for ((i = 0; i < $3; i++)); do
    curl -fsS -o /dev/null "$1" 2>/dev/null && return 0
    sleep 1
  done
  tail -30 "$LOGS/$2.log"
  die "$2 ne répond pas (journal : $LOGS/$2.log)"
}
wait_url http://localhost:3001/health api 120
wait_url http://localhost:3000 web 120
sleep 3
for n in worker collab runner; do
  i=0
  case $n in worker) i=1 ;; collab) i=2 ;; runner) i=3 ;; esac
  kill -0 "${PIDS[$i]}" 2>/dev/null || { tail -30 "$LOGS/$n.log"; die "$n s'est arrêté (journal : $LOGS/$n.log)"; }
done

if [ "$CODESPACE" = 1 ]; then
  # Le web reste privé (connexion GitHub exigée) ; la coédition et les téléchargements sont appelés
  # par le navigateur depuis la page : ils doivent être publics (jeton et URL signée les protègent).
  gh codespace ports visibility 3002:public 9000:public -c "$CODESPACE_NAME" >/dev/null 2>&1 \
    || warn "Rendre publics les ports 3002 et 9000 : onglet Ports, clic droit, Port Visibility, Public."
  cat <<MSG

$(printf '\033[1;32m')Processia est prêt : $WEB_URL$(printf '\033[0m')
  (onglet Ports, ligne « Processia », icône du globe ; adresse réservée à ton compte GitHub)

  Comptes     mots de passe propres à cette instance, dans $STATE/comptes.txt :
$(sed 's/^/              /' "$STATE/comptes.txt")
              double authentification à la première connexion
  IA réelle   Administration > Fournisseur IA : saisir la clé Anthropic et les modèles, accepter la politique de données
  Courriels   onglet Ports, ligne « Courriels (Mailpit) »
  Journaux    $LOGS

  Ctrl+C arrête la plateforme. Le Codespace se met en veille après une période d'inactivité :
  relancer alors cette commande. Données fictives uniquement.
MSG
else
cat <<MSG

$(printf '\033[1;32m')Processia est prêt : $WEB_URL$(printf '\033[0m')

  Connexion   admin@processia.local / Processia-dev-2026!  (double authentification à la première connexion)
              autres comptes : responsable@, consultante1@, consultant2@, validateur@processia.local
  IA réelle   Administration > Fournisseur IA : saisir la clé Anthropic et les modèles, accepter la politique de données
  Courriels   http://localhost:8025 (Mailpit)
  Journaux    $LOGS

  Ctrl+C ou fermer cette fenêtre arrête la plateforme.
  Mot de passe public : ne jamais exposer cette installation sur un réseau.
MSG
fi

if [ "$CODESPACE" = 1 ]; then
  : # GitHub ouvre l'adresse du port 3000 (devcontainer.json)
elif command -v cmd.exe >/dev/null 2>&1; then
  cmd.exe /c start "" "$WEB_URL" >/dev/null 2>&1 || true
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$WEB_URL" >/dev/null 2>&1 || true
fi

# Reste au premier plan ; s'arrête si un processus tombe.
while true; do
  for idx in "${!PIDS[@]}"; do
    if ! kill -0 "${PIDS[$idx]}" 2>/dev/null; then
      names=(api worker collab runner web)
      warn "Le processus ${names[$idx]} s'est arrêté : voir $LOGS/${names[$idx]}.log"
      exit 1
    fi
  done
  sleep 5
done
