import { createRequire } from 'node:module';
/**
 * Nexus Cortex HTTP Server
 * Thin Express wrapper around @nexus-cortex/core library
 *
 * This server is an intentionally thin HTTP wrapper over the core orchestrator.
 * All orchestration logic lives in @nexus-cortex/core.
 */
import express from 'express';
import { bootstrapEnv } from '@nexus-cortex/core';
import chalk from 'chalk';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

// Resolve paths for .env loading
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageRoot = path.join(__dirname, '..', '..', '..');

// PROJECT_ROOT = the launch cwd (the cwd model, like Claude Code / Gemini CLI).
// This is a PROVISIONAL bootstrap for any reader that runs before main(); main()
// reseats PROJECT_ROOT to the canonical resolved root (honoring an explicit
// PROJECT_PATH) so it can never diverge from the tools' working directory.
if (!process.env.PROJECT_ROOT) {
  process.env.PROJECT_ROOT = process.cwd();
}

// CORTEX_ROOT = the install root holding the shipped .cortex scaffold (builtin
// agents/skills). Git clone → the monorepo root (3 levels up from dist); npm
// install → this package's root, where prepack vendored the scaffold. Only set
// when unset so an explicit CORTEX_ROOT (or the cortex bin's resolution,
// inherited through spawn) always wins.
const serverPkgRoot = path.join(__dirname, '..');
if (!process.env.CORTEX_ROOT) {
  if (fs.existsSync(path.join(packageRoot, '.cortex'))) process.env.CORTEX_ROOT = packageRoot;
  else if (fs.existsSync(path.join(serverPkgRoot, '.cortex'))) process.env.CORTEX_ROOT = serverPkgRoot;
  else {
    // 2026-11-13 (operator: hosted fuzzycortex said "no .cortex/orient script"): the TUIs (fuzzycortex/neoncortex) start this server
    // WITHOUT going through bin/cortex.js, the only place that pointed CORTEX_ROOT at @nexus-cortex/cli — the one package that ships the
    // .cortex scaffold (orient + builtin agents/skills). Resolve that package here too, so every entry point gets the real orient map.
    try {
      const cliRoot = path.dirname(createRequire(__filename).resolve('@nexus-cortex/cli/package.json'));
      if (fs.existsSync(path.join(cliRoot, '.cortex'))) process.env.CORTEX_ROOT = cliRoot;
    } catch { /* @nexus-cortex/cli not installed next to the server — keep the conditional orient clause */ }
  }
}

// Canonical .env bootstrap — the SINGLE implementation in @nexus-cortex/core:
// cwd/.env > packageRoot/.env > global ~/.cortex/.env (where `cortex config set`
// writes), + .local overrides; first-wins so real injected env is never clobbered.
// (Replaces the hand-rolled dotenv block so the loader lives in one place.)
bootstrapEnv(packageRoot);

// HF token aliases. The `hf` CLI, huggingface_hub, and hosting platforms (e.g. Replit)
// use HF_TOKEN; the harness's HF model card reads HUGGINGFACE_API_KEY. Treat all three
// names as equivalent so whichever the user set authenticates HF models. A blank `KEY=`
// (empty string from dotenv) counts as unset.
const hfTok = [
  process.env.HF_TOKEN,
  process.env.HUGGINGFACE_API_KEY,
  process.env.HUGGINGFACE_TOKEN,
].find((v) => v && v.trim());
if (hfTok) {
  if (!process.env.HUGGINGFACE_API_KEY?.trim()) process.env.HUGGINGFACE_API_KEY = hfTok;
  if (!process.env.HF_TOKEN?.trim()) process.env.HF_TOKEN = hfTok;
  if (!process.env.HUGGINGFACE_TOKEN?.trim()) process.env.HUGGINGFACE_TOKEN = hfTok;
}

// Import middleware and routes
import { errorHandler } from './middleware/errorHandler.js';
import { installSecurity, resolveSecurityConfig, bindPolicyViolation, type SecurityConfig } from './middleware/security.js';
import { messagesRouter, setServerOrchestrator } from './routes/messages.js';
import { modelsRouter } from './routes/models.js';
import { healthRouter } from './routes/health.js';
import { approvalRouter } from './routes/approval.js';
import { sessionsRouter } from './routes/sessions.js';
import { mcpRouter } from './routes/mcp.js';
import { toolsRouter } from './routes/tools.js';
import { permissionsRouter } from './routes/permissions.js';
import { middlewareRouter } from './routes/middleware.js';
import { systemMessagesRouter } from './routes/system-messages.js';
import { prRouter } from './routes/pr.js';
import { configRouter } from './routes/config.js';

// Import core library components
import { createOrchestrator, DEFAULT_SETTINGS, collectEffectiveConfig, resolveServerToken, serverTokenPath, isLoopbackBind, SERVER_TOKEN_ENV, logSecretReminders, type CortexOrchestrator } from '@nexus-cortex/core';
import { SandboxViewServer, TmuxViewServer, SessionPersistence, TmuxManager } from '@nexus-cortex/executors';
import { resumeHFSpaceIfManaged, pauseHFSpaceIfManaged } from './hfSpaceLifecycle.js';

