// Contrôle « analyse statique » (spécification 3.2, règles orientées OWASP) : eslint-plugin-security
// et interdictions ciblées. Gravité haute = erreur ; le contrôle échoue au premier constat.
import security from 'eslint-plugin-security';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/*.test.ts', '**/*.test.tsx'],
  },
  {
    // Les directives de désactivation des autres contrôles ne concernent pas celui-ci.
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    files: ['**/*.{ts,tsx,mjs,js}'],
    languageOptions: { parser: tseslint.parser },
    ...security.configs.recommended,
    rules: {
      ...security.configs.recommended.rules,
      // Trop de faux positifs sur `objet[clé]` typé ; l'injection d'objets est couverte par zod
      // (toute entrée est validée par un schéma) et par la relecture IA séparée.
      'security/detect-object-injection': 'off',
      // A03 Injection : exécution dynamique de code.
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-script-url': 'error',
      // A03 XSS : pas de HTML brut injecté dans React.
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: 'dangerouslySetInnerHTML est interdit (XSS).',
        },
        {
          selector: "MemberExpression[property.name='innerHTML']",
          message: 'innerHTML est interdit (XSS).',
        },
        {
          selector: "CallExpression[callee.property.name='$queryRawUnsafe']",
          message: 'Requête SQL non paramétrée interdite.',
        },
      ],
      // A02 Défaillances cryptographiques : algorithmes faibles et hasard non cryptographique.
      'no-restricted-properties': [
        'error',
        {
          object: 'Math',
          property: 'random',
          message: 'Math.random n’est pas cryptographique : utiliser node:crypto.',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'child_process', message: 'Pas de processus enfant dans l’application.' },
            { name: 'node:child_process', message: 'Pas de processus enfant dans l’application.' },
            { name: 'vm', message: 'Pas d’exécution dynamique de code.' },
            { name: 'node:vm', message: 'Pas d’exécution dynamique de code.' },
          ],
        },
      ],
    },
  },
);
