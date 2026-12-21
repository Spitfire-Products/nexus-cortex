/**
 * chain - a canonical history rendered as a raw prompt, split at record boundaries, with a running
 * digest per record. A state store (a saved model state per prefix) keys on these digests; no model
 * is needed to compute them.
 *
 * Definition (so another implementation can compute the same values):
 *
 *   LP(x)      = the byte length of x as an unsigned 64-bit big-endian integer (8 bytes), then the bytes
 *                of x. Strings are UTF-8.
 *   toolSetHash = lowercase hex of SHA-256(UTF-8 bytes of the exact tool block); for no tools the
 *                tool block is the empty string.
 *   headHash   = lowercase hex of SHA-256(UTF-8 bytes of the head), where the head is everything
 *                rendered before the first record: the start token (if the family has one) and the
 *                system message (which carries the tool block).
 *   K_0        = SHA-256( LP("localraw-chain") || LP(family) || LP(rendererVersion)
 *                          || LP(toolSetHash) || LP(headHash) )
 *   K_i        = SHA-256( K_{i-1} (the 32 raw bytes) || LP(bytes of piece i) )
 *
 * Digests are exposed as lowercase hex. `piece i` is the exact text the i-th record rendered to (it
 * can be empty when a record renders to nothing; it still has a digest). The full prompt is
 * `prefix + generationSuffix`; the suffix (the assistant opener and the think / no-think opener) is
 * appended last and is part of no digest.
 *
 * `start` and `end` are offsets into `prefix` in UTF-16 code units (JavaScript string offsets);
 * `byteLength` is the UTF-8 length of the piece, for implementations that count bytes.
 *
 * Prefix stability: the prompt of the first k records is a byte prefix of the prompt of all records,
 * and the first k digests are equal, because every record's text depends only on that record and the
 * static options (see fromCanonical).
 */
import { createHash } from 'node:crypto';
import type { CanonicalMessage } from '../FormatAdapter.interface.js';
import { getFamilyFormat, leadingSystem, recordStartsTurn, recordToRaw, type RawOpts } from './fromCanonical.js';
import type { RawFamily, RawMsg, ToolDecl } from './types.js';

/** Bump when a rendering rule changes; it is bound into K_0, so every older state key stops matching. */
export const RENDERER_VERSION = 'localraw/1';

const CHAIN_TAG = 'localraw-chain';

export interface ChainOptions {
  /** Static system text (written as the leading system message). */
  system?: string;
  /** Keep thinking blocks in the history (default false). */
  includeThinking?: boolean;
  /** Only the generation suffix depends on this (default false: no-think). */
  think?: boolean;
  /** Render only records from this index on (a view that dropped older records; see `blockView`). */
  firstKeptRecord?: number;
  /** Override of RENDERER_VERSION (for tests that prove the version is bound into the key). */
  rendererVersion?: string;
}

export interface ChainPiece {
  recordIndex: number;
  start: number;
  end: number;
  byteLength: number;
  /** Whether the record opens a turn (a user-side record with text). `blockView` cuts only at these. */
  startsTurn: boolean;
  /** K_i as lowercase hex. */
  digest: string;
}

export interface Chain {
  family: RawFamily;
  rendererVersion: string;
  /** Everything before the first record (start token and system message with the tool block). */
  head: string;
  toolBlock: string;
  toolSetHash: string;
  /** K_0 as lowercase hex. */
  root: string;
  /** head + every piece. */
  prefix: string;
  pieces: ChainPiece[];
  /** Assistant opener plus think / no-think opener: appended last, in no digest. */
  generationSuffix: string;
}

function sha256(...bufs: Buffer[]): Buffer {
  const h = createHash('sha256');
  for (const b of bufs) h.update(b);
  return h.digest();
}

/** LP(x): 8-byte big-endian length, then the bytes. */
export function lengthPrefixed(bytes: Buffer): Buffer {
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(bytes.length));
  return Buffer.concat([len, bytes]);
}

const utf8 = (s: string) => Buffer.from(s, 'utf8');
const hex = (b: Buffer) => b.toString('hex');

/** K_0 from its parts (exported so a store or another implementation can be checked against it). */
export function rootDigest(family: RawFamily, rendererVersion: string, toolSetHash: string, headHash: string): Buffer {
  return sha256(
    lengthPrefixed(utf8(CHAIN_TAG)), lengthPrefixed(utf8(family)), lengthPrefixed(utf8(rendererVersion)),
    lengthPrefixed(utf8(toolSetHash)), lengthPrefixed(utf8(headHash)),
  );
}

/** K_i from K_{i-1} (raw 32 bytes) and the piece text. */
export function nextDigest(prev: Buffer, piece: string): Buffer {
  return sha256(prev, lengthPrefixed(utf8(piece)));
}

export function renderChain(
  family: RawFamily,
  canonical: CanonicalMessage[],
  tools: ToolDecl[] | null,
  opts: ChainOptions = {},
): Chain {
  const fam = getFamilyFormat(family);
  const version = opts.rendererVersion ?? RENDERER_VERSION;
  const rawOpts: RawOpts = { family, system: opts.system, hasTools: !!tools?.length, includeThinking: opts.includeThinking };
  const lead = leadingSystem(rawOpts);
  const first = Math.max(0, opts.firstKeptRecord ?? 0);

  const messages: RawMsg[] = [...lead];
  const counts: number[] = [];
  for (let i = first; i < canonical.length; i++) {
    const raws = recordToRaw(canonical[i]!, rawOpts);
    counts.push(raws.length);
    messages.push(...raws);
  }
  const parts = fam.renderParts(messages, tools, { think: opts.think ?? false });

  let seg = 0;
  let head = parts.head;
  if (lead.length) head += parts.segments[seg++]!;

  const toolSetHash = hex(sha256(utf8(parts.toolBlock)));
  const root = rootDigest(family, version, toolSetHash, hex(sha256(utf8(head))));

  const pieces: ChainPiece[] = [];
  let prev = root;
  let offset = head.length;
  let prefix = head;
  for (let n = 0; n < counts.length; n++) {
    const text = parts.segments.slice(seg, seg + counts[n]!).join('');
    seg += counts[n]!;
    prev = nextDigest(prev, text);
    pieces.push({
      recordIndex: first + n,
      start: offset,
      end: offset + text.length,
      byteLength: Buffer.byteLength(text, 'utf8'),
      startsTurn: recordStartsTurn(canonical[first + n]!),
      digest: hex(prev),
    });
    offset += text.length;
    prefix += text;
  }

  return {
    family, rendererVersion: version, head, toolBlock: parts.toolBlock, toolSetHash, root: hex(root),
    prefix, pieces, generationSuffix: parts.suffix,
  };
}
