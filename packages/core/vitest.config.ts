import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  // A test run needs no hot-reload channel: without this the runner's Vite server opens its websocket on port 24678 on every network interface
  // for the length of each run. `ws: false` starts no websocket server; anything else binds loopback.
  server: { ws: false, host: '127.0.0.1' },
  test: {
    globals: true,
    // forked processes, not worker threads: a thread's process.env is a COPY, so setting HOME there never moved os.homedir() (see the setup file)
    pool: 'forks',
    environment: 'node',
    // the runner's own default stopped excluding built output in vitest 4
    exclude: [...configDefaults.exclude, '**/dist/**'],
    // every test file gets its own HOME / CORTEX_HOME (nothing may write into the real ~/.cortex)
    setupFiles: ['./vitest.setup.ts'],
    // 4.133.0: the shipped default is user-hybrid (browser MCP auto-connect); tests pin the pre-4.133 profile (same as publish.yml).
    env: { CORTEX_PROFILE: 'standard', CORTEX_TOOL_PARENT_DEPTH: '' },   // tests run from an agent's Bash must not inherit the nesting marker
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
  },
});
