/**
 * localRaw (EXPERIMENTAL): raw prompts for the local small models in their trained dialect, plus a
 * per-record digest chain for cache keys. Nothing in the harness calls this yet; the interface may change.
 */
export * from './types.js';
export * as qwen35 from './qwen35.js';
export * as minicpm5 from './minicpm5.js';
export {
  IMAGE_STUB, canonicalJson, getFamilyFormat, leadingSystem, recordStartsTurn, recordToRaw, toRawMessages, toToolDecls,
  type RawOpts,
} from './fromCanonical.js';
export {
  RENDERER_VERSION, lengthPrefixed, nextDigest, renderChain, rootDigest,
  type Chain, type ChainOptions, type ChainPiece,
} from './chain.js';
export { blockView, type BlockView, type BlockViewOptions, type ViewPiece } from './view.js';
