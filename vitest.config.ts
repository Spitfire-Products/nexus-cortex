import { defineConfig } from 'vitest/config';

export default defineConfig({
  // A test run needs no hot-reload channel: without this the runner's Vite server opens its websocket on port 24678 on every network interface
  // for the length of each run. `ws: false` starts no websocket server; anything else binds loopback.
  server: { ws: false, host: '127.0.0.1' },
  test: {
    globals: true,
    // forked processes, not worker threads: a thread's process.env is a COPY, so setting HOME in a test never moved os.homedir()
    pool: 'forks',
    environment: 'node',
    testTimeout: 30000,
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'tests/sandbox-transfer.test.mjs',
      'packages/cli/src/ink-ui/**/*.test.{ts,tsx}',
    ],
  },
});
