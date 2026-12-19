import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // forked processes (also vitest 2's default): a test's process.env / HOME / CORTEX_HOME is the real environment of its process
    pool: 'forks',
    // every test file gets its own HOME (nothing may write into the real ~/.cortex); fails closed if the home did not move
    setupFiles: ['./vitest.setup.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/**',
        'dist/**',
        '**/*.test.ts',
        '**/*.spec.ts',
      ],
    },
    testTimeout: 10000, // 10 seconds for integration tests
  },
});