export interface ServerConfig {
  port?: number;
  debug?: boolean;
  stateless?: boolean;  // If true, create new orchestrator per request
  yolo?: boolean;  // If true, auto-approve all permissions (headless mode)
  idleTimeoutMs?: number;  // If set, auto-shutdown after this many ms of inactivity
  systemPromptFile?: string;  // Path that replaces the core system_prompt system message (--system-prompt-file)
  /** Bind address. Default: CORTEX_SERVER_HOST, else 127.0.0.1 (this machine only). */
  host?: string;
  /** token | loopback | off. Default: CORTEX_SERVER_AUTH, else token. */
  authMode?: 'token' | 'loopback' | 'off';
  /** Exact browser origins allowed to call the server. Default: CORTEX_SERVER_CORS_ORIGINS, else none (no CORS headers). */
  corsOrigins?: string[];
  /** Test hook: the TCP peer address of a request (a deployment never sets it). */
  peerAddressOf?: (req: import('express').Request) => string | undefined;
}

export class CortexV4Server {
  private app: express.Application;
  private port: number;
  private debug: boolean;
  private stateless: boolean;
  private yolo: boolean;
  private server: any = null;
  private orchestrator: CortexOrchestrator | null = null;
  private viewServer: SandboxViewServer | null = null;
  private idleTimeoutMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private cleanupInterval: ReturnType<typeof setInterval> | null = null;
  private systemPromptFile?: string;
  private security: SecurityConfig;
  private authToken: string | undefined;
  private peerAddressOf?: ServerConfig['peerAddressOf'];

  constructor(config: ServerConfig = {}) {
    this.port = config.port || parseInt(process.env.PORT || '4000', 10);
    this.debug = config.debug || process.env.DEBUG === 'true';
    this.stateless = config.stateless || (process.env.CORTEX_MODE) === 'stateless';
    this.yolo = config.yolo || false;
    this.idleTimeoutMs = config.idleTimeoutMs || parseInt(process.env.SERVER_IDLE_TIMEOUT || '0', 10);
    this.systemPromptFile = config.systemPromptFile;
    this.security = resolveSecurityConfig(process.env, { host: config.host, mode: config.authMode, corsOrigins: config.corsOrigins });
    this.peerAddressOf = config.peerAddressOf;

    this.app = express();
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    // Security first, before any body is parsed: host/origin guard -> CORS (listed origins only) -> credential -> JSON-only.
    installSecurity(this.app, {
      config: this.security,
      getToken: () => this.authToken,
      getPort: () => this.port,
      getPeerAddress: this.peerAddressOf,
    });

    // Body parsing. Capture the raw bytes so the PR webhook can verify its HMAC
    // signature against the exact payload GitHub signed — re-serialized JSON would
    // change the bytes and break the MAC.
    this.app.use(
      express.json({
        limit: '50mb',
        verify: (req: any, _res, buf) => {
          req.rawBody = buf;
        },
      }),
    );
    // No form parser (express.urlencoded): no route takes a form, and a cross-site HTML form could otherwise reach /v1/messages.

    // Request logging
    if (this.debug) {
      this.app.use((req, res, next) => {
        console.log(chalk.cyan(`[${new Date().toISOString()}] ${req.method} ${req.path}`));
        if (req.body?.model) {
          console.log(chalk.gray(` Model: ${req.body.model}`));
        }
        if (req.body?.stream !== undefined) {
          console.log(chalk.gray(` Stream: ${req.body.stream}`));
        }
        next();
      });
    }

    // Idle timeout: idle means NO request in flight for idleTimeoutMs. 2026-11-02: the timer only restarted when a request ARRIVED, so a
    // long agent turn (one /v1/messages call running minutes) was killed mid-request ("[IDLE] No requests for 120s" → the CLI's
    // `fetch failed`). Count in-flight requests; restart the timer when each finishes; never shut down while one is running.
    if (this.idleTimeoutMs > 0) {
      this.app.use((_req, res, next) => {
        this.inFlight++;
        this.resetIdleTimer();
        let done = false;
        const finish = () => { if (done) return; done = true; this.inFlight = Math.max(0, this.inFlight - 1); this.resetIdleTimer(); };
        res.on('finish', finish); res.on('close', finish);
        next();
      });
    }
  }

