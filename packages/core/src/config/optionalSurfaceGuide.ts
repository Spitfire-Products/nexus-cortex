/**
 * What the model is told about the OPTIONAL library / data surfaces when they are ON (NEXUS_LIBRARIAN / NEXUS_ONTOLOGY): one sentence of purpose, when to use each
 * tool, and how setup goes — appended to the server's group in the turn-0 MCP announcement (orchestrator/mcpAnnouncement.ts). Field reports 2026-12-11: after
 * `enable` + restart nothing said the tools existed or which to use for what, so the agent had to search for them by their literal names.
 * Core never imports the optional packages; this is only text keyed by the server name and the tools' own names. With both surfaces OFF none of it is ever read.
 */
export interface SurfaceGuide {
  /** one sentence: what the server is for */
  purpose: string;
  /** (raw tool name, when to use it) in the order they are shown */
  use: ReadonlyArray<readonly [string, string]>;
  /** how setup works and who is asked; shown only when at least one of `setupTools` is present in the request */
  setup: string;
  setupTools: readonly string[];
}

export const SURFACE_GUIDES: Readonly<Record<string, SurfaceGuide>> = {
  'nexus-librarian': {
    purpose: 'Cited answers from the user\'s own document libraries (folders of Markdown, text and HTML they set up), searched on their machine: look here before grepping or guessing about their documents.',
    use: [
      ['corpus_answer', 'a question about the user\'s documents (SOPs, notes, project docs, the nexus-cortex docs): returns a cited answer'],
      ['corpus_search', 'find which files and passages cover a topic, or read the raw passages (file, heading, lines)'],
      ['corpus_list', 'which libraries exist and which are searched from this directory; a search that finds nothing may mean a library is out of scope: pass all: true or corpus: "<id>"'],
    ],
    setup: 'To set a library up when the user asks ("set up a library on <folder>"): corpus_add with dry_run: true first, show them the counts, add only after they agree; corpus_scope changes where it is searched from; corpus_refresh re-reads changed files; corpus_remove unregisters it (documents are never touched). These ask the user for approval.',
    setupTools: ['corpus_add', 'corpus_scope', 'corpus_refresh', 'corpus_remove'],
  },
  'nexus-ontology': {
    purpose: 'Numbers and facts from the user\'s own databases, asked in plain language: read-only, answered through reviewed definitions, never guessed.',
    use: [
      ['data_query', 'a figure from the user\'s data (counts, totals, by region or month): quote the result with its query'],
      ['data_describe', 'what can be asked (entities, metrics, dimensions): call it first when unsure of the names'],
      ['data_sql', 'a structured query when you already know the exact metric and dimension names'],
      ['data_propose', 'the answer was unanswerable or partial because the definitions lack a word the user plainly means (a synonym, a spelling of a value, a metric): propose the exact change instead of guessing; nothing changes until a person reviews it (cortex ontology review) — you cannot certify or accept'],
      ['data_proposals', 'what is already waiting for review (look before you propose)'],
    ],
    setup: 'No database connected yet ("connect this database")? data_detect looks for one (it only looks); data_connect connects it read-only (dry_run: true first, show the user, connect only after they agree); data_approve after they reviewed the drafted definitions; data_remove disconnects. Until approved, answers carry unreviewed: tell the user the figures are provisional. Every figure from data_query carries trust (certified, reviewed or draft: the lowest level among the definitions it used) and sources (tables, columns, definitions, revision): say the level when it is draft, and give sources as the citation with the number.',
    setupTools: ['data_detect', 'data_connect', 'data_approve', 'data_remove'],
  },
};

/** The guide lines for one server's announcement group. `nameOf(raw)` = the tool's name as the model sees it (undefined = not in this request: that line is left out). Empty for any other server. */
export function surfaceGuideLines(server: string, nameOf: (raw: string) => string | undefined): string[] {
  const g = SURFACE_GUIDES[server]; if (!g) return [];
  const lines = [g.purpose];
  const use = g.use.map(([raw, when]) => [nameOf(raw), when] as const).filter((x): x is readonly [string, string] => !!x[0]);
  if (use.length) lines.push('When to use:', ...use.map(([n, when]) => `- ${n}: ${when}`));
  if (g.setupTools.some((t) => nameOf(t))) lines.push(g.setup);
  return lines;
}
