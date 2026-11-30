# syntax=docker/dockerfile:1.7
#
# Image de construction du runner (WP-32, ADR 0042) : Node 22, pnpm, Chromium et polices pour
# Playwright et axe-core. Elle contient les OUTILS, jamais le code à exécuter : l'espace de travail
# arrive à l'exécution dans un volume `tmpfs`, le système de fichiers de l'image est en lecture
# seule et le conteneur tourne sans privilèges ni réseau sortant.
#
#   pnpm --filter @processia/runner image:build
#   # derrière un proxy d'entreprise : --build-context extra-ca=<dossier de certificats *.crt>
#
# Les versions sont fixées ici et dans `apps/runner/src/config.ts` (RUNNER_IMAGE).

ARG NODE_IMAGE=node:22-bookworm-slim
ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.65.1-noble

FROM scratch AS extra-ca

FROM ${NODE_IMAGE} AS node

FROM ${PLAYWRIGHT_IMAGE}
# Node 22 (celui du reste du projet) à la place de celui de l'image Playwright.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -sf ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack

COPY --from=extra-ca / /usr/local/share/extra-ca/
ARG PNPM_VERSION=10.28.0
# pnpm est préparé à la construction : à l'exécution, corepack n'a plus le droit d'aller sur le réseau.
RUN if [ -n "$(ls /usr/local/share/extra-ca/*.crt 2>/dev/null)" ]; then \
      cat /usr/local/share/extra-ca/*.crt > /tmp/extra-ca.pem; export NODE_EXTRA_CA_CERTS=/tmp/extra-ca.pem; \
    fi; \
    corepack enable \
 && COREPACK_HOME=/usr/local/share/corepack corepack prepare pnpm@${PNPM_VERSION} --activate \
 && chmod -R a+rX /usr/local/share/corepack \
 && rm -f /tmp/extra-ca.pem

# Utilisateur du bac à sable : identifiant numérique fixe, sans shell de connexion.
RUN groupadd --gid 10001 runner && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin runner

ENV COREPACK_HOME=/usr/local/share/corepack \
    COREPACK_ENABLE_NETWORK=0 \
    COREPACK_ENABLE_AUTO_PIN=0 \
    NODE_ENV=development \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    CI=true
LABEL processia.runner.image="build" processia.runner.pnpm="${PNPM_VERSION}"
USER 10001:10001
WORKDIR /workspace
CMD ["sleep", "infinity"]
