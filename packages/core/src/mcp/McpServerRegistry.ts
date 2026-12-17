import fs from 'node:fs';
import path from 'node:path';
import { resolveDesktop } from '../config/localDesktop.js';
import { harnessUnattendedEnv } from '../config/desktopUnattended.js';
import { resolveLibrarian } from '../config/localLibrarian.js';
import { resolveOntology } from '../config/localOntology.js';
/**
 * MCP Server Registry
 *
 * Registry of known MCP servers (community + custom).
 * Provides server definitions, capabilities, and search functionality.
 *
 * Phase 2.5 Day 4.5: MCP Auto-Injection System
 */
import { resolveBrowserBackend } from '../config/localBrowser.js';

export type McpServerCategory =
  | 'filesystem'
  | 'database'
  | 'browser'
  | 'api'
  | 'development'
  | 'productivity'
  | 'custom';

/**
 * MCP Server Definition
 */
export interface McpServerDefinition {
  /** Unique server name */
  name: string;

  /** Display name for UI */
  displayName: string;

  /** Human-readable description */
  description: string;

  /** Category for grouping */
  category: McpServerCategory;

  /** Executable command (stdio transport; empty for http servers) */
  command: string;

  /** Default command arguments */
  defaultArgs?: string[];

  /** Connect (initialize) timeout in ms; McpClient defaults to 10 s. */
  connectTimeoutMs?: number;

  /** Transport type (default 'stdio'). Use 'http' for hosted MCP servers. */
  transport?: 'stdio' | 'http' | 'sse' | 'inprocess';

  /** inprocess transport: absolute path of the ESM module exporting createLocalBrowserMCP() (the @nexus-cortex/browser dist/index.js). */
  inProcessModule?: string;
  /** inprocess transport: the factory export (default createLocalBrowserMCP; nexus-desktop uses createDesktopMCP, nexus-librarian createLibrarianMCP, nexus-ontology createOntologyMCP). */
  inProcessFactory?: string;
  /** inprocess transport: env set in the harness process before the factory runs (see McpServerConfig.inProcessEnv). */
  inProcessEnv?: Record<string, string>;

  /** HTTP endpoint URL (for transport 'http'). */
  url?: string;

  /** HTTP headers (for transport 'http'); supports ${ENV_VAR} interpolation. */
  headers?: Record<string, string>;

  /** Default environment variables */
  defaultEnv?: Record<string, string>;

  /** Required environment variables (must be provided by user) */
  requiredEnv?: string[];

  /** Whether this is a verified/official server */
  verified: boolean;

  /** NPM package name (if applicable) */
  npmPackage?: string;

  /** Documentation URL */
  documentation?: string;

  /** Capabilities/tools this server provides */
  capabilities?: string[];

  /** Project types this server is useful for */
  recommendedFor?: string[];
}

/**
 * MCP Server Registry
 *
 * Manages known MCP servers and provides search/discovery functionality.
 */
/**
 * NEXUS_BROWSER_MODE=local + a ready local install → the nexus-browser entry runs the @nexus-cortex/browser library as a stdio MCP server
 * (same tools, same schemas); anything else → the hosted http entry unchanged (config/localBrowser.ts).
 */
function withBrowserBackend(def: McpServerDefinition): McpServerDefinition {
  const b = resolveBrowserBackend();
  if (b.using !== 'local' || !b.serverJs) return def;
  // connectTimeoutMs (2026-11-03): a cold local server (node + SQLite + sandbox) can take >10 s to answer initialize — CarMax's
  // Browse mode:"direct" failed at exactly 10 s with MCP -32001 while the delegate's own connect had succeeded minutes earlier.
  // NEXUS_BROWSER_NATIVE=1 (2026-11-12, dark): run the library IN THIS PROCESS over the SDK's InMemoryTransport — no child process, no stdio env
  // forwarding; same tools, same nexus-browser__* names (operator D6). Needs the package's dist/index.js (it exports createLocalBrowserMCP).
  const native = /^(1|true|yes|on)$/i.test(String(process.env.NEXUS_BROWSER_NATIVE ?? '').trim());
  const indexJs = b.packageDir ? path.join(b.packageDir, 'dist', 'index.js') : '';
  if (native && indexJs && fs.existsSync(indexJs)) {
    return { ...def, transport: 'inprocess', inProcessModule: indexJs, command: '', defaultArgs: undefined, url: undefined, headers: undefined, connectTimeoutMs: 60_000,
      description: `${def.description} — NATIVE: the @nexus-cortex/browser library loaded in this process (NEXUS_BROWSER_MODE=local, NEXUS_BROWSER_NATIVE=1).` };
  }
  return { ...def, transport: 'stdio', command: process.execPath, defaultArgs: [b.serverJs], url: undefined, headers: undefined, connectTimeoutMs: 60_000,
    description: `${def.description} — LOCAL: the @nexus-cortex/browser library on this machine (NEXUS_BROWSER_MODE=local).` };
}

