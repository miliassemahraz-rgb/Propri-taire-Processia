# 0041. Contrôles du squelette : dossier `checks/`, empreinte, liste blanche

- Statut : acceptée
- Date : 2026-11-30
- Références : `docs/specs/increment-2.md` sections 3.2, 3.4, 7 (WP-31, WP-34) ; ADR 0040

## Contexte

La spécification 3.2 impose des contrôles automatiques dont « les fichiers de configuration sont hors de portée de l'IA : elle ne peut ni les modifier ni désactiver un test pour passer un contrôle (vérification par empreinte) » ; 3.4 impose une liste blanche de dépendances.

## Décision

1. **Un dossier `checks/`** regroupe toute la configuration et les scripts des contrôles : `eslint.base.mjs` (lint, textes en dur, accessibilité JSX, `@processia/*` interdit), `eslint.security.mjs` (analyse statique : eslint-plugin-security et interdictions OWASP ciblées), `tsconfig.base.json` (strict), `vitest.base.ts`, `playwright.base.ts`, `axe.ts` (échec sur `serious` et `critical`), `check-allowlist.mjs`, `scan-secrets.mjs` + `secret-patterns.json`, `audit.mjs`, `fingerprint.mjs`, `controls.test.ts` (chaque contrôle détecte un défaut injecté).
2. **Empreinte** : `fingerprint.mjs` calcule le SHA-256 de chaque fichier de `checks/` et de `CONTROL_FILES` (racine : `package.json`, `pnpm-workspace.yaml`, configs ESLint, Prettier, Vitest, Playwright, `tsconfig` des applications, liste blanche) ; `MANIFEST.sha256` en garde le détail et un total. Le total d'origine fait foi **côté Processia** : le WP-34 recalcule l'empreinte du projet généré avec **son propre code** (`computeEntries` du squelette de référence, pas le script copié dans le projet, que l'IA pourrait modifier) et la compare à celle du squelette de la version de Processia utilisée. Toute différence, y compris un fichier supprimé, refuse la génération. Le script local (`pnpm check:fingerprint`) ne protège que contre l'erreur.
3. **Liste blanche** : `allowlist/dependencies.json` (nom → version exacte) couvre toutes les dépendances directes de tous les `package.json`. Sont refusés : un paquet hors liste, une version non exacte ou différente, `@processia/*`, `overrides` et `resolutions`. Les dépendances transitives viennent du lockfile figé ; elles sont couvertes par l'audit. Étendre la liste est une décision tracée de Processia (jamais de l'IA) : nouveau commit du squelette, nouvelle empreinte.
4. **Audit** : `pnpm audit` (gravité haute ou critique bloquante). Registre injoignable : code 2 (échec), `--allow-unavailable` réservé au poste hors ligne. Le runner (WP-32) devra donner accès au service d'audit du miroir, ou exécuter ce contrôle hors du bac à sable réseau-fermé.
5. **Secrets** : balayage de l'arbre (motifs de `secret-patterns.json`, fichiers `.env`, clés privées) ; la sortie ne cite jamais la valeur. Le motif générique « secret affecté » ne s'applique pas aux fichiers de test (identifiants factices) ; les motifs de format (clés AWS, JWT, clés privées…) s'y appliquent.
6. **Textes en dur** : `i18next/no-literal-string` (mode `jsx-only`) ne voit pas le texte brut entre balises avec typescript-eslint : un sélecteur `JSXText` dans `no-restricted-syntax` le refuse (même lacune probable dans Processia, voir WP-31, Suite).
7. Les scripts acceptent `--root <dossier>` pour contrôler un autre projet.

## Alternatives écartées

- Gitleaks, Semgrep, Trivy : plus complets, mais binaires ou Python externes, absents du bac à sable et des images ; remplaçables plus tard derrière les mêmes commandes `check:*`.
- Verrouiller par droits de fichier : le runner n'est pas la seule surface (espace de travail Git, dialogues) ; l'empreinte vérifie le résultat quel que soit le chemin.

## Conséquences

- Toute modification de `checks/` exige de relancer `node checks/fingerprint.mjs --write` et de commiter le manifeste ; `controls.test.ts` échoue sinon.
- WP-34 branche l'empreinte de référence, refuse toute modification des fichiers de contrôle et ajoute le contrôle de conformité au modèle (inventaire déterministe), absent du squelette.
