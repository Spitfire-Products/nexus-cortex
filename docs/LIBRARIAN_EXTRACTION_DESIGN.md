# @nexus-cortex/librarian 0.2 — document extraction layer (design, 2026-12-12)

Status: design only; nothing in `packages/librarian` was changed. Scope: read Word, Excel and PDF files (including scans) locally and cite them by page, heading path or sheet and cell range. A first field corpus of about 300 Office/PDF files
(295 files, 156 MB: 191 .docx, 85 .pdf, 11 .xlsx, a few others) is the driving case; version 0.1.x indexes none of it.

> **Field requirement added after the first real corpus was measured (2026-12-11):** a first field corpus of 282 Office/PDF documents indexed to **zero** passages in 0.1.0 and the dry run reported "skipped: 0" (unsupported types must be counted and named). 20 of its 85 PDFs (23.5%) have no text layer, and that scans folder is largely **handwritten notes and hand-drawn diagrams** (procedure-template sketches), plus an official equipment list. Printed-text OCR is therefore NOT sufficient as the Tier-2 default for such corpora: the OCR bake-off must include a handwriting set and a diagram set, the handwriting-capable vision-document model path must be a first-class, local-capable option (not only "hard pages"), every handwritten page keeps its page image as the citable source with the transcription marked machine-read / unverified, and diagrams are indexed by a generated description plus any labels read from them — never presented as exact text.
>
> **First measurement on that corpus (2026-12-12, counts only):** the scans are 42 PDFs / 440 pages; 16 files (331 pages) have no text layer. Of those 331 pages: 36% blank, ~46% handwritten text, ~10% mixed handwriting with sketches / tables / printed forms with handwritten overlay, ~6% printed, ~2% diagram only; ~11 pages rotated, some with sticky notes, strike-throughs and over-writing. Tesseract 5.5 (psm 6, 110 dpi) against model-read reference transcriptions: printed page 0.98 character / 0.94 word agreement; printed page with handwritten overlay 0.71 / 0.50 (printed words recovered, handwriting missed); handwritten pages 0.17–0.36 character and 0.02–0.06 word agreement. **Conclusions adopted:** (1) blank-page detection by ink fraction runs before any OCR (a third of scan pages cost nothing); (2) orientation detection is required; (3) a classical OCR engine is the right tool only for printed pages and the printed part of mixed pages; (4) handwriting and hand-drawn diagrams need the vision-document-model path, so that path must exist in the first OCR release (local endpoint or the user's configured model), with per-page class routing printed → classical OCR, handwritten / mixed / diagram → vision model, and a "not transcribed (handwriting; no vision model configured)" count when none is available — never a silent gap.

## Executive summary

1. The librarian's scanner and chunker are text-only (`.md .mdx .txt .rst .adoc .html .htm`), so a Word/Excel/PDF corpus indexes to zero passages today.
2. 0.2 adds an `Extractor` layer: file in, normalized document out (ordered blocks: text, heading level, page, table, anchor), cached by content hash, isolated from BM25, sgrep and the answer code.
3. Tier 0 (0.2.0) is pure JavaScript, permissive-licence, no native install: DOCX with mammoth (BSD-2), XLSX with a thin reader on fflate + fast-xml-parser (MIT), text-layer PDF with unpdf / pdf.js (MIT / Apache-2.0).
4. Tier 2 (0.2.1) OCRs only pages with no text layer: pdfium WASM + tesseract.js 7 (Apache-2.0) on a laptop CPU; high accuracy through a local or hosted PaddleOCR-VL-1.5 (0.9B, Apache-2.0 code and weights, 94.5 on OmniDocBench v1.5 per its card) behind an OpenAI-compatible endpoint.
5. Tier 1 uses tools the user installed (poppler `pdftotext -layout`, MuPDF, `pdf2htmlEX`, `tesseract`, LibreOffice), detected at runtime and run only as separate processes; GPL/AGPL code is never bundled.
6. "Vision compression" (DeepSeek-OCR) renders text as images to save LLM tokens; it is lossy (about 97% precision under 10x, about 60% at 20x) and has no page anchors, so it is not an indexing format; as an OCR model it is usable, as a compression idea it belongs to answer time.
7. Tier 3 (0.3, OFF by default, never for sensitive corpora) sends hard pages as images to the user's configured endpoint; estimated 1 to 13 USD per 1,000 pages by model (image-token counts are assumptions).
8. Citations gain a `loc`: PDF page, DOCX heading path (+ page hint when the file carries one), XLSX sheet and cell range; line ranges still index the cached extracted text.
9. The pdf2html / html2pdf route and the docx/xlsx/pptx skills stay skills that CALL the librarian (page view, export of an answer to PDF/Word); only extraction belongs in the package.
10. Licence red flags (bundling would break the commercial option): PyMuPDF/MuPDF (AGPL), pdf2htmlEX/poppler (GPL), Marker and Surya weights (OpenRAIL-M, 5M USD threshold), MinerU2.5 weights (AGPL card).

Addendum after reviewing an earlier, no-OCR processing method for a ~3,000-file set: section 2A (what to keep, chunker comparison, extraction-time normaliser), 3.5a (concrete Tier 2 recipe for 4 cores / 8 GB) and 4.2 (measurement plan on a real mixed corpus). These extend the file past its first 45 KB target.

---

## 1. What we have today (map)

All paths are relative to the repository checkout. "verified" means read this session.

### 1.1 The pdf-documents skill and the PDF tooling it relies on

- Skill: `omniclaude-v4/.cortex/skills/pdf-documents/SKILL.md` (v2.0.0, ten spoke files in `sections/`; copies exist in the team skill store and the workspace `.agents/skills/`). Its model: "HTML is the translation layer". WRITE = semantic HTML + print CSS to PDF with `html2pdf` (headless Chrome wrapper) or `chromium --print-to-pdf`. READ = `pdf2html` (Python around PyMuPDF) and `pdf2htmlEX` for the lossless route (`sections/10-reading-pdfs.md:14-19,44-60`: HTML plus JSON manifest, headings guessed from font size, `find_tables()`, `--text/--pages/--images`, `--lossless` = `pdf2htmlEX`).
- Installed in the browser sandbox image `nexus-terminal/workers/nexus-browser-sandbox/Dockerfile`: `pip3 install pymupdf pdfplumber beautifulsoup4` (line 68), poppler-utils and a pdf2htmlEX 0.18.8.rc1 `.deb` (lines 70-80), `pdf2html` and `html2pdf` in `/usr/local/bin` (lines 85-86). Licences: PyMuPDF AGPL-3.0 or commercial, pdf2htmlEX GPLv3+, poppler GPL-2, pdfplumber MIT, weasyprint BSD. They run in our own hosted sandbox; none may be bundled into the librarian (section 1.5).
- "Write HTML, print to PDF": memory note `cortex-pdf-delivery-proven` (headless Chrome `--print-to-pdf`, then base64 and `cortex_write_binary`; a 500 KB PDF costs about 170K output tokens, so HTML is preferred for large documents).
- Hosted browser MCP recipes `pdf-reading` and `pdf-form-fill`: `nexus-terminal/workers/nexus-browser/src/skills-content.ts` (topics 51-57; `pdf-reading` 542-680; `pdf-form-fill` from 683). Engines: `pdf2html` (PyMuPDF), `pdf2htmlEX` (`--lossless`), pdfplumber (tables), PyMuPDF widgets (forms).
- On this development machine only `pdftotext` and `chromium` are on PATH (no `tesseract`, `mutool`, `soffice`, `pandoc`, `pdf2htmlEX`, PyMuPDF), so Tier 1 tools cannot be assumed on a user's machine.

### 1.2 Our Word / Excel / PowerPoint skills

Found in `omniclaude-v4/.cortex/skills/{docx,xlsx,pptx}/SKILL.md` (verified; none exists in the team skill store or workspace `.claude/skills`). All read and write through Python: docx = python-docx 1.2.0 (MIT) and docxtpl 0.20.2 (LGPL-2.1-only), pandoc (GPL-2.0), LibreOffice for docx-to-PDF; xlsx = pandas 3.1.2 (BSD-3) and openpyxl 3.1.5 (MIT), LibreOffice recalculation, xlrd (BSD) for `.xls`; pptx = python-pptx 1.0.2 (MIT). Licences from PyPI metadata. None is a Node library or wired to the librarian. Their stated traps carry over (3.5): openpyxl `data_only=True` returns cached values, `None` if no application ever saved the file; DOCX fields (TOC, page numbers) are not evaluated; tracked changes are poorly supported; legacy `.xls` needs conversion.

### 1.3 The librarian today (verified)

- `packages/librarian/package.json`: v0.1.1, `engines.node >=20`, licence `(AGPL-3.0-only OR LicenseRef-Spitfire-Commercial)`, no runtime dependencies.
- Scanner `src/scan.ts`: `MAX_FILE_BYTES` 2,000,000 (line 10), `MAX_CANDIDATE_FILES` 5,000 and `MAX_CANDIDATE_BYTES` 200 MB (lines 12-13); default types text/Markdown/HTML only (line 21); secret-looking basenames skipped (24-28); a file over 2 MB is dropped as `tooLarge` (182); symlinks never followed (172). The 156 MB corpus sits at 78% of the 200 MB cap, and its larger PDFs probably exceed the 2 MB per-file cap (unverified).
- Chunker `src/chunk.ts`: `Chunk { id, file, heading, start, end, text }` (line 4), at most 1,200 characters (6), split on Markdown `#` headings or HTML `<h1-6>` mapped to `#` (7-14); `start`/`end` are line numbers in the text the chunker saw.
- Index `src/store.ts`: `index.json` per corpus (shape at line 11); a file is re-chunked when `(mtime, size)` change (56-57; corpus signature line 50); files are read with `readFileSync(f,'utf8')` (58). The build is a synchronous generator driven inside the search path (`buildSteps` 45; `buildIndexAsync` yields every ~20 ms, 77), so extracting 300 binary files on a first search is unacceptable; extraction must be its own phase (3.4).
- Retrieval `src/retrieve.ts`: BM25 fused with sgrep by reciprocal-rank fusion; sgrep runs per corpus folder over files on disk (46) and each semantic hit maps to a chunk by file and line range (49). sgrep cannot see inside a .docx or .pdf, so the semantic leg needs a mirror directory of extracted text.
- Citations as shown today: `[n] rel › heading:start-end` (`cli.ts:67`), `lines: "start-end"` (`ops.ts:20`), sources `{n, rel, heading, start, end}` (`answer.ts:8-9`), tool text "file, heading, line range, score" (`mcp.ts:48`); `Hit` at `retrieve.ts:25`.
- `searchWorker.ts` / `workerClient.ts` run search and answer off the host event loop with inline fallback. Spec `docs/LIBRARIAN_PACKAGE_SPEC.md`: phase 3 lists "PDF/docx extractors (optional deps)" (line 47); the Open list ends with "PDF extraction library choice (licence check)" (50); index "incremental by (mtime,size) ... nothing leaves the machine" (29-31); package independent of harness core (34).

### 1.4 The vision path in the harness (verified)

- `ReadImage` is a core tool (`packages/core/src/tools/registries/BaseToolRegistry.ts:123`) that hands an image to a vision helper model; its description states "Unsupported formats (BMP/TIFF/PDF): convert first ... then ReadImage" (line 130). So a PDF page must be rasterized before any vision call.
- The helper model is `VISION_HELPER_MODEL` (schema `packages/core/src/config/SettingsSchema.ts:728`, default `deepseek-flash`). A per-turn cap on hand-offs exists (SettingsSchema.ts:2220, `VISION_HANDOFF_MAX`, 8 per turn in the master env). That cap bounds an agent's runaway reads and is the wrong control for a batch indexer.
- Vision capability in model cards: `vision: true` appears only on four DeepSeek cards (`models/cards/deepseek/deepseek-flash.ts:42` and three siblings); other families mention image input only in comments (`openai/gpt-6-luna.ts:9`, `google/gemini-3-5-flash-lite.ts:11`). "Which models see images" is therefore not machine-readable for Anthropic, Google, OpenAI or xAI cards; Tier 3 config names the model explicitly (a gap to record, not a blocker).
- DeepSeek card limits (`deepseek-flash.ts:36-42`): images in user messages only, auto-resized to about 800x800, 384 tokens per image, 600 images per request. Prices per million tokens in/out: deepseek-flash 0.15/0.6 (`:49-50`); gemini-3.5-flash-lite 0.30/2.50 (`google/gemini-3-5-flash-lite.ts:24-26`); claude-sonnet-5.5 2.0/10.0 (`anthropic/claude-sonnet-5-5.ts:32-34`); gpt-6-luna 0.10/0.50 (`openai/gpt-6-luna.ts:31-33`).

### 1.5 Licence rule applied throughout

The package is AGPL-3.0-only OR a commercial licence sold per install, so a dependency must work under both:

- MIT, Apache-2.0, BSD, ISC, MPL-2.0: safe to bundle or depend on.
- GPL / AGPL / LGPL code: never bundled or imported. It may be run ONLY as a separate, user-installed executable found on PATH (Tier 1) that talks through files or pipes, installed by the user. This is the usual reading of "aggregate" use, not legal advice; counsel should confirm (unverified).
- Model weights count: OpenRAIL-M "free below a revenue threshold" and non-commercial licences are not permissive.
- Dual-licensed JS packages are used under their permissive side (jszip: we elect MIT).

---

## 2. Research findings

Fetched this session unless marked. npm numbers are from the registry JSON (`registry.npmjs.org/<pkg>`), licences and dates from the GitHub API or Hugging Face API. "Unpacked" = npm `dist.unpackedSize`.

### 2.1 Text-layer PDF extraction (JavaScript)

| Candidate | Licence | Last release | Unpacked | Notes |
|---|---|---|---|---|
| pdfjs-dist (pdf.js) | Apache-2.0 | 6.5.438, 2026-11-01 | 37.6 MB | The engine under the others; `engines.node >=22.13.0 \|\| >=24`; text items carry positions, so lines and columns can be rebuilt. |
| unpdf | MIT | 3.0.0, 2026-12-07 | 2.5 MB | Serverless pdf.js build; per-page text, "spot scanned pages" helper; README says Node 24+ (its `engines` is empty, real floor unverified). |
| pdf-parse | Apache-2.0 | 2.4.5, 2025-10-20 | 21 MB | Thin pdf.js wrapper needing `@napi-rs/canvas`; adds nothing over unpdf. |
| @hyzyla/pdfium | MIT (PDFium itself BSD-3/Apache-2.0, unverified) | 3.0.1, 2026-12-03 | 14 MB | PDFium as WASM; renders pages to bitmaps with no native canvas; Node >=22. The OCR rasterizer. |
| mupdf (MuPDF.js) | AGPL-3.0-or-later (README badge "AGPL \| Commercial") | 1.28.6, 2026-11-09 | 14 MB | Excellent engine, but we hold no Artifex commercial licence. Not bundled. |

pdf.js is the only permissive maintained text layer: use `unpdf`, or `pdfjs-dist` if the Node floor bites; raising `engines.node` to `>=22` (the harness already runs there) is the simplest fix.

### 2.2 Layout and structure-preserving conversion

| Tool | Code licence | Weights licence | Last activity | Fit |
|---|---|---|---|---|
| pdf2htmlEX | GPLv3+ (README) | none | original repo archived (push 2023-06); fork pushed 2025-07 | Layout-faithful HTML view; text is absolutely positioned, poor for indexing. Tier 1 / skill only. |
| poppler `pdftotext -layout`, `pdftohtml -xml` | GPL-2.0 | none | active | Best cheap Tier 1 text with columns and boxes. Separate process only. |
| MuPDF `mutool`, PyMuPDF | AGPL-3.0 (PyMuPDF: or commercial) | none | pushed 2026-12-11 | Tier 1 / sandbox sidecar only; what `pdf2html` uses today. |
| Docling | MIT | Granite-Docling Apache-2.0; layout models not checked | pushed 2026-12-12 | Strong structure and Markdown/JSON export; Python + torch, GB-scale install. Optional sidecar. |
| Marker | Apache-2.0 | modified OpenRAIL-M: "free for research, personal use, and startups under $5M funding/revenue" (README) | pushed 2026-12-11 | Weights licence blocks recommending it to commercial customers. |
| Surya | Apache-2.0 | same OpenRAIL-M terms; its `surya_layout` card says CC-BY-NC-SA-4.0 | pushed 2026-12-11 | Same. |
| MinerU | Apache-2.0 plus extra terms (attribution for online services; licence above 100M MAU or 20M USD monthly revenue) | MinerU2.5-1.2B card says AGPL-3.0 | pushed 2026-12-12 | Extra terms tolerable, AGPL weights not, until clarified. |
| unstructured | Apache-2.0 | n/a | pushed 2026-12-12 | Wide format coverage but quality comes from the engines behind it; heavy. Not used. |

No layout engine is both permissive and light. The built-in tier gets reading order from pdf.js text positions; layout fidelity is a Tier 1 / Tier 3 / skill concern.

### 2.3 DOCX to HTML / Markdown

| Candidate | Licence | Last release | Unpacked | Notes |
|---|---|---|---|---|
| mammoth.js | BSD-2-Clause | 1.13.1, 2026-12-05 | 1.7 MB | Semantic HTML (headings from "Heading N" styles, lists, tables, footnotes); deps lop, jszip, argparse, base64-js, underscore, xmlbuilder. Drops page breaks and layout; reports unmapped styles. |
| pandoc | GPL-2.0 (GitHub API) | active | binary | High quality; external process only (our docx skill names it). |
| LibreOffice headless | MPL-2.0 (unverified, from memory) | n/a | binary | Converts legacy `.doc` and gives DOCX page numbers via PDF. External only. |

Page numbers: a .docx stores no pages, but Word writes `<w:lastRenderedPageBreak/>` and `<w:br w:type="page"/>` at last save, a usable hint (unverified how consistently the field corpus carries them). Mammoth ignores them, so the DOCX extractor must read `word/document.xml` itself for page hints or run a light second pass; if a hint is absent the citation falls back to heading path only.

### 2.4 XLSX to tables

| Candidate | Licence | Last release | Unpacked | Notes |
|---|---|---|---|---|
| SheetJS `xlsx` on npm | Apache-2.0 | 0.18.5, 2022-03-24 (npm copy is frozen) | 7.5 MB | Maintained builds are only on cdn.sheetjs.com (docs.sheetjs.com). npm 0.18.5 has two advisories (OSV: GHSA-4r6h-8v6p-xvw6 prototype pollution, GHSA-5pgg-2g8v-p4x9 ReDoS). Do not depend on it. |
| read-excel-file | MIT | 9.3.26, 2026-12-11 | 2.8 MB | Maintained, small, row-oriented; no cell addresses. |
| fflate + fast-xml-parser (own reader) | MIT + MIT | 0.8.4 (2026-12-07), 5.12.1 | 0.8 MB + 1.3 MB | Reading `workbook.xml`, `sharedStrings.xml` and `worksheets/sheetN.xml` with cell addresses and cached values is about 300 lines (estimate); full control of caps and zip guards. Recommended. |

Legacy `.xls` / `.doc` / `.ppt` (OLE2) are out of scope for Tier 0; they are counted as skipped with the reason "legacy binary format, convert with LibreOffice" and offered to Tier 1 if `soffice` exists.

### 2.5 OCR engines

| Engine | Licence (code / weights) | Last release | Size | Runtime | Notes |
|---|---|---|---|---|---|
| tesseract.js 7.0.0 | Apache-2.0 | 2025-12-15 (repo pushed 2026-05-17) | 1.4 MB + core 30.6 MB unpacked; `eng` fast model 4.1 MB raw (2.0 MB gzipped) | WASM in Node, no native install, worker pool | Printed text, 100+ languages; weak on handwriting, skew, stamps, tables (text only, no table structure). By default it downloads language data from a CDN: set `langPath` to a bundled/local directory to stay offline. |
| Tesseract 5 CLI | Apache-2.0 | repo pushed 2026-12-10 | ~ native | binary on PATH | Tier 1: faster than WASM; permissive. |
| PaddleOCR PP-OCRv5 / v6 (det + rec) | Apache-2.0 | repo pushed 2026-12-03; README announces PP-OCRv6 ("5.2x CPU inference speedup", "+4.6% detection, +5.1% recognition vs v5") | small (size unverified) | Paddle, or ONNX | Best accuracy per CPU-second among classic pipelines; handles skew and photos better than Tesseract (claim from vendor README, not measured by us). |
| RapidOCR | Apache-2.0 | pushed 2026-12-11 | models from PaddleOCR | ONNX Runtime (CPU/GPU/OpenVINO/MNN) | PP-OCR as ONNX, multi-language ports. |
| @gutenye/ocr-node | MIT | 1.4.9, 2026-09-19; models package 1.4.2 (MIT, 16 MB) | needs `onnxruntime-node` (MIT, 307 MB unpacked, all platforms) and `sharp` (Apache-2.0) | Node, PP-OCRv4/v5 ONNX | Node path to PP-OCR without Python; opt-in extra, not Tier 0. |

### 2.6 Document vision-language and "vision compression" models (2025 to 2026)

| Model | Code / weights | Size | Hardware | Reported accuracy | Output / invocation |
|---|---|---|---|---|---|
| PaddleOCR-VL-1.5 (successor of PaddleOCR-VL, Oct 2025; the PaddleOCR README now lists "PaddleOCR-VL-1.8") | Apache-2.0 / Apache-2.0 | 0.96B | GPU for throughput; CPU possible, slow (unmeasured) | 94.5% OmniDocBench v1.5; "Real5" robustness set (scan, skew, warp, photo); seal recognition (card) | Markdown + JSON, layout stage (PP-DocLayoutV2) then 0.9B recognizer; tables, formulas, charts; 109 languages; transformers, vLLM, PaddleOCR server |
| DeepSeek-OCR (arXiv 2510.18234) | MIT / MIT | 3.34B (MoE, about 570M active) | NVIDIA GPU; paper: 200k+ pages/day on one A100-40G | 97% decoding precision under 10x compression, about 60% at 20x; beats GOT-OCR2.0 with 100 vision tokens/page on OmniDocBench | Markdown with grounding boxes; vLLM, transformers |
| DeepSeek-OCR 2 (arXiv 2601.20552) | Apache-2.0 / Apache-2.0 | 3.39B | GPU | no figures retrieved | Markdown; reordered visual tokens |
| Granite-Docling-258M | Apache-2.0 / Apache-2.0 | 258M | CPU-feasible (MLX, ONNX; speed unmeasured) | none retrieved; card points to v2 500M successors | DocTags to Markdown/HTML via `docling-core` (MIT); Docling pipeline |
| dots.ocr | MIT / MIT | 1.7B LLM base | GPU | "SOTA" text/table/reading order on OmniDocBench per card (numbers not retrieved) | layout JSON + text; vLLM, transformers |
| olmOCR-2-7B-1025 | Apache-2.0 / Apache-2.0 | 8.29B (FP8 recommended) | GPU (vLLM) | 82.3 +/- 1.1 olmOCR-bench (card) | clean Markdown per page; built for millions of PDFs |

Marker "fast" (README: 78.6 at 23.6 pages/s, about 29 MB ONNX, CPU), GOT-OCR 2.0 (0.72B, Apache-2.0), Nanonets-OCR2-3B (no licence field) and MinerU2.5-1.2B (AGPL card) were also checked and are excluded by licence or age (section 6).

What "vision compression" means: DeepSeek-OCR studies "compressing long contexts via optical 2D mapping": render text as an image so that N vision tokens stand for about 10N text tokens, then decode with an OCR decoder. The authors propose it for long-context memory research and as a training-data generator; the measured precision (97% below 10x, about 60% at 20x) means the round trip is lossy.

For RETRIEVAL indexing it is not useful as a representation: BM25 needs exact words, part numbers and units, plus page anchors and boxes, and a lossy decode is worse than the text layer when one exists. It is useful (a) as an OCR decoder for scanned pages (DeepSeek-OCR and OCR 2 emit Markdown with grounding boxes) and (b) at answer time, to show a few cited pages to a model cheaply (100 to 800 vision tokens against thousands of text tokens) when the answer needs layout (a drawing, a form). (b) is a Tier 3 feature.

---

## 2A. What an earlier method did, and what to keep

An earlier document set of about 3,000 files (mostly PDFs and spreadsheets, plus Word) was processed with plain scripts. Facts below come from our own scripts and session records; the exact outputs no longer exist, and the only quality evidence is spot checks, not a measured eval (so "decent" is a judgement, not a number).

**What it did.** No OCR at all: PDF text layer with `pypdf`, Word with `python-docx` (tables as tab-joined lines), Excel with `openpyxl` / `xlrd` (one tab-joined line per non-empty row). Output was plain text with `<<page N>>` and `<<sheet X>>` markers plus an index (pages, characters, a `scanned` flag where characters per page < 150, and a stricter < 15 in one script). Chunks were page-aware windows of about 900 characters with 150 overlap, later a section-aware chunker of about 1,100 characters. Display-time cleanup in the browser joined PDF line wraps, dropped page banners and repaired a ligature artefact (the letters "ti" extracted as "9" inside words, e.g. "du9es"). Layout-faithful views were rendered with poppler `pdftohtml`. Image-only files (about a third of the vendor manuals, 356 of 991, plus a dozen elsewhere) were flagged "OCR later" and never processed, so they were absent from retrieval. Its best result was not retrieval but structured parsing of spreadsheets per sheet shape, which the librarian does not attempt (it indexes text; structured import is a separate job).

**What to keep (generic ideas, all re-implemented in TypeScript; none of the old scripts is reused).**

| Piece | Keep? | Where in 0.2 | Port or sidecar | Licence of the original tool (PyPI metadata unless noted) |
|---|---|---|---|---|
| Page and sheet markers in extracted text | yes | `<!-- p:N -->` / `<!-- sheet:X -->` (3.2) are the same idea | ported (our logic) | ours |
| "Scanned" heuristic, characters per page | yes, widened | 3.5 Tier 2: per-page rule plus a document-level report | ported | ours |
| Normaliser (join wraps, drop banners, repair ligatures) | yes, MOVED to extraction time | `normalize.ts` run on every block before caching, so BM25 and sgrep see clean words, not just the display | ported | ours |
| Page-aware 900/150 chunker | yes, as an option | `chunker: "page"` | ported | ours |
| Section-aware 1,100 chunker | yes, as an option | `chunker: "section"` | ported | ours |
| `pypdf` text extraction | no (replaced by pdf.js) | Tier 0 | optional Python sidecar only if a user prefers it (BSD-3-Clause, pypdf 7.3.1) | BSD-3-Clause |
| `python-docx` | no (mammoth) | Tier 0 | sidecar optional (MIT, 1.2.0) | MIT |
| `openpyxl` / `xlrd` | openpyxl no (own reader); `xlrd` yes as the optional route for legacy `.xls` | Tier 0 / Tier 1 | `.xls` via a Python sidecar `xlrd` (BSD, 2.0.2) when `python3` is present, else `soffice` conversion | openpyxl MIT 3.1.5; xlrd BSD |
| `pdftohtml` rendering for a document view | yes, but in a skill | 3.7 | external process, never bundled (poppler is GPL-2) | GPL-2 (poppler COPYING) |
| `pdfplumber` / `pdfminer.six` for tables | optional | 0.3 | sidecar (pdfplumber MIT 0.11.11; pdfminer.six MIT 20260107) | MIT |
| Hosted embeddings, graph extraction, hosted rerank/answer | no | out of scope (local by default) | n/a | n/a |
| Per-sheet structured parsers, category regexes, name scrubbing | no | domain specific; a PII guard may return later as a configurable filter | n/a | n/a |

A Python sidecar here means: if `python3` and the named module are importable, the librarian may call a small bundled script over stdin/stdout as an alternative extractor (Tier 1 style, detected at runtime, reported by doctor). Permissive licences (BSD, MIT) make a sidecar legal to document and even to ship the 20-line script, but not to depend on: the npm package must work with no Python.

**Chunker comparison (to be measured, not assumed).** The librarian's chunker (`chunk.ts:16-39`) splits on Markdown/HTML headings, packs paragraphs up to 1,200 characters and has no overlap; a passage records its line range. The earlier chunkers differ in two ways. First, overlap (150 and about 120 characters): it helps an answer that straddles a boundary and costs about 10 to 15% more index text (estimate from 150/900 and 120/1,100); for BM25 the gain is mostly phrase matches across a split. Second, page-awareness: for PDFs, which rarely have reliable headings (heading guesses from font size are the weakest part of Tier 0), a page-bounded window gives a citation that is exactly right, while a heading-bounded chunk over a PDF may span pages. Working hypothesis: heading-aware for DOCX and Markdown, page-aware with 120 to 150 overlap for PDFs, sheet and row-group chunks for XLSX, section-aware only when a PDF has an extracted outline (bookmarks). This is a hypothesis; the measurement plan (4.2) tests it with the chunker as a variable. The chunker option goes in per-corpus config (`"chunker": "auto" | "heading" | "page" | "section"`, default `auto`) and `Chunk` already has the needed `start`/`end`; page comes from the marker.

**Normaliser at extraction time.** Rules, in order, each counted in the document's `warnings` so doctor can show how much was repaired: Unicode NFKC for presentation ligatures (U+FB00 to U+FB06); soft-hyphen removal; de-hyphenation of `word-\nword` when the joined form occurs elsewhere in the document; line-wrap joining inside a paragraph (a line that does not end in terminal punctuation and is followed by a lowercase start); drop of lines repeated on over half the pages (banners, page numbers; same rule as Tier 0 headers/footers); and the digit-for-letters repair. The digit repair is a font-encoding artefact (a font without a usable Unicode map), so it must be conservative: only inside a word of letters, only when the repaired word occurs elsewhere in the same document, and counted. Moving it from display to extraction is the point: BM25 over "du9es" never matches the query "duties". A page whose text still fails a garbage test (many intra-word digits, U+FFFD or private-use characters, no dictionary-like tokens) is treated like a scanned page and sent to OCR when OCR is on (a case the characters-per-page rule alone misses).

**The real gap is OCR.** About a third of the earlier vendor manuals and drawings had no text layer and were therefore invisible; a corpus of ~85 PDFs including scans repeats that risk. Section 3.5a makes Tier 2 concrete for a laptop.

---

## 3. Design: the extraction layer

### 3.1 The `Extractor` interface

```ts
// src/extract/types.ts (new)
export interface ExtractContext { file: string; size: number; sha256: string; config: ExtractConfig;
  signal: AbortSignal /* per-file timeout */; tools: DetectedTools /* Tier 1 binaries, probed once */; log: (e: ExtractEvent) => void; }
export interface Extractor {
  id: string; version: string;            // 'docx-mammoth', 'pdf-pdfjs'...; a version bump invalidates its cache entries
  tier: 0 | 1 | 2 | 3; extensions: string[];
  sniff?(head: Uint8Array): boolean;      // magic bytes: ZIP + [Content_Types].xml, '%PDF-'
  available(tools: DetectedTools): { ok: boolean; why?: string };
  extract(ctx: ExtractContext): Promise<ExtractedDocument>;
}
export interface ExtractedDocument {
  meta: { title?: string; author?: string; created?: string; pages?: number; sheets?: string[]; format: string };
  blocks: Block[];                        // reading order
  quality: 'native' | 'ocr' | 'vision' | 'partial' | 'empty';
  confidence?: number;                    // mean OCR confidence; absent for native text
  warnings: string[]; extractor: { id: string; version: string };
}
export type Block =
  | { kind: 'heading'; level: 1|2|3|4|5|6; text: string; anchor: Anchor }
  | { kind: 'para' | 'note'; text: string; anchor: Anchor }     // note = footnote, header/footer, text box, slide notes
  | { kind: 'list'; items: string[]; anchor: Anchor }
  | { kind: 'table'; markdown: string; html?: string; rows: number; cols: number; anchor: Anchor };
export interface Anchor { page?: number; pageEnd?: number;     // PDF page, DOCX page hint, PPTX slide
  headingPath?: string[]; sheet?: string; range?: string;      // ['4 Calibration','4.2 Gauges'], 'Parts' 'A1:F40'
  bbox?: [number, number, number, number]; ocr?: boolean; }
```

The registry keys on extension, then sniffs the first bytes (a `.docx` that is a PDF, an `.xlsx` that is old OLE2, a `.pdf` that is saved HTML). Unknown extensions use the 0.1 text path untouched. Where several extractors claim a type, the highest-tier AVAILABLE one the corpus config allows wins, with downward fallback on failure (OCR runs only for pages the text extractor reported empty).

### 3.2 Normalization to the existing chunker

Blocks are rendered once to a normalized Markdown file: `#` headings, pipe tables, a one-line marker per page (`<!-- p:7 -->`) and per sheet (`<!-- sheet:Parts range:A1:F40 -->`). The existing `chunkText` (`chunk.ts:16-39`) chunks that unchanged, so BM25 and fusion do not change; it gains one step: a marker updates a running `loc` stamped on each chunk. `start`/`end` remain line numbers in the extracted Markdown, and a chunk gains `loc?: { page?, pageEnd?, headingPath?, sheet?, range?, ocr?, src }` (`src` = original file). Large tables chunk by row groups with the header row repeated.

### 3.3 Cache, index signature and where it lives

- Key: SHA-256 of the source bytes plus `extractor.id@version` and the relevant config slice (OCR on/off, languages, max pages). The `(mtime,size)` signature (`store.ts:50`) stays the cheap "did anything change" test; the hash is computed only when it changed, and a hash hit (moved or re-saved identical file) reuses the extraction without re-running OCR.
- Location: `<store>/<corpus-id>/extract/<hash[0:2]>/<hash>.md` (normalized Markdown) and `<hash>.json` (meta, blocks' anchors, warnings, quality, per-page status). `<store>` is the existing store root (`config.ts:77`, `~/.cortex/librarian` per the spec). The mirror directory `<store>/<corpus-id>/mirror/` holds one text file per source file with a relative-path-preserving name, so sgrep (which walks a directory, `retrieve.ts:46`) can index extracted text; `retrieve.ts:49` already maps a semantic hit to a chunk by file and line range, so chunks' `file` must be the mirror path while `loc.src` carries the original.
- Index format: bump `IndexFile.version` 1 to 2 (`store.ts:11`) and add `extractor` and `hash` to `FileEntry`. A version 1 index is simply rebuilt.
- Size (estimates, confirmed by the 0.2.0 eval): extracted Markdown is about 3 to 10% of Office source size for text-heavy files and under 2% for image-heavy ones; a text PDF yields roughly 3 to 5 KB per page, OCR text 2 to 4 KB per page. For 295 files expect 5 to 20 MB of text, about the same again in `index.json` (chunks carry their text) plus the mirror: a 30 to 60 MB store. Scanned pages add nothing until OCR.
- The per-file cap of 2,000,000 bytes (`scan.ts:10,182`) and the 200 MB candidate cap (`scan.ts:13`) are defined on SOURCE bytes today. For binary formats: source limit raised (default 100 MB, configurable); EXTRACTED text per file still capped at 2 MB; the 200 MB candidate cap applied to extracted text, not source bytes (this corpus is at 78% of it before extraction). `tooLarge` splits into `sourceTooLarge` and `textTruncated`.

### 3.4 Extraction is its own phase, not part of search

`store.ts` builds inside the search path (`buildSteps`, line 45); with binary formats a first search could block for minutes. So `nexus-librarian index <corpus>` (and `addCorpus`) run extraction in a worker pool or child process with progress, per-file timeout and resumability (each cache entry is written atomically, tmp then rename, as `store.ts:65` does for the index). A search that meets un-extracted files answers from what exists and says so in its `note` ("42 of 295 files not yet extracted: run `index`"); it never extracts binary formats inline. Text formats keep the 0.1 behaviour byte-for-byte.

### 3.5 Tiers

**Tier 0 (built in, no native installs, always on).**

- DOCX/DOCM/DOTX: unzip with fflate under the guards of 3.9, mammoth to semantic HTML (headings, lists, tables, footnotes, links), HTML to blocks. A small own pass over `word/document.xml` collects page hints (`lastRenderedPageBreak`, page breaks), headers/footers (`note` blocks) and text boxes mammoth drops (their volume in the field corpus is unverified). Embedded images are counted, not OCR'd, in 0.2.0.
- XLSX/XLSM: own reader (fflate + fast-xml-parser): sheet list, shared strings, rows to Markdown tables with cell addresses, cached values only (formulas are never evaluated; a formula with no cached value is emitted as formula text with a warning). Merged cells expand to the top-left value; hidden sheets are indexed but flagged; each table chunk repeats the header row; default cap 50,000 rows per sheet with a warning.
- Text-layer PDF: unpdf / pdf.js `getTextContent` per page; lines rebuilt from item coordinates; a gap heuristic for two columns; lines repeated on over half the pages demoted to `note`; headings guessed from font size against the page median (the heuristic of `sections/10-reading-pdfs.md:115-131`, applied to pdf.js items). A page with under 25 characters of text and an image is "empty" and goes to Tier 2 if enabled, else is reported.
- `.csv`/`.tsv` use the table renderer; `.pptx` (slide text, notes) follows in 0.2.1.

**Tier 1 (optional local tools, found on PATH at runtime, never bundled).** Probed once per process: `pdftotext`/`pdftohtml` (poppler, GPL-2), `mutool` (AGPL), `pdf2htmlEX` (GPL-3), `tesseract` (Apache-2.0), `soffice`, `pandoc`. Run as child processes (3.9). Uses: `pdftotext -layout` when pdf.js reading order looks broken (many short lines with overlapping x ranges); `soffice --headless --convert-to` for legacy `.doc/.xls/.ppt` and for DOCX page numbers; the `tesseract` CLI as a faster OCR backend. `pdf2htmlEX` is not used to index (absolute-positioned text loses reading order); it serves the page view (3.7). Doctor lists each as found or missing, GPL/AGPL ones marked "external process only".

**Tier 2 (OCR for pages with no text layer).**

- Per-page rule: a PDF page is OCR-eligible when its text is under the threshold and an image covers most of it (the image test is a refinement; text length alone is the first cut, unverified). Pages with a text layer are never OCR'd; a typed form with a scanned appendix is handled page by page, and blocks carry `anchor.ocr: true`.
- Default (laptop CPU, permissive): `@hyzyla/pdfium` (MIT, WASM) rasterizes at 200 dpi (300 for small print), `tesseract.js` 7 (Apache-2.0) recognizes with `min(cores - 1, 4)` workers. Language data is installed once (`nexus-librarian ocr install eng`) into the store and used via `langPath`, so operation never touches a CDN. Mean confidence under 0.6 marks the page `partial` with a warning.
- Opt-in CPU engine: `@gutenye/ocr-node` (MIT, PP-OCRv5 ONNX; `onnxruntime-node` is 307 MB unpacked).
- High-accuracy (GPU box or hosted): `ocr.engine: "vlm-http"` with `baseUrl` + `model`, using the OpenAI-compatible `/chat/completions` with an `image_url` part (the shape of the existing `answer` provider, spec line 33): vLLM serving PaddleOCR-VL-1.5 first, or dots.ocr, DeepSeek-OCR 2, olmOCR 2, or a hosted endpoint. The prompt asks for Markdown with tables. It sends page images to the configured URL, so it follows the sensitivity rule of 3.8.

**Tier 3 (vision pass for hard pages, OFF by default).**

- Trigger: only pages Tier 2 flagged (low confidence, garbled table cells, suspected handwriting), only when `vision.enabled` for that corpus, capped by `vision.maxPages` and `vision.maxUsd` per run; never on a `sensitive` corpus unless the endpoint is loopback/private.
- The model is named explicitly in config (`model`, `baseUrl`, `apiKeyEnv`), not auto-picked from harness model cards, because only four DeepSeek cards carry a machine-readable `vision` flag (1.4); the package stays independent of harness core, as the spec requires. DeepSeek's 800x800 / 384-token image limit means an A4 page is cut into 4 to 6 tiles; frontier APIs take a full page.
- Cost per 1,000 pages, from the card prices in 1.4 (image-token counts for non-DeepSeek models are ASSUMPTIONS): deepseek-flash 6 tiles x 384 + 1,000 output tokens = about 0.95 USD; gpt-6-luna assumed 1,500 in + 1,000 out = about 0.65 USD; gemini-3.5-flash-lite same assumption = about 2.95 USD; claude-sonnet-5.5 same = about 13 USD. Even if all 85 PDFs were 20-page scans (1,700 pages) that is about 1 to 22 USD; hard pages only (5 to 10%) cost cents.
- Output replaces the OCR text for that page (`quality: 'vision'`), cached with model id and prompt version so a model change re-runs only vision pages.

### 3.5a Tier 2 on a 4-core, 8 GB machine (concrete recipe)

- Eligibility: per page, `chars < 150` (the earlier rule; configurable) AND (an image covers more than about 30% of the page OR `chars < 25`), or the garbage test of 2A fails. A sparse page that is really a drawing is OCR'd too: title-block and callout text is what a user searches for. A document with mean `chars/page < 150` is reported as "scanned" in doctor.
- Pipeline per page: pdfium WASM render at 200 dpi (300 for pages under about 400 characters or when mean confidence is low on the first pass; A4 at 200 dpi is about 1,654 x 2,339 px), grayscale, then recognise. `tesseract.js` offers `createScheduler()` (a job queue over N workers), `Worker.detect()` for orientation, and page-segmentation modes (the `PSM` constants): `AUTO` for prose, a sparse-text mode for drawings and forms (all per the tesseract.js API docs; mode behaviour is not measured here). Rotated pages are detected first and re-rendered upright.
- Resources (estimates, to be measured): 3 workers on 4 cores leaving one for the host; each worker holds one 200 dpi bitmap plus its language data, assumed 150 to 300 MB of RSS, so the pool stays near 1 GB; the extraction process runs with `--max-old-space-size=1536` as a child (a crash costs one page, not the host). Rendering is serialised so only a few bitmaps exist at once.
- Time budget: 20 to 60 pages/min (section 3.10). Thousands of scanned pages therefore take hours, so OCR is a resumable background job: ordered by file size ascending (many small wins first), one cache entry per page group, progress and an ETA in `status`, pause on `SIGINT`, never started implicitly by a search. `nexus-librarian ocr plan <corpus>` prints the scanned page count and the estimated hours before anything runs, so the decision has numbers.
- Quality gate: per-line confidence from the TSV output; a page below `minConfidence` stays indexed but flagged `partial` and is the candidate list for Tier 3 or the VLM endpoint. Language data: English by default, others by explicit install.
- High-accuracy path for the same pages: batch the flagged pages to a GPU box or hosted endpoint running PaddleOCR-VL-1.5 (section 2.6). Both paths write the same normalized Markdown, so the arms in 4.2 are directly comparable.
- Optional Tier 1 shortcut: if the user has `ocrmypdf` (MPL-2.0, PyPI metadata 17.15.1) it can add a text layer to a PDF in place of our pipeline; it needs Tesseract and, to my understanding, Ghostscript (an AGPL project, unverified), so it is detected, never bundled, and writes a copy outside the corpus.

### 3.6 Citations

| Format | Anchor | Display | "Open at" hint |
|---|---|---|---|
| PDF | page (true), optional bbox | `Quality Manual.pdf, p.7` (`p.7-8` across a boundary; `(OCR)` for scanned pages) | `file:///.../Quality%20Manual.pdf#page=7` when a viewer template is configured, else the page number |
| DOCX | heading path + page hint when available | `Work Instruction 14.docx › 4 Calibration › 4.2 Gauges (p.5 approx.)` | file path and heading text to find in Word |
| XLSX | sheet + cell range | `Parts List.xlsx › Parts!A12:F18` | same, plus the Go To address |
| text/HTML/MD | unchanged | `file › heading:start-end` | unchanged |

Plumbing: `Hit` (`retrieve.ts:25`) gains `loc?`; `answer.ts` sources (line 8) gain `loc` and a preformatted `cite`; `cli.ts:67` prints `cite` when present, else the old form; `ops.ts:20` adds `loc` and `cite` beside `lines`; the `corpus_search` / `corpus_answer` descriptions (`mcp.ts:48`) mention page and sheet range and results carry `open: { path, page?, sheet?, range?, hint }` for an agent or UI. Line ranges stay (they index the cached extracted Markdown); the user-facing citation leads with page or range. Extractive `[n]` markers are unchanged.

### 3.7 Where our PDF and document skills fit

| Capability | In the librarian | A skill that CALLS the librarian |
|---|---|---|
| Text extraction, OCR, anchors, caches, doctor | yes | |
| Layout-faithful view of one cited page (pdf2htmlEX, or `pdf2html --pages N`) | no (GPL/AGPL, presentation only) | yes: `pdf-documents` receives `open: {path, page}` from a hit and renders it in the browser sandbox |
| Re-conversion of a PDF whose text order is broken | partly: Tier 1 `pdftotext -layout` if present | `pdf2html --text` output saved into the corpus folder is indexed on the next `index` |
| Export of an answer or compiled procedure to PDF / Word | no (the librarian is read-only, spec "corpus paths are read-only") | yes: `pdf-documents` (HTML to `html2pdf`) and `docx` (python-docx / pandoc), taking the cited answer text and `cite` strings as input |

### 3.8 Configuration, doctor and failure handling

Per corpus in `corpora.json` (additive to `config.ts:12`):

```json
{ "id": "sops", "paths": ["/srv/sops"], "extensions": [".md", ".txt", ".docx", ".xlsx", ".pdf"],
  "extract": { "docx": true, "xlsx": true, "pdf": true, "maxFileMB": 100, "maxPages": 400, "maxTextKB": 2000, "timeoutSec": 120, "concurrency": 2 },
  "ocr": { "enabled": false, "engine": "tesseract-wasm", "languages": ["eng"], "dpi": 200, "minConfidence": 0.6 },
  "vision": { "enabled": false, "baseUrl": "", "model": "", "apiKeyEnv": "", "maxPages": 50, "maxUsd": 5 },
  "sensitive": false }
```

0.2.0 extracts docx, xlsx and text PDFs when the extension is listed; the `addCorpus` dry run reports "found 191 .docx, 85 .pdf, 11 .xlsx" and how many PDF pages look scanned, so OCR is decided with numbers. `sensitive: true` means no document bytes, page images or extracted text leave the machine: Tier 3 and `vlm-http` accept loopback/private endpoints only, and so does the `openai-compatible` answer provider for that corpus.

Doctor/status (extending `doctor.ts` and `status.ts`) prints per corpus and format: extracted, OCR'd pages and files, vision pages, failed, skipped with reasons, Tier 1 tools found, cache size. Example: `pdf 85 files: 61 text, 17 scanned (OCR off: 412 pages unindexed), 4 mixed, 2 failed`. The "unindexed pages" count is the honesty number: coverage is never reported complete when pages were skipped.

Failures are per file and non-fatal; the entry records `status` and `reason` and is retried only when the file or extractor version changes. Password-protected (OOXML encrypted container, PDF `/Encrypt`): `protected`, never cracked. Corrupt or truncated: `failed:corrupt`, one-line reason. Huge: over `maxFileMB` skipped, over `maxPages` extract the first N and mark `partial`, over `maxTextKB` truncate with a marker, on timeout keep the pages done. Macro-enabled Office (`.docm`, `.xlsm`) is read as data only; `vbaProject.bin` is never parsed or run, only counted as a warning.

### 3.9 Security and privacy

- Local by default: no network in Tier 0 or 1; the default OCR engine is in-process WASM with local language data. Nothing leaves the machine unless a corpus enables `vlm-http`, `vision` or a model answer provider, and `sensitive` blocks the non-local cases.
- OOXML is untrusted input. Before inflating: reject entry names with `..`, absolute paths or drive letters (we read entries to memory by name and never write them to disk, so this is defence in depth); cap entry count (20,000), per-entry uncompressed size (64 MB), total uncompressed size (512 MB) and compression ratio (200:1), enforced again during inflation because a header can lie (fflate's streaming API can abort at a byte limit); never follow external relationships; XML parsed with entity expansion off (mammoth's parser behaviour with external entities is unverified; the 0.2.0 tests include a billion-laughs fixture).
- PDF: pdf.js with `isEvalSupported: false`, PDF JavaScript never run, no remote fetches, per-file timeout by killing the worker.
- Tier 1 child processes: argument arrays (no shell), temp `cwd`, scrubbed environment, output cap.
- Scanner protections apply first (`scan.ts:24-28,172`: no symlinks, secret-looking names skipped), so `credentials.xlsx` is never opened. Cached extracts get 0600/0700 permissions; `nexus-librarian forget <corpus>` removes index, mirror and cache together.

### 3.10 Performance budget (ESTIMATES for a 4-core, 8 GB machine; the 0.2.0 benchmark replaces them)

Hashing 300 to 600 MB/s; DOCX via mammoth 5 to 20 files/s per core; XLSX own reader 2 to 10 MB/s of XML per core; text-layer PDF 10 to 40 pages/s per core; pdfium rasterization at 200 dpi 3 to 10 pages/s per core; tesseract.js 3 to 10 s per A4 page per worker, so 3 workers give about 20 to 60 pages/min; PP-OCR ONNX on CPU is faster per the vendor (unmeasured by us); Tier 3 is network-bound, 1 to 5 s per page. For the field corpus: text extraction in the low minutes; 1,000 scanned pages in roughly 20 to 50 minutes. Memory: a page is rasterized, recognized and released, never all pages at once; pool size and `--max-old-space-size` keep a run under about 2 GB (8 GB machines have suffered OOM kills). Every phase reports progress, is cancellable and resumes from the cache.

Worker threads: extraction runs in its own `extractWorker.js` pool (a sibling of `searchWorker.js`; `workerClient.ts:19-22` shows file lookup and inline fallback), never in the search worker; the search worker only reads finished cache entries.

---

## 4. Phased build plan

| Phase | Scope | Effort | New dependencies (licence, size) | Measured |
|---|---|---|---|---|
| 0.2.0 | Extractor interface, registry, hash cache, extraction phase with progress, mirror dir for sgrep, `loc` on chunks/hits/answers and citations in CLI/MCP/answer, per-format doctor/status, DOCX + XLSX + text-PDF extractors, security guards, `sensitive` flag | L | `mammoth` (BSD-2, 1.7 MB + jszip, lop, underscore, xmlbuilder, argparse), `fflate` (MIT, 0.8 MB), `fast-xml-parser` (MIT, 1.3 MB), `unpdf` (MIT, 2.5 MB): about 8 MB, pure JS; Node engine to `>=22` | extraction coverage % (files and pages), wall time and peak RSS, store size ratio, hit@1/3/5 on the question set before (0 by construction) and after, citation correctness (does the cited page/range contain the answer), no regression on `tests/cortex-docs.eval.tsv` |
| 0.2.1 | Scanned-PDF OCR: per-page detection, pdfium WASM, tesseract.js default, `ocr install`, confidence flags, "unindexed pages" count, `.pptx`, `tesseract` CLI backend (Tier 1), `vlm-http` endpoint | M | `@hyzyla/pdfium` (MIT, 14 MB), `tesseract.js` (Apache-2.0, 1.4 MB + core 30.6 MB + about 4 MB `eng` model): about 50 MB; optional `@gutenye/ocr-node` | character/word accuracy on synthetic scans, pages/min per engine, hit@k on scanned-only questions OCR off vs on; a tesseract.js vs PP-OCR bake-off decides the default in 0.2.2 |
| 0.3 | Layout and tables: Tier 1 `pdftotext -layout`/boxes and column repair, geometry-based tables, DOCX page hints, viewer URL template, optional Tier 3 vision with budget and sensitive guard, Docling sidecar recipe | L | none required; user-installed poppler/MuPDF/LibreOffice; vision uses the user's endpoint | table cell match rate, reading-order accuracy on two-column PDFs, vision cost and accuracy gain per hard page, hit@k on table questions |

### 4.1 The evaluation corpus (generated, no real documents)

A deterministic script generates about 300 synthetic files: DOCX (python-docx: heading styles, numbered procedures, tables, headers/footers, text boxes), XLSX (openpyxl: merged cells, formulas with and without cached values, a hidden sheet), text PDFs (HTML printed by headless Chromium: one and two columns, tables, repeated headers), scanned PDFs (the same PDFs rasterized at 150 to 300 dpi with noise, skew and JPEG loss, re-wrapped as image-only), plus corrupt, password-protected, macro-enabled and zip-bomb fixtures. Each planted fact has a unique token in one place, so each question has a known file and page or range; `cases.tsv` uses the existing `eval` format (`query<TAB>expected file#page`, `-` for negatives). Generator and grader are ours, so a held-out slice of publicly licensed samples should follow.

---

### 4.2 Measurement plan on a real corpus

Goal: decide with numbers which extractor, chunker and OCR path to ship, on a real mixed corpus (about 190 Word, 85 PDF including scans, 11 Excel) instead of only the synthetic one of 4.1.

**Sample.** Stratified, fixed by a seed and recorded: 30 Word, 20 text PDFs, 20 scanned or mixed PDFs (about 150 to 300 pages), 5 Excel. Files with confidential content stay local: arms C and D below run only locally or against a private endpoint; if the corpus is flagged sensitive, arm D uses a local server or is skipped.

**Arms** (each produces the same normalized Markdown plus cache, so the same index, retriever and questions apply):

| Arm | Extractors | Chunker | Notes |
|---|---|---|---|
| A: earlier method | pypdf, python-docx, openpyxl/xlrd (Python, run as scripts) | page-aware 900/150 | text only, no OCR, no normaliser; the baseline |
| B: Tier 0 | unpdf, mammoth, own XLSX reader | heading/auto | no normaliser, no OCR |
| B+: Tier 0 + normaliser | as B | heading/auto; also page 900/150 and section 1,100 as variants | isolates the normaliser and the chunker |
| C: B+ with OCR | plus pdfium + tesseract.js on flagged pages | best chunker of B+ | the laptop path |
| D: vision-document model | PaddleOCR-VL-1.5 (or dots.ocr if its server is easier) on the same flagged pages and on 20 text pages for a fidelity check | same | a rented GPU or a private endpoint, about 150 to 300 pages: cost and time recorded |

**Ground truth.** (1) 25 to 30 questions written from the documents before any arm runs and then frozen: about 10 answerable from prose, 8 from tables or sheets, 7 only from scanned pages; each has an expected file and page or cell range, plus 3 negatives (nothing in the corpus should answer). Written by someone who is not tuning the system, in the `cases.tsv` format of the existing `eval`. (2) For character accuracy: 10 text-layer PDF pages rasterized into pseudo-scans (noise, skew, JPEG) so the text layer is the truth, plus 5 genuinely scanned pages transcribed by hand. (3) 15 tables hand-checked cell by cell.

**Metrics.**
- Coverage: files extracted / files; pages with at least 25 characters / pages; unindexed pages (the doctor number); failures by reason.
- Characters per page distribution (median, 10th percentile) and share of pages under 150 per arm.
- OCR accuracy on (2): character and word error rate, mean confidence, and confidence versus error (is the flag trustworthy).
- Table fidelity on (3): cell-match F1 and row/column count agreement; for Excel, share of non-empty cells reproduced with the right address.
- Retrieval: hit@1, hit@3, hit@5 and MRR on the questions; hit by question class (prose, table, scan-only); negatives that fire; citation correctness (the cited page or range contains the answer).
- Cost: wall time, pages per minute, peak RSS on the 4-core 8 GB target, index size, and for D dollars or GPU hours.

**Reading the result.** With 25 to 30 questions, one question is 3 to 4 points and the sampling error is roughly +/- 10 points, so decisions use paired per-question differences, not headline percentages: an arm replaces another only when it wins on clearly more questions than it loses, plus its coverage and fidelity numbers agree. No arm is tuned on the frozen questions (the usual rule: build off a measured baseline, never against an unmeasured metric). Order of work: A and B first (cheap, shows the Tier-0 gap), then B+ (normaliser and chunker), then C on the scanned sample, then D on the same flagged pages only. Outputs are one table per metric and the per-question grid, kept with the eval in the repository.

---

## 5. Recommendation table

| Slot | Pick | Runner-up | Reason |
|---|---|---|---|
| DOCX | mammoth 1.13 (BSD-2) + small own pass for page hints | docx4js (MIT, stale) or pandoc as Tier 1 | Maintained; HTML the existing chunker understands |
| XLSX | own reader on fflate + fast-xml-parser (MIT) | read-excel-file (MIT) | Cell addresses and zip guards under our control; npm `xlsx` frozen with advisories |
| Text-layer PDF | unpdf 3.0 (MIT, pdf.js inside) | pdfjs-dist 6.5 (Apache-2.0) | Small, no native install, scanned-page spotting |
| Rasterizer for OCR | @hyzyla/pdfium (MIT, WASM) | pdfjs-dist + @napi-rs/canvas | No native dependency |
| Default OCR (laptop CPU) | tesseract.js 7 (Apache-2.0) | @gutenye/ocr-node (MIT, PP-OCRv5 ONNX) | Zero native installs, 2 to 4 MB model; PP-OCR probably wins on noisy scans but needs a 300 MB runtime |
| High-accuracy OCR (GPU or hosted) | PaddleOCR-VL-1.5 0.9B (Apache-2.0) via OpenAI-compatible server | dots.ocr 1.7B (MIT); olmOCR-2 7B, DeepSeek-OCR 2 3.4B (Apache-2.0) | Smallest model with best reported OmniDocBench score and a clean licence; Markdown tables |
| Tier 1 text (user-installed) | poppler `pdftotext -layout` | MuPDF `mutool` | Ubiquitous, boxes; separate process only |
| Layout-faithful page view | `pdf2html` / pdf2htmlEX in the sandbox (a skill) | MuPDF page image | GPL/AGPL stays outside the package |
| Tier 3 vision | user-chosen OpenAI-compatible endpoint; cheap suggestion deepseek-flash (about 1 USD / 1,000 pages) | gemini-3.5-flash-lite, claude-sonnet-5.5 | Card prices; off by default, never for sensitive corpora |

---

## 6. Licence red flags

1. PyMuPDF / MuPDF / MuPDF.js: AGPL-3.0 or Artifex commercial (we hold no commercial licence). `pdf2html` uses PyMuPDF and must stay a sandbox-side tool.
2. pdf2htmlEX (GPLv3+) and poppler (GPL-2): user-installed separate process only.
3. Marker and Surya weights: modified OpenRAIL-M, free only below 5M USD funding/revenue (their READMEs); the `surya_layout` card says CC-BY-NC-SA-4.0.
4. MinerU: Apache-2.0 plus extra terms (attribution for online services; MAU/revenue thresholds); the MinerU2.5 weights card says AGPL-3.0. Do not ship or recommend until clarified.
5. Nanonets-OCR2-3B: no licence field on Hugging Face; treat as unlicensed.
6. docxtpl is LGPL-2.1 (skills only). jszip is `MIT OR GPL-3.0-or-later`: elect MIT in NOTICE. Apache-2.0 deps (pdf.js, tesseract.js) need NOTICE entries.
7. Tests use generated documents only, never real ones.
8. The npm `xlsx` package is Apache-2.0 but frozen at 0.18.5 with two advisories: a security problem, not a licence one.

## 7. Where this design is weakest (least certain)

1. Reading order of pdf.js (through unpdf) on real procedure PDFs (forms, two columns, tables drawn as lines). Only a real sample and the synthetic eval will show whether `pdftotext -layout` must become a near-mandatory Tier 1 step. Related: unpdf's README says Node 24+, pdfjs-dist 6 says 22.13, the package says `>=20`.
2. DOCX page numbers: `lastRenderedPageBreak` depends on how each file was last saved; without it DOCX citations are heading-path only until a LibreOffice pagination pass exists.
3. The OCR default: tesseract.js is picked for install simplicity, its accuracy on skewed, stamped, low-resolution scans is unmeasured here, and PP-OCR may win the 0.2.1 bake-off. All speeds and the non-DeepSeek cost figures are estimates or assumptions.

Also unverified: the legal reading of "separate optional process"; PP-OCR model sizes; CPU viability of Granite-Docling and DeepSeek-OCR 2.

---

## Sources

| # | Source (all fetched 2026-12-12 unless it is our repository) | Used for |
|---|---|---|
| 1 | npm registry JSON, `https://registry.npmjs.org/<package>`, for pdfjs-dist, unpdf, pdf-parse, mupdf, mammoth, docx4js, xlsx, exceljs, read-excel-file, tesseract.js (+core), @hyzyla/pdfium, @gutenye/ocr-node (+models), onnxruntime-node, fflate, jszip, fast-xml-parser | versions, licences, dates, unpacked sizes, engines |
| 2 | OSV query for npm `xlsx` 0.18.5, `https://api.osv.dev/v1/query` | two advisories |
| 3 | SheetJS docs, `https://docs.sheetjs.com/docs/getting-started/installation/nodejs` | maintained tarballs only on cdn.sheetjs.com |
| 4 | READMEs: `https://github.com/unjs/unpdf`, `https://github.com/ArtifexSoftware/mupdf.js`, `https://github.com/pdf2htmlEX/pdf2htmlEX`, `https://github.com/datalab-to/marker`, `https://github.com/datalab-to/surya`, `https://github.com/PaddlePaddle/PaddleOCR`, `https://github.com/RapidAI/RapidOCR`, `https://github.com/gutenye/ocr`; poppler COPYING at `https://gitlab.freedesktop.org/poppler/poppler`; MinerU `LICENSE.md` at `https://github.com/opendatalab/MinerU` | licences, claims |
| 5 | GitHub API `https://api.github.com/repos/<owner>/<repo>` for PyMuPDF, docling, MinerU, marker, surya, unstructured, tesseract, PaddleOCR, doctr, EasyOCR, RapidOCR, DeepSeek-OCR, olmocr, pdf.js, mammoth.js, pandoc, tesseract.js, SheetJS | licence, last push |
| 6 | Hugging Face API and cards `https://huggingface.co/api/models/<id>` for PaddlePaddle/PaddleOCR-VL and -VL-1.5, deepseek-ai/DeepSeek-OCR and -OCR-2, ibm-granite/granite-docling-258M, allenai/olmOCR-2-7B-1025, dots-studio/dots.ocr, nanonets/Nanonets-OCR2-3B, stepfun-ai/GOT-OCR2_0, opendatalab/MinerU2.5-2509-1.2B, datalab-to/surya_layout | licences, parameters, accuracy claims |
| 7 | arXiv `https://arxiv.org/abs/2510.18234` (DeepSeek-OCR), `2601.20552` (DeepSeek-OCR 2), `2510.14528` (PaddleOCR-VL) | optical compression definition and figures |
| 8 | Tesseract language data, `https://tessdata.projectnaptha.com/4.0.0_fast/eng.traineddata.gz` | model size |
| 9 | PyPI JSON `https://pypi.org/pypi/<package>/json` for python-docx, docxtpl, openpyxl, pandas, python-pptx, pymupdf, pdfplumber, xlrd, weasyprint | skill library licences |
| 10 | Our repository: `packages/librarian/{package.json,src/*.ts}`, `docs/LIBRARIAN_PACKAGE_SPEC.md`, `.cortex/skills/{pdf-documents,docx,xlsx,pptx}`, `nexus-terminal/workers/nexus-browser/src/skills-content.ts`, `nexus-terminal/workers/nexus-browser-sandbox/Dockerfile`, `packages/core/src/{tools/registries/BaseToolRegistry.ts,config/SettingsSchema.ts,models/cards/*}`, memory note `cortex-pdf-delivery-proven` | section 1 |
| 11 | PyPI JSON for pypdf, python-docx, openpyxl, xlrd, pdfplumber, pdfminer.six, ocrmypdf, docling, marker-pdf, pytesseract (licences), `https://pypi.org/pypi/<package>/json`; tesseract.js API docs `https://github.com/naptha/tesseract.js/blob/master/docs/api.md` (scheduler, detect, PSM) | section 2A, 3.5a |
