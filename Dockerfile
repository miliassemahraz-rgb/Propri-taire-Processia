# syntax=docker/dockerfile:1.7
#
# Images de production de Processia (WP-25, ADR 0034). Un seul Dockerfile, plusieurs cibles :
#
#   api     API HTTP NestJS (port 3001) ; sert aussi de cible de migration (`migrate`, `seed`)
#   worker  tâches pg-boss : extraction, pipelines IA, exports (Chromium et police Liberation Sans)
#   collab  serveur de coédition Hocuspocus (port 3002)
#   web     interface Next.js, serveur autonome (port 3000)
#
#   docker build --target api -t processia-api .
#   docker build --target web --build-arg API_URL=http://api:3001 -t processia-web .
#
# Étapes : `build` installe, compile et extrait pour chaque service ses seules dépendances de
# production (`pnpm deploy`) ; les cibles ne contiennent ni sources de test, ni outils de
# développement, et tournent sans privilèges (utilisateur non root).
#
# Proxy d'entreprise : placer le certificat racine (`*.crt`) dans un dossier et le fournir par
# `--build-context extra-ca=<dossier>` ; il est alors installé pour Node pendant la construction.

ARG NODE_IMAGE=node:22-bookworm-slim
ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.65.1-noble

# Dossier de certificats facultatif (vide par défaut ; remplacé par --build-context extra-ca=...).
FROM scratch AS extra-ca

FROM ${NODE_IMAGE} AS base
COPY --from=extra-ca / /usr/local/share/extra-ca/
RUN corepack enable
WORKDIR /workspace

# ---------------------------------------------------------------------------------------------
# Construction : installation complète, compilation, puis extraction des dépendances de production.
FROM base AS build
# `API_URL` est figée dans les réécritures de Next.js à la construction : adresse de l'API vue du
# conteneur web (nom du service dans docker compose).
ARG API_URL=http://api:3001
ENV API_URL=${API_URL} \
    NEXT_OUTPUT=standalone \
    NEXT_TELEMETRY_DISABLED=1 \
    CI=true
COPY . .
RUN --mount=type=cache,id=processia-pnpm,target=/root/.local/share/pnpm/store \
    if [ -n "$(ls /usr/local/share/extra-ca/*.crt 2>/dev/null)" ]; then \
      cat /usr/local/share/extra-ca/*.crt > /tmp/extra-ca.pem; export NODE_EXTRA_CA_CERTS=/tmp/extra-ca.pem; \
    fi; \
    pnpm install --frozen-lockfile \
 && pnpm turbo run build --filter=@processia/api --filter=@processia/collab --filter=@processia/web \
 && pnpm --filter @processia/api deploy --legacy --prod /out/api \
 && pnpm --filter @processia/collab deploy --legacy --prod /out/collab

# ---------------------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app

FROM runtime AS api
COPY --from=build --chown=node:node /out/api ./
USER node
EXPOSE 3001
CMD ["node", "dist/main.js"]

FROM runtime AS collab
COPY --from=build --chown=node:node /out/collab ./
USER node
EXPOSE 3002
CMD ["node", "dist/main.js"]

FROM runtime AS web
ENV PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /workspace/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /workspace/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

# Le worker part de l'image Playwright : Chromium (rendu PDF et images des diagrammes) et la police
# sans empattement Liberation Sans y sont déjà installés. Node est remplacé par celui de la
# cible `runtime`, pour que l'API et le worker exécutent la même version.
FROM ${PLAYWRIGHT_IMAGE} AS worker
ENV NODE_ENV=production
WORKDIR /app
COPY --from=runtime /usr/local/bin/node /usr/local/bin/node
# `sans-serif` doit désigner Liberation Sans (l'image y met sinon une police CJK) : même rendu des
# PDF et des images de diagrammes que sur le poste de développement.
RUN printf '%s\n' '<?xml version="1.0"?>' \
      '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">' \
      '<fontconfig><alias binding="same"><family>sans-serif</family>' \
      '<prefer><family>Liberation Sans</family></prefer></alias></fontconfig>' \
      > /etc/fonts/local.conf \
 && fc-cache -f \
 && fc-match sans-serif | grep -q Liberation
# L'agent de génération (WP-33) écrit les projets avec le CLI `git` et copie le squelette de
# l'application : les deux doivent être dans l'image (le worker échoue au démarrage sinon).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/* \
 && git --version
COPY --from=build --chown=pwuser:pwuser /workspace/templates/app-skeleton /app/templates/app-skeleton
ENV APPGEN_SKELETON_DIR=/app/templates/app-skeleton
COPY --from=build --chown=pwuser:pwuser /out/api ./
USER pwuser
CMD ["node", "dist/worker.js"]
