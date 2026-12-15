/**
 * announceStopGuard — the end-of-turn "announce then stop" guard (pure half).
 *
 * The fault: the agent ends its turn with a promise of its own future work ("I will start the retest once I have read the skill")
 * when it could do that work now. Nobody continues a turn that has ended, so nothing happens until an outside event starts another
 * turn. Advisory text in a user file did not stop it; this is the structural guard.
 *
 * The detector is deterministic (no model call). It looks only at the CLOSING part of the final assistant text (the last ~600
 * characters / last 3 sentences) and answers two questions:
 *   announces      — a first-person commitment to FUTURE own work ("I will run", "I'm going to start", "next I'll", "let me now check",
 *                    "my next step is to ...") followed by an action verb;
 *   blockerStated  — the same closing part names what the agent is waiting for and cannot do itself (the user's answer / approval,
 *                    another agent, a scheduled time, a running job or an outside event).
 * The guard acts only on `announces && !blockerStated`, once per turn (the orchestrator owns the counter), and never in a sub-agent
 * (its final message is a report to its parent).
 *
 * Every pattern table below is DATA so it can grow without touching the logic.
 */

export interface AnnounceStopInput {
  /** The final assistant text of the turn (visible text blocks joined). */
  text: string;
  /** Did any tool run in this turn? Weak-verb announcements ("I'll look into it") only count after tools ran. */
  toolsRan: boolean;
  /** Sub-agent turns end as a report to the parent: never announce. */
  subAgent?: boolean;
}

export interface AnnounceStopResult {
  announces: boolean;
  /** The announcing sentences (trimmed, at most 140 chars each), in message order. */
  phrases: string[];
  blockerStated: boolean;
}

/** off | on. Anything else (unset, blank, unknown) = off: the dark control (request bodies identical to a build without the guard). */
export function resolveAnnounceStopGuard(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.CORTEX_ANNOUNCE_STOP_GUARD ?? '').trim().toLowerCase();
  return v === 'on' || v === 'true' || v === '1';
}

// ───────────────────────────── tables (data) ─────────────────────────────

/** Verbs that mean "I will now DO something" in any turn. */
export const STRONG_ACTION_VERBS: ReadonlyArray<string> = [
  'start', 'begin', 'run', 'rerun', 're-run', 'retest', 're-test', 'test', 'execute', 'launch', 'kick', 'trigger', 'restart', 'reboot',
  'build', 'rebuild', 'compile', 'install', 'uninstall', 'reinstall', 'deploy', 'publish', 'release', 'ship', 'push', 'pull', 'merge', 'rebase',
  'commit', 'tag', 'send', 'post', 'mail', 'email', 'message', 'notify', 'ping', 'forward', 'upload', 'download', 'fetch', 'clone', 'copy', 'move',
  'write', 'rewrite', 'create', 'add', 'implement', 'edit', 'modify', 'change', 'update', 'patch', 'fix', 'repair', 'refactor', 'rename', 'delete',
  'remove', 'replace', 'apply', 'generate', 'draft', 'prepare', 'set', 'configure', 'enable', 'disable', 'wire', 'register', 'migrate', 'port',
  'read', 'open', 'load', 'check', 'verify', 'validate', 'confirm', 'inspect', 'grep', 'list', 'scan', 'diff', 'measure', 'benchmark', 'profile',
  'debug', 'reproduce', 'retry', 'try', 'attempt', 'finish', 'complete', 'finalize', 'continue', 'resume', 'proceed', 'do', 'make', 'take', 'go',
  'collect', 'gather', 'grab', 'extract', 'parse', 'import', 'export', 'pick', 'use', 'call', 'query', 'ask', 'schedule', 'queue', 'save', 'store', 'record', 'log', 'capture', 'screenshot', 'click', 'type', 'navigate',
];

/** Verbs that only count once tools ran this turn (in a plain conversational reply they are usually manner-of-speaking). */
export const WEAK_ACTION_VERBS: ReadonlyArray<string> = [
  'look', 'investigate', 'review', 'analyze', 'analyse', 'examine', 'explore', 'search', 'find', 'figure', 'work', 'handle', 'tackle',
  'address', 'follow', 'dig', 'dive', 'review', 'triage', 'sort', 'clean', 'tidy', 'research', 'compare', 'evaluate', 'assess', 'study',
];

/** Words that may sit between the modal and the verb ("I will now start", "I'll then go ahead and run"). */
const FILLERS = '(?:(?:now|then|next|first|also|just|immediately|promptly|soon|shortly|straight\\s+away|right\\s+away|again|finally|afterwards|later|still|actually|really|definitely|certainly|gladly|go\\s+ahead\\s+and|proceed\\s+to|begin\\s+to|start\\s+to|continue\\s+to|need\\s+to|have\\s+to|want\\s+to|plan\\s+to|try\\s+to|attempt\\s+to|be\\s+going\\s+to|be\\s+able\\s+to)[,\\s]+)*';

