import { defineConfig } from 'vitest/config';

// Tests of components EXCLUDED from the tsc build (unported upstream ink-ui
// source — see tsconfig.json "exclude") must not be collected either.
export default defineConfig({
  test: {
    globals: true,
    // forked processes, not worker threads: a thread's process.env is a COPY, so setting HOME there never moved os.homedir() (see the setup file)
    pool: 'forks',
    // every test file gets its own HOME / CORTEX_HOME (nothing may write into the real ~/.cortex)
    setupFiles: ['./vitest.setup.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
    ],
  },
});
