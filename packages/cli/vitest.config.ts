import { defineConfig } from 'vitest/config';
import { existsSync } from 'node:fs';

// The public source export ships src/ without tests/: there the suite is what it was before (no setup file, tests/ only).
const hasTestsDir = existsSync(new URL('./tests/setup.ts', import.meta.url));

export default defineConfig({
  // A test run needs no hot-reload channel: without this the runner's Vite server opens its websocket on port 24678 on every network interface
  // for the length of each run. `ws: false` starts no websocket server; anything else binds loopback.
  server: { ws: false, host: '127.0.0.1' },
  test: {
    globals: true,
    // forked processes, not worker threads: a thread's process.env is a COPY, so setting HOME there never moved os.homedir() (see the setup file)
    pool: 'forks',
    environment: 'node',
    // tests run from an agent's Bash must not inherit the sub-agent nesting marker (bin/cortex.js refuses nested agent launches)
    env: { CORTEX_TOOL_PARENT_DEPTH: '' },
    // Redirect config reads/writes to a sandbox so tests never mutate the real .env.
    setupFiles: hasTestsDir ? ['tests/setup.ts'] : [],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        '**/tests/**',
        '**/artifacts/**',
        '**/*.d.ts',
        '**/bin/**'
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80
      }
    },
    // Test file patterns
    // src/ tests too (agentSystemPrompt.test.ts sat next to its source and was never collected)
    include: hasTestsDir ? ['tests/**/*.test.ts', 'src/**/*.test.ts'] : ['tests/**/*.test.ts'],
    // Timeout for async tests
    testTimeout: 10000
  },
  resolve: {
    alias: {
      '@': '/src'
    }
  }
});