// "we" is left out of the patterns on purpose: it is ambiguous with the user ("we will see").
const APOS = "['’]";

/** The announcement shapes. Each captures the verb in group 1. All are matched against ONE sentence at a time, case-insensitively. */
export const ANNOUNCE_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'will', re: new RegExp(`\\bI(?:${APOS}ll|\\s+will|\\s+shall)\\s+${FILLERS}([a-z][a-z-]*)`, 'i') },
  { id: 'going-to', re: new RegExp(`\\bI(?:${APOS}m|\\s+am)\\s+(?:now\\s+|just\\s+|then\\s+|next\\s+)*(?:going\\s+to|about\\s+to|gonna)\\s+${FILLERS}([a-z][a-z-]*)`, 'i') },
  { id: 'let-me', re: new RegExp(`\\blet\\s+me\\s+${FILLERS}([a-z][a-z-]*)`, 'i') },
  { id: 'next-step', re: new RegExp(`\\b(?:my|the)\\s+(?:next\\s+)?(?:step|move|plan)\\s+is\\s+(?:for\\s+me\\s+)?to\\s+${FILLERS}([a-z][a-z-]*)`, 'i') },
  { id: 'next-colon', re: new RegExp(`\\bnext\\s*(?:up)?\\s*:\\s*I\\s+(?:will\\s+|${APOS}ll\\s+)?${FILLERS}([a-z][a-z-]*)`, 'i') },
];

/** Verbs after a modal that do NOT announce work (state, manner, speech). Checked before the verb tables. */
const NON_ACTION_NEXT_WORDS: ReadonlySet<string> = new Set([
  'be', 'have', 'not', 'never', 'always', 'keep', 'remain', 'stay', 'say', 'tell', 'mention', 'note', 'admit', 'explain', 'summarize', 'summarise',
  'clarify', 'know', 'see', 'think', 'assume', 'treat', 'consider', 'trust', 'remember', 'forget', 'happily', 'gladly', 'help', 'answer', 'respond',
  'reply', 'describe', 'show', 'give', 'let', 'leave', 'need', 'want', 'like', 'love', 'hope', 'guess', 'bet', 'probably', 'maybe', 'likely',
]);

