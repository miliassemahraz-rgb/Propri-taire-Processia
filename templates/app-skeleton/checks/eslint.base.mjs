// Contrôle « lint » (spécification 3.2) : règles fixées par Processia, hors de portée de l'IA.
// L'empreinte du dossier `checks/` est vérifiée (voir checks/README.md).
import js from '@eslint/js';
import nextPlugin from '@next/eslint-plugin-next';
import prettier from 'eslint-config-prettier';
import i18next from 'eslint-plugin-i18next';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export function createConfig() {
  return tseslint.config(
    {
      name: 'checks/ignores',
      ignores: [
        '**/node_modules/**',
        '**/dist/**',
        '**/.next/**',
        '**/coverage/**',
        '**/playwright-report/**',
        '**/test-results/**',
        '**/next-env.d.ts',
      ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
      name: 'checks/base',
      languageOptions: { globals: { ...globals.node } },
      rules: {
        '@typescript-eslint/consistent-type-imports': [
          'error',
          { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
        ],
        '@typescript-eslint/no-unused-vars': [
          'error',
          { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
        ],
        '@typescript-eslint/no-explicit-any': 'error',
        '@typescript-eslint/ban-ts-comment': 'error',
        eqeqeq: ['error', 'always'],
        'no-console': ['error', { allow: ['warn', 'error', 'info'] }],
        // Le projet est autonome : aucune dépendance @processia/*.
        'no-restricted-imports': ['error', { patterns: ['@processia/*'] }],
      },
    },
    {
      // NestJS : l'injection s'appuie sur les types de constructeur, qui restent des imports de valeur.
      name: 'checks/nest',
      files: ['apps/api/**/*.ts'],
      rules: { '@typescript-eslint/consistent-type-imports': 'off' },
    },
    {
      name: 'checks/console-allowed',
      files: [
        '**/*.config.{js,mjs,cjs,ts}',
        'apps/api/src/main.ts',
        'apps/api/src/worker.ts',
        'apps/api/src/cli/**',
        'checks/**',
      ],
      rules: { 'no-console': 'off' },
    },
    {
      name: 'checks/react',
      files: ['apps/web/**/*.{ts,tsx}'],
      languageOptions: { globals: { ...globals.browser } },
      ...jsxA11y.flatConfigs.recommended,
    },
    {
      name: 'checks/next',
      files: ['apps/web/**/*.{ts,tsx}'],
      plugins: { '@next/next': nextPlugin },
      rules: {
        ...nextPlugin.configs.recommended.rules,
        ...nextPlugin.configs['core-web-vitals'].rules,
        '@next/next/no-html-link-for-pages': 'off',
      },
    },
    {
      // Aucun texte d'interface en dur : tout passe par `t()` (apps/web/src/i18n).
      name: 'checks/i18n',
      files: ['apps/web/**/*.{ts,tsx}'],
      ignores: ['**/*.test.{ts,tsx}', '**/*.config.{ts,mjs,js}'],
      ...i18next.configs['flat/recommended'],
      rules: {
        // Le texte brut entre balises n'est pas vu par i18next/no-literal-string (constaté avec
        // typescript-eslint) : un sélecteur dédié le refuse.
        'no-restricted-syntax': [
          'error',
          {
            selector: 'JSXText[value=/[A-Za-zÀ-ÿ]{2,}/]',
            message: 'Texte en dur interdit : passer par t() (apps/web/src/i18n).',
          },
        ],
        'i18next/no-literal-string': [
          'error',
          {
            mode: 'jsx-only',
            // Appels dont les arguments sont des identifiants techniques (droits, clés, chemins).
            callees: {
              exclude: ['t', 'can', 'tDynamic', 'replace', 'push', 'mark', 'api', 'useApiData'],
            },
            'jsx-attributes': {
              exclude: [
                'className',
                'id',
                'tone',
                'kind',
                'value',
                'role',
                'variant',
                'slot',
                'href',
                'name',
                'type',
                'autoComplete',
                'inputMode',
                'data-testid',
                'aria-current',
                'aria-live',
                'aria-hidden',
                'aria-controls',
                'aria-expanded',
                'aria-haspopup',
                'htmlFor',
                'rel',
                'target',
                'scope',
                'size',
                'dir',
                'lang',
                'accept',
                'method',
                'min',
                'max',
                'maxLength',
                'minLength',
                'pattern',
                'width',
                'height',
                'viewBox',
                'fill',
                'd',
                'xmlns',
                'src',
                'as',
              ],
            },
          },
        ],
      },
    },
    prettier,
  );
}