/** "nexus-desktop" exists only while the desktop surface is ACTIVE (NEXUS_DESKTOP = virtual|real + the package installed): the `desktop`
 *  tool on its own in-process server (operator 2026-11-12: separate surface from the browser). */
function desktopDefinition(): McpServerDefinition | null {
  const d = resolveDesktop();
  if (!d.using || !d.indexJs) return null;
  return { name: 'nexus-desktop', displayName: 'Nexus Desktop', category: 'custom' as McpServerCategory, command: '', transport: 'inprocess',
    inProcessModule: d.indexJs, inProcessFactory: 'createDesktopMCP', connectTimeoutMs: 60_000,
    // UNATTENDED unless the person set NEXUS_DESKTOP_UNATTENDED (config/desktopUnattended.ts): the tool never raises a macOS permission dialog by itself in a
    // harness-hosted session (a TUI has a terminal, so the package's own "no terminal = unattended" never applied). A user 0 or 1 wins; nothing is added then.
    ...(harnessUnattendedEnv() ? { inProcessEnv: harnessUnattendedEnv() } : {}),
    description: `Control this computer (${d.mode === 'real' ? "the user's own screen" : 'a private virtual display'}): screen, mouse, keyboard, native-app accessibility — keyboard first, failsafe spot + stop file, audit log.`,
    verified: true } as McpServerDefinition;
}

/** "nexus-librarian" exists only while the librarian surface is ACTIVE (NEXUS_LIBRARIAN=on + the @nexus-cortex/librarian package installed): the
 *  corpus_list / corpus_search / corpus_answer tools on their own in-process server (cited answers over the user's document corpora). */
function librarianDefinition(): McpServerDefinition | null {
  const l = resolveLibrarian();
  if (!l.using || !l.indexJs) return null;
  return { name: 'nexus-librarian', displayName: 'Nexus Librarian', category: 'custom' as McpServerCategory, command: '', transport: 'inprocess',
    inProcessModule: l.indexJs, inProcessFactory: 'createLibrarianMCP', connectTimeoutMs: 60_000,
    // A sub-agent (agent-mode.ts sets CORTEX_SUBAGENT=1 in the child) gets the library READ-ONLY: the package then does not register corpus_add /
    // corpus_remove / corpus_refresh at all (and refuses them on its CLI). The factory takes (lib?, opts?), so the switch travels as the package's own env.
    ...(process.env.CORTEX_SUBAGENT === '1' ? { inProcessEnv: { LIBRARIAN_READONLY: '1' } } : {}),
    description: "Search and answer from the user's own document corpora with numbered citations (list corpora, search passages, cited answer).",
    verified: true } as McpServerDefinition;
}

/** "nexus-ontology" exists only while the ontology surface is ACTIVE (NEXUS_ONTOLOGY=on + the @nexus-cortex/ontology package installed): the
 *  data_describe / data_query / data_sql tools plus the setup tools (data_detect, data_connect, data_approve, data_remove) on their own in-process server
 *  (read-only questions over the user's databases; the user connects one by asking the agent). It is registered WITHOUT a config file so a fresh install can
 *  be set up from a conversation; until a source is connected it answers "no data source yet" and never the package's built-in synthetic demo. */
function ontologyDefinition(): McpServerDefinition | null {
  const o = resolveOntology();
  if (!o.using || !o.indexJs) return null;
  return { name: 'nexus-ontology', displayName: 'Nexus Ontology', category: 'custom' as McpServerCategory, command: '', transport: 'inprocess',
    inProcessModule: o.indexJs, inProcessFactory: 'createOntologyMCP', connectTimeoutMs: 60_000,
    // ONTOLOGY_NO_DEMO: always (main session and sub-agents) — with no config file the package has ZERO sources instead of its built-in synthetic demo.
    // ONTOLOGY_READONLY: sub-agents only (agent-mode.ts sets CORTEX_SUBAGENT=1 in the child) — the package then does not register data_connect / data_approve / data_remove.
    // (The factory takes (cfg?, open?, opts?), so both switches travel as the package's own env; they are set in this process by the in-process transport.)
    inProcessEnv: { ONTOLOGY_NO_DEMO: '1', ...(process.env.CORTEX_SUBAGENT === '1' ? { ONTOLOGY_READONLY: '1' } : {}) },
    description: "Ask the user's databases in plain language through a semantic layer: describe what can be asked, structured explainable answers, read-only. The user can ask the agent to find and connect a SQLite file or SpacetimeDB database (it previews first and asks).",
    verified: true } as McpServerDefinition;
}