/** A sentence that is an offer, a question to the user, or a conditional: not a commitment. */
export const NON_COMMITMENT_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'offer-if', re: /\b(?:if|should)\s+(?:you|that|it)\b[^.!?]{0,40}\b(?:want|like|prefer|wish|need|would|d\s+like|ask|say|tell|let\s+me\s+know|approve)\b/i },
  { id: 'offer-if-want', re: /\bif\s+(?:you|that|it)\s*(?:'d|’d|\s+would)?\s*(?:want|like|prefer|wish)\b/i },
  { id: 'offer-can', re: /\b(?:I|we)\s+can\b[^.!?]{0,80}\bif\s+you\b/i },
  { id: 'offer-happy', re: /\b(?:happy|glad|ready)\s+to\b/i },
  { id: 'offer-let-know', re: /\blet\s+me\s+know\b/i },
  { id: 'offer-want-me', re: /\b(?:want|like)\s+me\s+to\b/i },
  { id: 'ask-shall', re: /\b(?:shall|should|may|can|could)\s+I\b/i },
  { id: 'ask-do-you', re: /\b(?:do|would)\s+you\b/i },
  { id: 'cond-start', re: /^\s*(?:if|unless|in\s+case|provided|assuming|suppose)\b/i },
  { id: 'hypothetical', re: /\b(?:would|could)\s+(?:then\s+)?(?:be|need)\b/i },
];

/** What the agent says it is waiting for and cannot do itself. Matched against the whole closing window. */
export const BLOCKER_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'waiting', re: /\b(?:wait(?:ing)?|await(?:ing)?|pending|held\s+up|hold(?:ing)?\s+(?:off|for))\s+(?:for|on|until|upon)\b/i },
  { id: 'blocked', re: /\bblocked\s+(?:on|by|until|pending)\b/i },
  { id: 'cannot-until', re: /\b(?:can(?:'|’)?t|cannot|unable\s+to|won(?:'|’)?t\s+be\s+able\s+to|not\s+able\s+to)\b[^.!?]{0,80}\b(?:until|before|without)\b/i },
  { id: 'needs-go', re: /\b(?:need|needs|needing|require|requires|requiring)\s+(?:your|the\s+(?:user|operator|owner)(?:'|’)?s?|an?|a\s+go|explicit|their|his|her)\s*(?:[a-z-]+\s+){0,2}(?:go|go-ahead|approval|answer|confirmation|decision|input|ok|okay|reply|permission|sign-off|signoff|review|green\s+light|word|say-so|choice|call)\b/i },
  { id: 'your-go', re: /\b(?:your|the\s+(?:user|operator|owner)(?:'|’)?s?)\s+(?:go|go-ahead|approval|answer|confirmation|decision|ok|okay|reply|sign-off|green\s+light|word|call)\b/i },
  { id: 'after-you', re: /\b(?:once|when|after|as\s+soon\s+as|until|unless|if)\s+(?:you|the\s+(?:user|operator|owner)|they)\s+(?:\w+\s+){0,2}(?:approve|confirm|answer|reply|respond|say|give|send|tell|let|ok|okay|sign|agree|decide|choose|pick|authori[sz]e|allow|grant|provide|share|enable)/i },
  { id: 'after-event', re: /\b(?:once|when|as\s+soon\s+as|after|until|while)\s+(?:the|your|that|this|a|an|its|their)\s+(?:[\w'’\-\[\]]+\s+){0,5}?(?:lands?|finish(?:es|ed)?|complet(?:es|ed)|completion|done|arriv(?:es|ed|al)|ready|ends?|ended|returns?|restart(?:s|ed)?|reboot(?:s|ed)?|reports?|repl(?:y|ies|ied)|respon(?:d|ds|se)|approv(?:es|ed|al)|confirm(?:s|ed|ation)|answers?|merges?|merged|deploys?|deployed|builds?|built|succeeds?|passes|goes\s+through|comes\s+back|comes\s+up|is\s+up|is\s+back|starts?|begins?|runs?|exits?|stops?|fires?|ticks?|wakes?)\b/i },
  { id: 'schedule-time', re: /\b(?:at\s+(?:the\s+)?next\s+(?:scheduled\s+)?(?:run|tick|poll|cycle|check|turn|wake)|(?:in|after)\s+\d+\s*(?:s|sec|seconds?|m|min|minutes?|h|hrs?|hours?)\b|at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|tomorrow|tonight|next\s+(?:run|tick|poll|cycle|turn|session|wake)|scheduled\s+(?:run|for|job|time|turn))\b/i },
  { id: 'other-party', re: /\b(?:another|the\s+other|a\s+different|a\s+peer|the\s+peer)\s+(?:agent|session|machine|team|person|reviewer|owner|operator|user)\b|\b(?:the\s+)?(?:operator|owner|user)\s+(?:has|must|needs?|will|to)\b/i },
  { id: 'running-job', re: /\b(?:background\s+(?:job|task|process|run)|running\s+(?:job|build|deploy|install|test\s+run|task|process)|(?:job|build|deploy(?:ment)?|install(?:ation)?|download|upload|restart|pipeline|CI|migration|training|run)\s+(?:is\s+|are\s+|has\s+|have\s+)?(?:still\s+)?(?:running|in\s+progress|underway|queued|pending|ongoing))\b/i },
  { id: 'outside-event', re: /\b(?:until|once|when|as\s+soon\s+as)\s+(?:it|that|this|they|he|she|there)\s+(?:is|are|has|have|gets?|comes?|lands?|finish(?:es)?|complet(?:es)?|arrives?|returns?)\b/i },
];

// ───────────────────────────── text handling ─────────────────────────────

const CLOSING_CHARS = 600;
const CLOSING_SENTENCES = 3;
const PHRASE_MAX = 140;

/** Remove what is not the agent's own voice: fenced code, inline code, blockquotes, and double-quoted / curly-quoted text. */
export function stripNonVoice(text: string): string {
  let t = text.replace(/\r\n/g, '\n');
  t = t.replace(/```[\s\S]*?(?:```|$)/g, ' ');
  t = t.replace(/~~~[\s\S]*?(?:~~~|$)/g, ' ');
  t = t.replace(/`[^`\n]*`/g, ' ');
  t = t.replace(/^\s*>.*$/gm, ' ');
  t = t.replace(/"[^"\n]{0,400}"/g, ' ');
  t = t.replace(/“[^”\n]{0,400}”/g, ' ');
  t = t.replace(/«[^»\n]{0,400}»/g, ' ');
  // markdown decoration that would hide a sentence start
  t = t.replace(/^\s{0,3}#{1,6}\s+/gm, '').replace(/^\s*(?:[-*+•]|\d{1,3}[.)])\s+/gm, '').replace(/\*\*|__/g, '');
  return t;
}

/** Split into sentences; a newline always ends one. Abbreviations like "e.g." and dotted file names do not split. */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (!l) continue;
    const parts = l.split(/(?<=[.!?])\s+(?=[A-Z\[(*\d‘'])/);
    for (const p of parts) {
      const s = p.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

/** The closing window: the last CLOSING_SENTENCES sentences, restricted to the last CLOSING_CHARS characters of the voiced text. */
export function closingWindow(text: string): string[] {
  const voiced = stripNonVoice(text).trim();
  if (!voiced) return [];
  const tail = voiced.length > CLOSING_CHARS ? voiced.slice(voiced.length - CLOSING_CHARS) : voiced;
  const sentences = splitSentences(tail);
  // a window that starts mid-sentence is fine: the cut sentence is still the closing part's
  return sentences.slice(-CLOSING_SENTENCES);
}

function clip(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > PHRASE_MAX ? `${one.slice(0, PHRASE_MAX - 1)}…` : one;
}

function announcingVerb(sentence: string, toolsRan: boolean): boolean {
  if (NON_COMMITMENT_PATTERNS.some((p) => p.re.test(sentence))) return false;
  const strong = new Set(STRONG_ACTION_VERBS);
  const weak = new Set(WEAK_ACTION_VERBS);
  for (const p of ANNOUNCE_PATTERNS) {
    // every occurrence in the sentence ("I will be waiting for the build, then I will push")
    for (const m of sentence.matchAll(new RegExp(p.re.source, 'gi'))) {
      const verb = (m[1] ?? '').toLowerCase();
      if (!verb || NON_ACTION_NEXT_WORDS.has(verb)) continue;
      if (strong.has(verb)) return true;
      if (weak.has(verb) && toolsRan) return true;
    }
  }
  return false;
}

/** The detector. Pure; no model call. */
export function detectAnnounceStop(input: AnnounceStopInput): AnnounceStopResult {
  const none: AnnounceStopResult = { announces: false, phrases: [], blockerStated: false };
  if (input.subAgent) return none;
  const text = input.text ?? '';
  if (text.trim().length < 12) return none;
  const window = closingWindow(text);
  if (window.length === 0) return none;

  const phrases = window.filter((s) => !/\?\s*$/.test(s) && announcingVerb(s, input.toolsRan)).map(clip);
  if (phrases.length === 0) return none;

  const lastIsQuestion = /\?\s*$/.test(window[window.length - 1]!);
  const joined = window.join(' ');
  const blockerStated = lastIsQuestion || BLOCKER_PATTERNS.some((p) => p.re.test(joined));
  return { announces: true, phrases, blockerStated };
}

/** The one correction injected when the guard fires. `phrase` is the first announcing sentence. */
export function buildAnnounceStopReminder(phrase: string): string {
  return (
    `<system-reminder>You ended your message by saying you will do something («${phrase}»). ` +
    'A turn that ends is not continued by anyone: do that work now in this turn. ' +
    'If you cannot, say exactly what you are waiting for and who or what provides it, then end.</system-reminder>'
  );
}

export type AnnounceStopAction = 'none' | 'fire' | 'let-through';

export interface AnnounceStopDecision {
  action: AnnounceStopAction;
  phrase: string;
  phrases: string[];
  blockerStated: boolean;
  reminder: string | null;
}

/**
 * One call for both turn loops: lever + sub-agent + once-per-turn bookkeeping around the detector.
 *   none        — nothing to do (lever off, sub-agent, nothing announced, or a blocker is stated)
 *   fire        — inject `reminder` and continue the turn (the caller marks its once-per-turn flag)
 *   let-through — an announcement with no stated blocker, but the guard already fired this turn: the turn ends; the caller logs it
 */
export function decideAnnounceStop(opts: {
  env?: NodeJS.ProcessEnv;
  text: string;
  toolsRan: boolean;
  subAgent: boolean;
  alreadyFiredThisTurn: boolean;
}): AnnounceStopDecision {
  const env = opts.env ?? process.env;
  const off: AnnounceStopDecision = { action: 'none', phrase: '', phrases: [], blockerStated: false, reminder: null };
  if (!resolveAnnounceStopGuard(env) || opts.subAgent) return off;
  const r = detectAnnounceStop({ text: opts.text, toolsRan: opts.toolsRan, subAgent: false });
  if (!r.announces) return off;
  const phrase = r.phrases[0] ?? '';
  if (r.blockerStated) return { ...off, phrase, phrases: r.phrases, blockerStated: true };
  if (opts.alreadyFiredThisTurn) return { action: 'let-through', phrase, phrases: r.phrases, blockerStated: false, reminder: null };
  return { action: 'fire', phrase, phrases: r.phrases, blockerStated: false, reminder: buildAnnounceStopReminder(phrase) };
}
