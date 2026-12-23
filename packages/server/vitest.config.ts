import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  // A test run needs no hot-reload channel: without this the runner's Vite server opens its websocket on port 24678 on every network interface
  // for the length of each run. `ws: false` starts no websocket server; anything else binds loopback.
  server: { ws: false, host: '127.0.0.1' },
  test: {
    globals: true,
    // forked processes (also vitest 2's default): a test's process.env / HOME / CORTEX_HOME is the real environment of its process
    pool: 'forks',
    // every test file gets its own HOME (nothing may write into the real ~/.cortex); fails closed if the home did not move
    setupFiles: ['./vitest.setup.ts'],
    environment: 'node',
    // the runner's own default stopped excluding built output in vitest 4
    exclude: [...configDefaults.exclude, '**/dist/**'],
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
