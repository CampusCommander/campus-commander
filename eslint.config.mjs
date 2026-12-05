import nx from '@nx/eslint-plugin';

// Typed promise rules for the server projects. ESLint reads each `files`
// pattern relative to the config file that it loads. The worker and
// library configs therefore add this object with their own pattern.
export const serverPromiseRules = {
  languageOptions: {
    parserOptions: {
      projectService: true,
      tsconfigRootDir: import.meta.dirname,
    },
  },
  rules: {
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/no-misused-promises': 'error',
  },
};

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    ignores: ['**/dist', '**/out-tsc', '**/vitest.config.*.timestamp*'],
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        {
          enforceBuildableLibDependency: true,
          // The PostgreSQL integration harness imports the real API module to
          // exercise the users routes over HTTP against a disposable database.
          // The api project already imports the deployment configuration
          // parser, so the test-only harness imports close a project cycle.
          // The same harness runs the real worker export job, and the worker
          // imports the deployment configuration parser too.
          ignoredCircularDependencies: [
            ['api', 'deployment'],
            ['worker', 'deployment'],
          ],
          allow: ['^.*/eslint(\\.base)?\\.config\\.[cm]?[jt]s$'],
          depConstraints: [
            {
              sourceTag: 'type:contracts',
              onlyDependOnLibsWithTags: ['type:contracts'],
              bannedExternalImports: [
                '@angular/*',
                '@nestjs/*',
                'pg',
                'redis',
                'openid-client',
              ],
            },
            {
              sourceTag: 'type:server',
              onlyDependOnLibsWithTags: ['type:contracts'],
            },
            {
              sourceTag: 'scope:frontend',
              onlyDependOnLibsWithTags: ['type:contracts'],
            },
            {
              sourceTag: 'scope:api',
              onlyDependOnLibsWithTags: [
                'type:contracts',
                'type:server',
                'scope:deployment',
              ],
            },
            {
              sourceTag: 'scope:worker',
              onlyDependOnLibsWithTags: [
                'type:contracts',
                'type:server',
                'scope:deployment',
              ],
            },
            {
              // Test-only: the PostgreSQL integration harness imports API modules.
              // See ignoredCircularDependencies above.
              sourceTag: 'scope:deployment',
              onlyDependOnLibsWithTags: [
                'type:contracts',
                'type:server',
                'scope:api',
              ],
            },
            {
              // Test-only: browser specs and API probes import production API rules.
              // The checks then cannot drift from the shipped rules.
              sourceTag: 'type:e2e',
              onlyDependOnLibsWithTags: [
                'type:contracts',
                'type:server',
                'scope:api',
                'scope:deployment',
              ],
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      '**/*.ts',
      '**/*.tsx',
      '**/*.cts',
      '**/*.mts',
      '**/*.js',
      '**/*.jsx',
      '**/*.cjs',
      '**/*.mjs',
    ],
    // Override or add rules here
    rules: {},
  },
  {
    files: [
      'api/**/*.ts',
      'worker/**/*.ts',
      'libs/application-contracts/**/*.ts',
      'libs/google-connection/**/*.ts',
    ],
    ...serverPromiseRules,
  },
];
