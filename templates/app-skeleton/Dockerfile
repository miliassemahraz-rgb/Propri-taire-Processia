# syntax=docker/dockerfile:1.7
#
# Images de l'application : un Dockerfile, trois cibles.
#
#   api     API HTTP NestJS (port 53001) ; applique les migrations au démarrage
#   worker  tâches de fond : courriels (avec reprise), conservation (sonde sur 53002)
#   web     interface Next.js, serveur autonome (port 53000)
#
#   docker build --target api -t app-api .
#   docker build --target web --build-arg API_URL=http://api:53001 -t app-web .
#
# L'étape `build` installe (lockfile figé), compile, puis extrait les seules dépendances de
# production de l'API ; les cibles tournent sans privilèges (utilisateur `node`).
ARG NODE_IMAGE=node:22-bookworm-slim

# Dossier de certificats facultatif (vide par défaut ; remplacé par --build-context extra-ca=...)
# pour un proxy d'entreprise : les `*.crt` sont alors installés pour Node pendant la construction.
FROM scratch AS extra-ca

FROM ${NODE_IMAGE} AS base
COPY --from=extra-ca / /usr/local/share/extra-ca/
RUN corepack enable
WORKDIR /workspace

FROM base AS build
# `API_URL` est figée dans les réécritures de Next.js à la construction (nom du service compose).
ARG API_URL=http://api:53001
ENV API_URL=${API_URL} \
    NEXT_OUTPUT=standalone \
    NEXT_TELEMETRY_DISABLED=1 \
    CI=true
COPY . .
RUN --mount=type=cache,id=app-pnpm,target=/root/.local/share/pnpm/store \
    if [ -n "$(ls /usr/local/share/extra-ca/*.crt 2>/dev/null)" ]; then \
      cat /usr/local/share/extra-ca/*.crt > /tmp/extra-ca.pem; export NODE_EXTRA_CA_CERTS=/tmp/extra-ca.pem; \
    fi; \
    pnpm install --frozen-lockfile \
 && pnpm --filter @app/api build \
 && pnpm --filter @app/web build \
 && pnpm --filter @app/api deploy --legacy --prod /out/api

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app

FROM runtime AS api
COPY --from=build --chown=node:node /out/api ./
USER node
EXPOSE 53001
CMD ["node", "dist/main.js"]

FROM runtime AS worker
COPY --from=build --chown=node:node /out/api ./
USER node
EXPOSE 53002
CMD ["node", "dist/worker.js"]

FROM runtime AS web
ENV PORT=53000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /workspace/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /workspace/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node:node /workspace/apps/web/public ./apps/web/public
USER node
EXPOSE 53000
CMD ["node", "apps/web/server.js"]
