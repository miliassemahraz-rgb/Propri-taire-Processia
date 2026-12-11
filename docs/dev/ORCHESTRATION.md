# Orchestration des lots (WP)

Ce document décrit comment l'orchestrateur conduit un lot, du lancement à la poussée. Il complète le protocole de `CLAUDE.md` (que suivent les agents de développement).

## Modèles

- **Planification, relectures, fusions** : l'orchestrateur, Opus 5.5, effort moyen.
- **Développement** : agents Sonnet 5.5, effort moyen, chacun dans son propre worktree, avec une plage PO, une plage ADR et une base `processia_wpNN` dédiées.

## Étapes d'un lot

Chaque étape s'appuie sur une compétence Claude Code. Une étape n'est franchie que sur preuve (sortie de commande), jamais sur déclaration.

| #   | Étape                         | Compétence                                                              | Quand                                                        | Sortie attendue                                                                         |
| --- | ----------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| 1   | Développement piloté          | `superpowers:subagent-driven-development`                               | Lancement du lot                                             | L'agent reçoit la fiche du WP, ses plages et ses consignes ; il commite dans sa branche |
| 2   | Vérification avant clôture    | `superpowers:verification-before-completion`                            | Avant d'accepter le rapport de l'agent, puis après la fusion | `pnpm lint`, `typecheck`, `test`, `build`, `test:int` verts, lus dans la sortie         |
| 3   | Relecture du code             | `code-review` (niveau `medium`) et `superpowers:requesting-code-review` | Après la fusion locale, avant la poussée                     | Défauts confirmés corrigés ou notés dans le rapport du WP (« Suite »)                   |
| 4   | Revue et polissage des écrans | `ui-design-review:review`, puis `ui-design-review:polish`               | Lot qui ajoute ou modifie une page                           | Défauts classés par importance ; corrections dans le style de Processia (i18n, jetons)  |
| 5   | Revue d'accessibilité         | `design:accessibility-review`                                           | Lot qui ajoute ou modifie une page                           | Écarts RGAA/WCAG AA relevés en plus d'axe-core ; ne remplace pas l'audit manuel du PO   |

Ensuite seulement : poussée sur `main`, puis suivi de la CI GitHub (`gh run watch`).

## Règles

- Deux E2E ne tournent jamais en même temps : ils partagent `processia_test`, et `vitest.int.config.ts` charge `.env`, qui impose cette base.
- Les corrections issues des étapes 3 à 5 restent dans le périmètre du lot ; une découverte qui le dépasse va dans « Suite » du rapport, ou devient une question PO.
- Une modification d'un contrôle de sécurité (liste blanche du runner, `checks/`, politiques des routes) exige l'accord explicite du PO.