export class McpServerRegistry {
  private servers: Map<string, McpServerDefinition> = new Map();

  constructor() {
    // Auto-load community registry on construction
    this.loadCommunityRegistry();
  }

  /**
   * Load community registry (built-in verified servers)
   */
  private loadCommunityRegistry(): void {
    const communityServers: McpServerDefinition[] = [
      // Filesystem server
      {
        name: 'filesystem',
        displayName: 'Filesystem',
        description: 'File system operations (read, write, list, search files and directories)',
        category: 'filesystem',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-filesystem'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-filesystem',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem',
        capabilities: ['read_file', 'write_file', 'list_directory', 'search_files', 'get_file_info'],
        recommendedFor: ['node', 'web', 'general']
      },

      // nexus-browser — the canonical browser-automation MCP for Nexus Cortex.
      // Hosted HTTP service that auto-provisions a free-tier API key on first connect;
      // this is the server the built-in `browse` tool drives.
      {
        name: 'nexus-browser',
        displayName: 'Nexus Browser',
        description: 'Headless Chrome browser automation (browse, scan, click, type, screenshot, evaluate, run_code, etc.). Hosted MCP service — auto-provisions a free-tier API key on first connect; subscribers supply NEXUS_BROWSER_API_KEY for a permanent key.',
        category: 'browser',
        command: '',
        transport: 'http',
        url: 'https://browser.spitfire-products.com/mcp',
        headers: { Authorization: 'Bearer ${NEXUS_BROWSER_API_KEY}' },
        verified: true,
        documentation: 'https://browser.spitfire-products.com',
        capabilities: ['browse', 'scan', 'click', 'type', 'screenshot', 'evaluate', 'run_code'],
        recommendedFor: ['web', 'testing', 'scraping']
      },

      // PostgreSQL server
      {
        name: 'postgres',
        displayName: 'PostgreSQL',
        description: 'PostgreSQL database access and query execution',
        category: 'database',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-postgres'],
        requiredEnv: ['DATABASE_URL'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-postgres',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/postgres',
        capabilities: ['query', 'list_tables', 'describe_table', 'get_schema'],
        recommendedFor: ['database', 'backend']
      },

      // SQLite server
      {
        name: 'sqlite',
        displayName: 'SQLite',
        description: 'SQLite database access and query execution',
        category: 'database',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-sqlite'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-sqlite',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/sqlite',
        capabilities: ['query', 'list_tables', 'describe_table', 'create_table'],
        recommendedFor: ['database', 'mobile', 'desktop']
      },

      // GitHub server
      {
        name: 'github',
        displayName: 'GitHub',
        description: 'GitHub API integration for repository operations',
        category: 'api',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-github'],
        requiredEnv: ['GITHUB_TOKEN'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-github',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/github',
        capabilities: ['create_issue', 'list_issues', 'get_file_contents', 'create_pull_request', 'search_repositories'],
        recommendedFor: ['git', 'development']
      },

      // Slack server
      {
        name: 'slack',
        displayName: 'Slack',
        description: 'Slack workspace integration for messaging and collaboration',
        category: 'productivity',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-slack'],
        requiredEnv: ['SLACK_BOT_TOKEN'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-slack',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/slack',
        capabilities: ['send_message', 'list_channels', 'get_channel_history', 'add_reaction'],
        recommendedFor: ['productivity', 'communication']
      },

      // Git server
      {
        name: 'git',
        displayName: 'Git',
        description: 'Git repository operations and version control',
        category: 'development',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-git'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-git',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/git',
        capabilities: ['git_status', 'git_diff', 'git_log', 'git_commit', 'git_branch'],
        recommendedFor: ['git', 'development']
      },

      // Memory server
      {
        name: 'memory',
        displayName: 'Memory',
        description: 'Persistent memory storage for conversations across sessions',
        category: 'productivity',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-memory'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-memory',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/memory',
        capabilities: ['store_memory', 'retrieve_memory', 'search_memory', 'delete_memory'],
        recommendedFor: ['general', 'productivity']
      },

      // Brave Search server
      {
        name: 'brave-search',
        displayName: 'Brave Search',
        description: 'Web search using Brave Search API',
        category: 'api',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-brave-search'],
        requiredEnv: ['BRAVE_API_KEY'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-brave-search',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/brave-search',
        capabilities: ['web_search', 'local_search', 'news_search'],
        recommendedFor: ['research', 'general']
      },

      // Google Drive server
      {
        name: 'gdrive',
        displayName: 'Google Drive',
        description: 'Google Drive file access and management',
        category: 'productivity',
        command: 'npx',
        defaultArgs: ['-y', '@modelcontextprotocol/server-gdrive'],
        requiredEnv: ['GDRIVE_CLIENT_ID', 'GDRIVE_CLIENT_SECRET'],
        verified: true,
        npmPackage: '@modelcontextprotocol/server-gdrive',
        documentation: 'https://github.com/modelcontextprotocol/servers/tree/main/src/gdrive',
        capabilities: ['list_files', 'read_file', 'write_file', 'search_files'],
        recommendedFor: ['productivity', 'collaboration']
      }
    ];

    // Register all community servers
    communityServers.forEach(server => {
      this.servers.set(server.name, server);
    });
  }

  /**
   * Register a custom server
   */
  registerServer(definition: McpServerDefinition): void {
    this.servers.set(definition.name, definition);
  }

  /**
   * Get server definition by name
   */
  getServer(name: string): McpServerDefinition | undefined {
    if (name === 'nexus-desktop') return desktopDefinition() ?? undefined;
    if (name === 'nexus-librarian') return librarianDefinition() ?? undefined;
    if (name === 'nexus-ontology') return ontologyDefinition() ?? undefined;
    const def = this.servers.get(name);
    return def && name === 'nexus-browser' ? withBrowserBackend(def) : def;
  }

  /**
   * Get all registered servers
   */
  getAllServers(): McpServerDefinition[] {
    const all = Array.from(this.servers.values()).map((d) => (d.name === 'nexus-browser' ? withBrowserBackend(d) : d));
    const desk = desktopDefinition();
    const lib = librarianDefinition();
    const onto = ontologyDefinition();
    return desk || lib || onto ? [...all, ...(desk ? [desk] : []), ...(lib ? [lib] : []), ...(onto ? [onto] : [])] : all;
  }

  /**
   * Get servers by category
   */
  getServersByCategory(category: McpServerCategory): McpServerDefinition[] {
    return Array.from(this.servers.values())
      .filter(server => server.category === category);
  }

  /**
   * Search servers by capability
   */
  searchByCapability(capability: string): McpServerDefinition[] {
    return Array.from(this.servers.values())
      .filter(server =>
        server.capabilities?.some(cap =>
          cap.toLowerCase().includes(capability.toLowerCase())
        )
      );
  }

  /**
   * Get recommended servers for a project type
   */
  getRecommendedServers(projectType: string): McpServerDefinition[] {
    return Array.from(this.servers.values())
      .filter(server =>
        server.recommendedFor?.includes(projectType.toLowerCase())
      );
  }

  /**
   * Search servers by query (searches name, description, capabilities)
   */
  search(query: string): McpServerDefinition[] {
    const lowerQuery = query.toLowerCase();

    return Array.from(this.servers.values())
      .filter(server => {
        // Search in name
        if (server.name.toLowerCase().includes(lowerQuery)) {
          return true;
        }

        // Search in display name
        if (server.displayName.toLowerCase().includes(lowerQuery)) {
          return true;
        }

        // Search in description
        if (server.description.toLowerCase().includes(lowerQuery)) {
          return true;
        }

        // Search in capabilities
        if (server.capabilities?.some(cap => cap.toLowerCase().includes(lowerQuery))) {
          return true;
        }

        return false;
      });
  }

  /**
   * Get verified (official) servers only
   */
  getVerifiedServers(): McpServerDefinition[] {
    return Array.from(this.servers.values())
      .filter(server => server.verified);
  }

  /**
   * Check if a server is registered
   */
  hasServer(name: string): boolean {
    return this.servers.has(name);
  }

  /**
   * Get count of registered servers
   */
  getServerCount(): number {
    return this.servers.size;
  }

  /**
   * Remove a server from registry
   */
  unregisterServer(name: string): void {
    this.servers.delete(name);
  }

  /**
   * Clear all servers (except community servers)
   */
  clearCustomServers(): void {
    const communityServerNames = Array.from(this.servers.values())
      .filter(s => s.verified)
      .map(s => s.name);

    // Remove all non-verified servers
    Array.from(this.servers.keys()).forEach(name => {
      if (!communityServerNames.includes(name)) {
        this.servers.delete(name);
      }
    });
  }
}
