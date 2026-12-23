// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Spitfire-Commercial
import { configDefaults, defineConfig } from 'vitest/config';

// The runner's defaults, plus one thing: a test run needs no hot-reload channel. Without this the runner's Vite server opens its websocket on
// port 24678 on every network interface for the length of each run. `ws: false` starts no websocket server; anything else binds loopback.
export default defineConfig({
  server: { ws: false, host: '127.0.0.1' },
  test: {
    // forked processes, not worker threads: a thread's process.env is a COPY, so setting HOME in a test never moved os.homedir()
    pool: 'forks',
    // the runner's own default stopped excluding built output in vitest 4
    exclude: [...configDefaults.exclude, '**/dist/**'],
  },
});
