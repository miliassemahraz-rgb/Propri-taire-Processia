# Contrôles du squelette (spécification 3.2)

Ce dossier est **hors de portée de l'IA**. Son empreinte, avec celle des fichiers listés dans `CONTROL_FILES` (`fingerprint.mjs`), est enregistrée dans `MANIFEST.sha256`. Processia la recalcule avec **son propre code** sur le projet généré et la compare à celle du squelette d'origine (ADR 0041) : le script de ce dossier ne sert qu'au contrôle local.

| Contrôle (3.2)           | Fichier ou commande                                                  | Bloquant                             |
| ------------------------ | -------------------------------------------------------------------- | ------------------------------------ |
| Installation             | `check-allowlist.mjs` + `../allowlist/dependencies.json`             | oui                                  |
| Compilation et typage    | `tsconfig.base.json` (strict) ; `pnpm typecheck`                     | oui                                  |
| Lint, i18n, a11y JSX     | `eslint.base.mjs` ; `pnpm lint`                                      | oui                                  |
| Tests unitaires          | `vitest.base.ts` ; `pnpm test` (`pnpm test:int` avec les services)   | oui                                  |
| Scénarios, accessibilité | `playwright.base.ts`, `axe.ts` ; `pnpm e2e`                          | oui (`serious`, `critical`)          |
| Audit des dépendances    | `audit.mjs` (`pnpm audit`, gravité haute)                            | oui (code 2 si registre injoignable) |
| Recherche de secrets     | `scan-secrets.mjs`, `secret-patterns.json`                           | oui                                  |
| Analyse statique         | `eslint.security.mjs` (eslint-plugin-security, règles OWASP ciblées) | oui                                  |
| Conformité du modèle     | hors squelette (inventaire déterministe, WP-34)                      | oui                                  |

`controls.test.ts` vérifie que chaque contrôle détecte un défaut injecté (texte en dur, `eval`, secret, dépendance hors liste, configuration modifiée). Il tourne avec `pnpm test`.

Les scripts `.mjs` acceptent `--root <dossier>` pour contrôler un autre projet. `fingerprint.mjs --print|--write|--verify`. Après une modification **voulue** de ce dossier (par Processia), relancer `node checks/fingerprint.mjs --write` et commiter `MANIFEST.sha256`.