  private inFlight = 0;
  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(async () => {
      if (this.inFlight > 0) { this.resetIdleTimer(); return; }   // a request is still running — not idle
      console.log(chalk.yellow(`[IDLE] No requests for ${Math.round(this.idleTimeoutMs / 1000)}s -- shutting down`));
      await this.stop();
      process.exit(0);
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private setupRoutes(): void {
    // Main endpoints
    this.app.use(messagesRouter);
    this.app.use(modelsRouter);
    this.app.use(healthRouter);
    this.app.use(approvalRouter);
    this.app.use(sessionsRouter);
    this.app.use(mcpRouter);
    this.app.use(toolsRouter);
    this.app.use(permissionsRouter);
    this.app.use(middlewareRouter);
    this.app.use(systemMessagesRouter);
    this.app.use(prRouter);
    this.app.use(configRouter);

    // Shutdown endpoint
    this.app.post('/shutdown', async (_req, res) => {
      res.json({ status: 'shutting_down' });
      console.log(chalk.yellow('\n[SHUTDOWN] Shutdown requested via /shutdown'));
      // a stop() that hangs on open connections kept old servers alive holding the port (m2 11-14) — exit regardless after 5 s
      setTimeout(() => process.exit(0), 5000).unref();
      await this.stop().catch(() => undefined);
      process.exit(0);
    });

    // Root endpoint
    this.app.get('/', (req, res) => {
      res.redirect('/health');
    });

    // 404 handler
    this.app.use((req, res) => {
      res.status(404).json({
        error: {
          message: `Endpoint not found: ${req.method} ${req.path}`,
          type: 'not_found'
        }
      });
    });
  }

  private setupErrorHandling(): void {
    this.app.use(errorHandler);
  }

  /**
   * Resolve the credential and refuse the combinations that must never run (before anything else starts):
   * a bad CORTEX_SERVER_AUTH value, `off` on a non-loopback bind, or no usable token on a bind that needs one.
   */
  private prepareSecurity(port: number): void {
    const sec = this.security;
    let tokenAvailable = false;
    if (sec.mode !== 'off') {
      try {
        this.authToken = resolveServerToken(port);
        tokenAvailable = true;
      } catch (err: any) {
        this.authToken = undefined;
        console.error(chalk.red(`[AUTH] cannot get a server token: ${err.message}`));
      }
    } else {
      this.authToken = undefined;
    }
    const violation = bindPolicyViolation({ host: sec.host, mode: sec.mode, invalidMode: sec.invalidMode, tokenAvailable });
    if (violation) {
      console.error(chalk.red(`[FATAL] ${violation}`));
      throw new Error(violation);
    }
  }

  /** The start-up lines about who can reach this server. The token itself is never printed. */
  private printSecurityBanner(port: number): void {
    const sec = this.security;
    const loopback = isLoopbackBind(sec.host);
    console.log(chalk.gray(`[BIND] listening on ${sec.host}:${port}`));
    if (sec.mode === 'off') {
      console.log(chalk.red.bold(`[WARN] CORTEX_SERVER_AUTH=off: NO credential is checked on this server. Anything that can reach 127.0.0.1:${port} can run tools as you.`));
    } else {
      const tokenFrom = process.env[SERVER_TOKEN_ENV]?.trim() ? `from ${SERVER_TOKEN_ENV}` : `file ${serverTokenPath(port)}`;
      console.log(chalk.gray(`[AUTH] ${sec.mode}: ${sec.mode === 'loopback' ? 'a plain request from this machine needs no token; any other request needs' : 'every request needs'} "Authorization: Bearer <token>" (token ${tokenFrom})`));
    }
    if (!loopback) {
      console.log(chalk.yellow.bold(`[WARN] bound to ${sec.host}, not loopback: other machines on the network can reach this server on port ${port}. They need the token; a caller that has it can use every tool.`));
    }
    if (this.yolo) {
      console.log(chalk.yellow(`[WARN] auto-approve is ON (no terminal): every tool runs without asking. The credential above is what protects this server.`));
    }
    if (sec.corsOrigins.length > 0) console.log(chalk.gray(`[CORS] browser origins allowed: ${sec.corsOrigins.join(', ')}`));
  }

  async start(): Promise<void> {
    // Step 0: credential + bind policy (a refusal here happens before any model or tool is set up)
    this.prepareSecurity(this.port);
    const initialPort = this.port;

    // Step 1: Initialize persistent orchestrator (if not stateless)
    if (!this.stateless) {
      console.log(chalk.cyan('[INIT] Initializing persistent orchestrator...'));
      const defaultModel = process.env.DEFAULT_MODEL_ID || DEFAULT_SETTINGS.DEFAULT_MODEL_ID;

      // PROJECT_PATH controls the file access boundary for tool execution.
      // Defaults to monorepo root; set to a parent directory (e.g., /path/to/projects)
      // to allow tools to access files outside the monorepo in headless mode.
      const projectPath = process.env.PROJECT_PATH || process.cwd();

      this.orchestrator = await createOrchestrator({
        defaultModelId: defaultModel,
        projectPath,
        workingDirectory: projectPath,
        enableTimeline: true,
        debug: this.debug,
        systemPromptFile: this.systemPromptFile
      }, {
        // Use auto-approve if --yolo or YOLO=true, otherwise use interactive mode
        permissionMode: this.yolo ? 'auto' : 'interactive'
      });

      // Auto-resume: check for most recent session on disk
      const resumeSessionId = process.env.RESUME_SESSION_ID;
      const autoResume = process.env.AUTO_RESUME === 'true'; // off by default — use --resume or /continue to load sessions
      let resumed = false;

      if (resumeSessionId) {
        // Explicit session ID provided
        try {
          const session = await this.orchestrator.resumeSession(resumeSessionId, projectPath);
          console.log(chalk.green(`[OK] Resumed session ${resumeSessionId} (${session.messageCount} messages, turn ${Math.floor(session.messageCount / 2)})`));
          resumed = true;
        } catch (err: any) {
          console.log(chalk.yellow(`[WARN] Could not resume session ${resumeSessionId}: ${err.message}`));
          console.log(chalk.yellow(' Starting fresh session instead'));
        }
      } else if (autoResume) {
        // Auto-detect most recent session
        try {
          const historyStore = (this.orchestrator as any).historyStore;
          if (historyStore) {
            const sessions = await historyStore.listSessions();
            if (sessions.length > 0) {
              // sessions are sorted newest-first by listSessions()
              const latest = sessions[0];
              const session = await this.orchestrator.resumeSession(latest.sessionId, projectPath);
              console.log(chalk.green(`[OK] Auto-resumed latest session ${latest.sessionId.substring(0, 8)}... (${session.messageCount} messages)`));
              resumed = true;
            }
          }
        } catch (err: any) {
          if (this.debug) {
            console.log(chalk.gray(`[auto-resume] No session to resume: ${err.message}`));
          }
        }
      }

      if (!resumed) {
        await this.orchestrator.createSession(projectPath, defaultModel);
        console.log(chalk.green('[OK] New session created'));
      }

      // Make orchestrator available to routes
      setServerOrchestrator(this.orchestrator);

      console.log(chalk.green('[OK] Persistent orchestrator ready'));
    } else {
      console.log(chalk.yellow('[STATELESS] Stateless mode - orchestrator created per request'));
    }

    // Step 2: Initialize SandboxViewServer (unified dashboard) — opt-in, default off.
    // MASTER SWITCH: ENABLE_DASHBOARD gates the dashboard everywhere (boot here AND the
    // tools' demand-start paths). Binds an extra port (DASHBOARD_PORT, default 4001).
    if (process.env.ENABLE_DASHBOARD === 'true') {
    console.log(chalk.cyan('[INIT] Starting unified dashboard (sandbox + tmux viewer)...'));
    this.viewServer = SandboxViewServer.getInstance();
    // the dashboard shares this process's credential; it binds loopback unless CORTEX_SERVER_HOST says otherwise (see SandboxViewServer.policy)
    this.viewServer.setAccess({ getToken: () => this.authToken });
    await this.viewServer.start();   // port: DASHBOARD_PORT > 4001, walks up to 10 on conflict

    // Initialize TmuxViewServer routes (piggybacks on SandboxViewServer)
    const tmuxViewer = TmuxViewServer.getInstance();
    await tmuxViewer.initialize();

    // EFFECTIVE CONFIG view (piggybacks like tmux) — the live "what is actually
    // on?" per-lever dump (guards, loop control, dark features) with value +
    // source. Same data as GET /health/config; this is the human-readable table.
    this.viewServer.getApp().get('/config', (_req, res) => {
      const groups = collectEffectiveConfig();
      const esc = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const rows = groups.map((g: any) => `
        <h2>${esc(g.group)}</h2>
        <table><thead><tr><th>Lever</th><th>Effective</th><th>Source</th><th>Code default</th><th>What it does</th></tr></thead><tbody>
        ${g.levers.map((l: any) => `
          <tr class="${l.active === true ? 'on' : l.active === false ? 'off' : ''}">
            <td class="k">${esc(l.key)}</td>
            <td class="v">${esc(l.effective)}${l.active === true ? ' <span class="pill pon">ON</span>' : l.active === false ? ' <span class="pill poff">OFF</span>' : ''}</td>
            <td class="s ${l.source === 'env' ? 'senv' : ''}">${esc(l.source)}</td>
            <td class="d">${esc(l.codeDefault)}</td>
            <td class="w">${esc(l.what)}</td>
          </tr>`).join('')}
        </tbody></table>`).join('');
      res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Effective Config</title><style>
        body{background:#0a0e14;color:#c8d3e0;font:13px/1.5 ui-monospace,monospace;margin:0;padding:24px 32px}
        h1{color:#5ccfe6;font-size:18px;margin:0 0 4px} .sub{color:#5a6a7a;margin-bottom:20px}
        h2{color:#8a9bb0;font-size:13px;margin:22px 0 6px;border-bottom:1px solid #1d2836;padding-bottom:4px}
        table{border-collapse:collapse;width:100%} th{color:#5a6a7a;text-align:left;font-weight:normal;padding:3px 10px 3px 0}
        td{padding:3px 10px 3px 0;border-top:1px solid #131c28;vertical-align:top}
        .k{color:#5ccfe6;white-space:nowrap} .v{white-space:nowrap} .d{color:#5a6a7a;white-space:nowrap}
        .s{color:#5a6a7a} .senv{color:#ffd580} .w{color:#8a9bb0}
        .pill{border-radius:3px;padding:0 5px;font-size:11px} .pon{background:#1c3a2a;color:#7fd88f} .poff{background:#3a1c1c;color:#d87f7f}
        </style></head><body>
        <h1>Effective Config — live process dump</h1>
        <div class="sub">Source <b style="color:#ffd580">env</b> = explicitly set for this process; <b>code-default</b> = the var is absent and this is what the code does. Generated ${new Date().toISOString()} · JSON: <a style="color:#5ccfe6" href="/health/config">main-port /health/config</a></div>
        ${rows}</body></html>`);
    });

    // Recover persisted tmux sessions
    try {
      const projectRoot = process.env.PROJECT_ROOT || process.cwd();
      const tmuxPersistence = new SessionPersistence(projectRoot);
      const tmuxManager = TmuxManager.getInstance();

      if (await tmuxManager.isAvailable()) {
        const activeSessions = await tmuxManager.listSessions();
        const recovery = await tmuxPersistence.recoverSessions(activeSessions);
        if (recovery.recovered > 0) {
          console.log(chalk.green(`[OK] Tmux: ${recovery.recovered} session(s) recovered, ${recovery.cleaned} cleaned`));
          const recoveredMeta = await tmuxPersistence.listSessions();
          tmuxViewer.markRecovered(recoveredMeta.map(m => m.sessionId));
        } else if (recovery.total > 0) {
          console.log(chalk.gray(`[OK] Tmux: ${recovery.cleaned} stale session(s) cleaned`));
        }

        const cleanup = await tmuxPersistence.autoCleanup(activeSessions, 24);
        if (cleanup.total > 0) {
          console.log(chalk.yellow(`[WARN] Tmux cleanup: ${cleanup.orphaned} orphaned, ${cleanup.stale} stale`));
        }

        // Periodic cleanup every hour
        this.cleanupInterval = setInterval(async () => {
          try {
            const currentSessions = await tmuxManager.listSessions();
            await tmuxPersistence.autoCleanup(currentSessions, 24);
          } catch {}
        }, 60 * 60 * 1000);
        this.cleanupInterval.unref();
      }
    } catch (err: any) {
      console.log(chalk.yellow(`[WARN] Tmux recovery failed: ${err.message}`));
    }

    const viewPort = this.viewServer.getPort();
    console.log(chalk.green(`[OK] Dashboard running on http://localhost:${viewPort}`));
    }

    // Step 3: Start HTTP server
    return new Promise((resolve, reject) => {
      const attemptPort = (port: number, maxAttempts: number = 10) => {
        if (maxAttempts <= 0) {
          reject(new Error('Could not find an available port after 10 attempts'));
          return;
        }

        if (port !== initialPort) {
          // the port hopped: the token file is per port
          try { this.prepareSecurity(port); } catch (err) { reject(err); return; }
        }
        const server = this.app.listen(port, this.security.host, () => {
          this.server = server;
          this.port = port;

          console.log(chalk.green(`\n[OK] Nexus Cortex server running on port ${port}`));
          this.printSecurityBanner(port);
          console.log(chalk.blue(`[ARCH] Core Library Architecture`));
          console.log(chalk.yellow(`[API] API Server: http://127.0.0.1:${port}/health`));
          if (this.viewServer) console.log(chalk.yellow(`[VIEW] Dashboard: http://localhost:${this.viewServer.getPort()}`));
          console.log(chalk.gray(`\nAPI Endpoints:`));
          console.log(chalk.gray(` POST   /v1/messages  - Main LLM endpoint`));
          console.log(chalk.gray(` GET    /models       - List available models`));
          console.log(chalk.gray(` GET    /health       - Server status`));
          if (this.viewServer) {
            const vp = this.viewServer.getPort();
            console.log(chalk.gray(`\nDashboard:`));
            console.log(chalk.gray(` http://localhost:${vp}/           - Sandbox list`));
            console.log(chalk.gray(` http://localhost:${vp}/tmux       - Tmux sessions`));
            console.log(chalk.gray(` http://localhost:${vp}/sandbox/ID - View sandbox`));
            console.log(chalk.gray(` http://localhost:${vp}/tmux/ID    - View tmux\n`));
          }

          if (this.idleTimeoutMs > 0) {
            console.log(chalk.gray(` Idle timeout: ${Math.round(this.idleTimeoutMs / 1000)}s`));
            this.resetIdleTimer();
          }

          // Secrets about to expire: one line each in this log (never a response body).
          logSecretReminders((line) => console.log(chalk.yellow(line)));

          // Resume the HF Space GPU if the chosen model runs on it (non-blocking).
          resumeHFSpaceIfManaged();

          resolve();
        });

        server.on('error', (err: any) => {
          if (err.code === 'EADDRINUSE' && process.env.CORTEX_SERVER_STRICT_PORT === '1') {
            // 2026-11-14 (m2): a server started BY THE CLI must not hop ports — the CLI talks to its own port, so a hop leaked servers on
            // 4001–4005 while the CLI kept hitting the old one. Fail loudly instead; the CLI reports it.
            console.error(chalk.red(`Port ${port} is in use and CORTEX_SERVER_STRICT_PORT=1 — not trying another port`));
            reject(err);
          } else if (err.code === 'EADDRINUSE') {
            console.log(chalk.yellow(`Port ${port} in use, trying ${port + 1}...`));
            attemptPort(port + 1, maxAttempts - 1);
          } else {
            reject(err);
          }
        });
      };

      attemptPort(this.port);
    });
  }

  async stop(): Promise<void> {
    // Pause the HF Space GPU (if managed) to stop billing before we exit.
    try { await pauseHFSpaceIfManaged(); } catch { /* billing pause is best-effort */ }

    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }

    // Gracefully close the dashboard view server if it was started (eager or lazy).
    if (this.viewServer) {
      try { await this.viewServer.stop(); } catch { /* viewer is optional */ }
      this.viewServer = null;
    }

    // Lifecycle hooks: SessionEnd for the live session (no-op without hooks / when it never ran a turn).
    if (this.orchestrator) {
      try { await this.orchestrator.endSession('exit'); } catch { /* hooks never block shutdown */ }
    }

    // Print session summary on shutdown
    if (this.orchestrator) {
      try {
        const historyStore = (this.orchestrator as any).historyStore;
        if (historyStore) {
          const sessions = await historyStore.listSessions();
          const recent = sessions.slice(0, 10);
          if (recent.length > 0) {
            console.log(chalk.cyan('\nRecent sessions:'));
            for (const s of recent) {
              const age = Math.floor((Date.now() - s.lastModified.getTime()) / 60000);
              const ageStr = age < 60 ? `${age}m ago` : `${Math.floor(age / 60)}h ago`;
              console.log(chalk.gray(` ${s.sessionId}  ${s.messageCount} msgs  ${ageStr}`));
            }
            console.log(chalk.gray(`\nResume with: cortex --resume <session-id>`));
          }
        }
      } catch {}
    }

    // Close the HTTP server, but cap the wait with a grace period so a hung
    // keep-alive connection can't block shutdown forever (default 10s; 0 = wait forever).
    const graceMs = parseInt(process.env.SHUTDOWN_GRACE_MS || '10000', 10);
    return new Promise((resolve) => {
      if (this.server) {
        let graceTimer: ReturnType<typeof setTimeout> | null = null;
        if (graceMs > 0) {
          graceTimer = setTimeout(() => {
            console.log(chalk.yellow(`Server stopped (forced after ${Math.round(graceMs / 1000)}s grace)`));
            resolve();
          }, graceMs);
          if (typeof graceTimer.unref === 'function') graceTimer.unref();
        }
        this.server.close(() => {
          if (graceTimer) clearTimeout(graceTimer);
          console.log(chalk.yellow('Server stopped'));
          resolve();
        });
      } else {
        resolve();
      }
    });
  }

  getPort(): number {
    return this.port;
  }
}

// Start the server. Exported so the npm bin wrappers (bin/cortex-server.js) can
// invoke it explicitly — when the module is loaded via the bin's dynamic import,
// import.meta.url no longer matches argv[1], so the direct-run guard below won't
// fire (that silent no-op shipped once; caught by the local-registry dry-run).
export function main(): void {

  // --help flag
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(`
${chalk.bold('Nexus Cortex Server')} — Multi-provider AI orchestration library

${chalk.bold.underline('Usage:')}
  node dist/index.js [options]
  npm run dev                          ${chalk.gray('# tsx watch with auto-restart')}

${chalk.bold.underline('Options:')}
  --help, -h              Show this help
  --debug                 Enable debug logging (system messages, routes, injection)
  --yolo                  Auto-approve all tool executions (headless mode)
  --port <number>         Override port (default: 4000)
  --idle-timeout <secs>   Auto-shutdown after N seconds of inactivity (0 = disabled)
  --system-prompt-file <path>  Redirect the core system_prompt message to this file
                          (swaps messages/SYSTEM_PROMPT.md only; keeps tool guides,
                          CORTEX.md, templates; A/B-test an alternate persona/prompt)
  --add-dir <dir>         Grant tool access to a directory outside the project root
                          (repeatable; your explicit permission, like claude --add-dir)

${chalk.bold.underline('Environment Variables:')}
  DEFAULT_MODEL_ID   Model to use (must be a registry ID, e.g. grok-4-1-fast-reasoning)
  PORT               Server port (default: 4000)
  DEBUG              Enable debug logging (true/false)
  YOLO               Auto-approve all permissions (true/false)
  CORTEX_SYSTEM_PROMPT_FILE  Same as --system-prompt-file (path to a prompt file)
  AUTO_RESUME        Auto-resume last session on startup (default: false)
  RESUME_SESSION_ID  Resume a specific session by UUID
  CORTEX_MODE    "stateless" for per-request sessions (default: persistent)
  SERVER_IDLE_TIMEOUT  Auto-shutdown after N seconds of inactivity (default: 0 = off)
  CORTEX_SERVER_HOST   Bind address (default 127.0.0.1, this machine only; a non-loopback bind needs a token and prints a warning)
  CORTEX_SERVER_AUTH   token | loopback | off (default token: every request needs the token; loopback also lets a plain request from this machine in)
  CORTEX_SERVER_TOKEN  The bearer token (default: a random one kept in ~/.cortex/server-<port>.token, mode 0600)
  CORTEX_SERVER_CORS_ORIGINS  Comma list of browser origins allowed to call the server (default: none, no CORS headers)

${chalk.bold.underline('Reaching the server from another machine, on purpose:')}
  CORTEX_SERVER_HOST=0.0.0.0 CORTEX_SERVER_AUTH=token CORTEX_SERVER_TOKEN=<long random value> node dist/index.js
  curl -H 'Authorization: Bearer <that value>' http://<host>:4000/health

${chalk.bold.underline('Headless Mode (curl):')}
  The server is a stateful agent. Sequential requests share the same session
  with full conversation history, context management, and tool execution.

  ${chalk.cyan('# Start server')}
  DEFAULT_MODEL_ID=grok-4-1-fast-reasoning node dist/index.js &

  ${chalk.cyan('# Send a message (adds to conversation). The server wants its token: the file is written when it starts')}
  curl -s 'http://127.0.0.1:4000/v1/messages' \\
    -H "Authorization: Bearer $(cat ~/.cortex/server-4000.token)" \\
    -H 'Content-Type: application/json' \\
    -d '{"model":"grok-4-1-fast-reasoning","messages":[{"role":"user","content":"Read package.json"}]}'

  ${chalk.cyan('# Multi-turn: next request continues the conversation')}
  curl -s 'http://127.0.0.1:4000/v1/messages' \\
    -H "Authorization: Bearer $(cat ~/.cortex/server-4000.token)" \\
    -H 'Content-Type: application/json' \\
    -d '{"model":"grok-4-1-fast-reasoning","messages":[{"role":"user","content":"What was the version?"}]}'

${chalk.bold.underline('Session Management:')}
  GET    /sessions                     List all sessions
  POST   /sessions/new                 Start fresh session (old one saved)
  POST   /sessions/current/end         Run SessionEnd hooks for the current session (kept on disk)
  GET    /sessions/:id/stats           Token usage, turns, tool calls
  GET    /sessions/:id/messages        Full message history
  POST   /sessions/:id/model           Switch model mid-session
  POST   /sessions/:id/compaction      Trigger context compaction
  GET    /sessions/:id/cache/metrics   Cache hit rate and savings

${chalk.bold.underline('Dev Workflow:')}
  System message edits (CLAUDE.md, MEMORY.md, SYSTEM_PROMPT.md) take effect on
  the next request — no restart needed. Code changes with tsx watch auto-restart
  the server and resume the last session from JSONL.

  ${chalk.cyan('# Dev mode with HMR-like iteration')}
  cd packages/server && npm run dev

  ${chalk.cyan('# Fresh start (no session resume)')}
  AUTO_RESUME=false npm run dev

${chalk.bold.underline('Response Fields:')}
  content[]             Model text response
  toolUses[]            Tools called (name, input)
  usage.inputTokens     Total input tokens (reveals system message overhead)
  usage.outputTokens    Response size
  metadata.toolCallIterations  Tool round-trips
`);
    process.exit(0);
  }

  // Parse flags
  const portFlagIndex = process.argv.indexOf('--port');
  const portFromFlag = portFlagIndex !== -1 ? parseInt(process.argv[portFlagIndex + 1], 10) : undefined;
  const idleFlagIndex = process.argv.indexOf('--idle-timeout');
  const idleFromFlag = idleFlagIndex !== -1 ? parseInt(process.argv[idleFlagIndex + 1], 10) : undefined;

  const port = portFromFlag || parseInt(process.env.PORT || '4000', 10);
  const debug = process.env.DEBUG === 'true' || process.argv.includes('--debug');
  // Headless (no TTY) → auto-approve. The interactive CLIApprovalHandler can't prompt without a
  // TTY: a detached/auto-started server has no terminal, so it would FAIL-FAST DENY every tool that
  // needs approval — breaking `cortex "<task>"` unless the user babysits a foreground cortex-server
  // to click "approve". There's no interactive approver in a headless one-shot, so auto-approve (the
  // same stance as `cortex agent`). A foreground `cortex-server` in a real terminal (a TTY) still
  // prompts. Opt out with CORTEX_HEADLESS_APPROVE=false (then headless tools that need approval deny).
  const headlessAutoApprove = !process.stdout.isTTY && process.env.CORTEX_HEADLESS_APPROVE !== 'false';
  const yolo = process.env.YOLO === 'true' || process.argv.includes('--yolo') || headlessAutoApprove;
  const idleTimeoutMs = (idleFromFlag || parseInt(process.env.SERVER_IDLE_TIMEOUT || '0', 10)) * 1000;

  // --system-prompt-file <path>: redirect the core `system_prompt` system message
  // to an alternate file (A/B-test an alternate persona/prompt). Only the
  // `system_prompt` slot is swapped — tool guides, CORTEX.md, templates, and
  // system-split caching are untouched. The resolved ABSOLUTE path is exported via
  // CORTEX_SYSTEM_PROMPT_FILE so every orchestrator creation path (persistent,
  // stateless per-request, CLI) picks it up via OrchestratorFactory. The loader
  // reads it directly (it is Node-side). Validated here so a bad path fails fast.
  const spfFlagIndex = process.argv.indexOf('--system-prompt-file');
  const spfRaw = spfFlagIndex !== -1
    ? process.argv[spfFlagIndex + 1]
    : process.env.CORTEX_SYSTEM_PROMPT_FILE;
  let systemPromptFile: string | undefined;
  if (spfRaw) {
    const resolvedSpf = path.isAbsolute(spfRaw) ? spfRaw : path.resolve(process.cwd(), spfRaw);
    if (!fs.existsSync(resolvedSpf)) {
      console.error(chalk.red(`[FATAL] --system-prompt-file: not found at ${resolvedSpf}`));
      process.exit(1);
    }
    systemPromptFile = resolvedSpf;
    process.env.CORTEX_SYSTEM_PROMPT_FILE = resolvedSpf;
    const sz = (() => { try { return fs.statSync(resolvedSpf).size; } catch { return 0; } })();
    console.log(chalk.cyan(`[INIT] system_prompt override file: ${resolvedSpf} (${sz} bytes) — replaces messages/SYSTEM_PROMPT.md only`));
  }

  // Canonical project root (cwd model, like Claude Code / Gemini CLI): the launch
  // cwd IS the project root. PROJECT_PATH is an optional explicit override; when set,
  // it becomes canonical and PROJECT_ROOT is DERIVED from it so the two can never
  // diverge (the divergence used to silently mis-root tools vs sub-agents/sessions).
  const explicitProjectPath = (process.env.PROJECT_PATH || '').trim();
  const canonicalRoot = explicitProjectPath || process.cwd();
  process.env.PROJECT_ROOT = canonicalRoot; // derive — never an independent cwd pin
  if (explicitProjectPath && path.resolve(explicitProjectPath) !== path.resolve(process.cwd())) {
    console.log(chalk.yellow(`[WARN] PROJECT_PATH (${canonicalRoot}) differs from cwd (${process.cwd()}). Using PROJECT_PATH as the canonical root for ALL subsystems (tools, sub-agents, sessions).`));
  }

  // --add-dir <dir> (repeatable): grant the model access to directories OUTSIDE the
  // project root — the user's explicit permission, same model as `claude --add-dir`.
  // Resolved absolute paths are exported via CORTEX_ADD_DIRS (colon-separated) so every
  // orchestrator creation path picks them up through OrchestratorFactory.
  const addDirs: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--add-dir' && process.argv[i + 1]) {
      const d = process.argv[i + 1];
      const abs = path.isAbsolute(d) ? d : path.resolve(process.cwd(), d);
      if (!fs.existsSync(abs)) {
        console.error(chalk.red(`[FATAL] --add-dir: directory not found at ${abs}`));
        process.exit(1);
      }
      addDirs.push(abs);
    }
  }
  // Merge any pre-existing CORTEX_ADD_DIRS env entries (from the CLI/launcher).
  for (const d of (process.env.CORTEX_ADD_DIRS || '').split(path.delimiter)) {
    if (d.trim() && !addDirs.includes(d.trim())) addDirs.push(d.trim());
  }
  if (addDirs.length > 0) {
    process.env.CORTEX_ADD_DIRS = addDirs.join(path.delimiter);
    console.log(chalk.cyan(`[INIT] Additional accessible directories (user-granted): ${addDirs.join(', ')}`));
  }

  if (yolo) {
    console.log(chalk.yellow('[WARN] YOLO mode enabled - auto-approving all permissions'));
  }

  const server = new CortexV4Server({ port, debug, yolo, idleTimeoutMs, systemPromptFile });

  server.start().catch((error) => {
    console.error(chalk.red('Failed to start server:'), error);
    process.exit(1);
  });

  // Graceful shutdown
  process.on('SIGINT', async () => {
    console.log('\nShutting down...');
    await server.stop();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    console.log('\nShutting down...');
    await server.stop();
    process.exit(0);
  });
}

// Run directly (node dist/index.js)? Compare realpaths so the check also holds
// when the entry is reached through a symlink (npm global bins, npm link).
const __entryArg = process.argv[1];
if (__entryArg) {
  try {
    const entryReal = fs.realpathSync(__entryArg);
    if (path.resolve(__filename) === entryReal) main();
  } catch {
    /* argv[1] not a resolvable file — a wrapper will call main() explicitly */
  }
}
