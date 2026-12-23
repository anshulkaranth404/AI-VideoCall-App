# Drop-In Local Document Store RAG (MCP + Qdrant) — Specification

> **Status:** Draft (Awaiting Approval)  
> **Target Integration:** `backend/mcp-servers/doc-rag/` (Drop-In MCP Server), optional `qdrant` service in `backend/docker-compose.yml`  
> **Protocol:** `AGENTS.md` — Spec-Driven Development & Test-Driven Development (`Red -> Green -> Refactor`)

---

## 1. Goal & Scope

### 1.1 Goal
Implement a self-contained, production-ready **drop-in MCP server** (`backend/mcp-servers/doc-rag/`) providing low-latency **Hybrid RAG (Dense + Sparse BM25 via Qdrant)** over a **local document folder** with **live file watching** and **metadata filtering**, tailored for real-time voice/video calls in `AI-VIDCALL`.

Specifically:
1. **Drop-In MCP Module (`backend/mcp-servers/doc-rag/`):**
   - Discovered automatically by [McpConfig.ts](file:///c:/Users/anshul.karanth/Projects/AI-VIDCALL/backend/src/mcp/McpConfig.ts) and [McpClientManager.ts](file:///c:/Users/anshul.karanth/Projects/AI-VIDCALL/backend/src/mcp/McpClientManager.ts) via `mcp.json` (`stdio` transport) with zero required changes to `backend/src/` or `frontend/src/`.
   - Deleting or disabling the folder cleanly removes the RAG tools and instructions hint from the live agent.
2. **Qdrant Hybrid Vector Store:**
   - Single Qdrant collection with named vectors: **`dense`** (semantic embeddings via Gemini `gemini-embedding-001` at 768 dimensions) and **`sparse`** (deterministic in-process BM25/TF-IDF token weights), queried in a single round-trip using Qdrant **Prefetch + Reciprocal Rank Fusion (RRF)**.
   - Optional `qdrant` service definition in [docker-compose.yml](file:///c:/Users/anshul.karanth/Projects/AI-VIDCALL/backend/docker-compose.yml) for seamless local/containerized startup.
3. **Live Local Folder Ingestion & File Watcher:**
   - Recursive initial reconciliation scan on startup using SHA-256 `contentHash` comparison so unchanged documents are not re-embedded.
   - Live recursive file watcher with debouncing and a serialized per-`docId` indexing queue handling `add`, `change`, and `unlink` events incrementally.
4. **Rich Metadata & Filtering:**
   - Automatic structural metadata (`docId`, `folder`, `fileName`, `extension`, `updatedAt`, `section`) combined with optional YAML frontmatter (`.md`/`.mdx`/`.txt`) or `<file>.meta.json` sidecar metadata (`title`, `category`, `tags`, `roomId`, `access`, custom fields), mapped directly to Qdrant indexed payload filters.

### 1.2 Explicit Non-Goals
- Modifying `backend/src/` core registries, `ToolRegistry`, `McpConfig`, or `frontend/src/` UI components.
- OCR for scanned image-only PDFs or vision-based PDF parsing in V1 (text-extractable PDFs, Markdown, plain text, HTML, CSV, and JSON are in scope).
- Heavy cross-encoder neural reranking in the live voice hot path (latency budget targets `< 250 ms` retrieval overhead).
- Mutating, writing, or deleting source files in the watched document folder from MCP tools (read-only retrieval).

---

## 2. Architecture & Layout

```text
AI-VIDCALL/
├── docs/specs/
│   └── LOCAL-DOC-RAG-MCP-SPEC.md
└── backend/
    ├── docker-compose.yml                    # Optional `qdrant` sidecar service + volume mount
    └── mcp-servers/
        └── doc-rag/                          # Self-contained drop-in MCP server
            ├── mcp.json                      # Drop-in manifest (id: "doc_rag", stdio)
            ├── config.json                   # Local defaults (docsDir, qdrantUrl, chunking, extensions)
            ├── package.json                  # Isolated module deps (@qdrant/js-client-rest, chokidar, pdf-parse, yaml)
            ├── src/
            │   ├── config.mjs                # Config loader (env overrides -> config.json -> defaults)
            │   ├── parsers.mjs               # Format parsers + frontmatter / .meta.json sidecar extractor
            │   ├── chunker.mjs               # Structure-aware Markdown/text chunker + heading breadcrumbs
            │   ├── sparse.mjs                # Deterministic BM25/TF-IDF sparse vector tokenizer & scorer
            │   ├── embeddings.mjs            # Gemini embedding client + LRU query cache + AbortSignal support
            │   ├── qdrantStore.mjs           # Collection bootstrap, payload indexes, hybrid RRF query, upsert/delete
            │   ├── indexer.mjs               # Startup SHA-256 reconcile + chokidar debounced queue
            │   └── server.mjs                # MCP JSON-RPC 2.0 stdio server (initialize, tools/list, tools/call)
            ├── documents/                    # Default watched local document store folder (with .gitkeep)
            └── tests/                        # Unit + integration tests (chunker, sparse, parsers, indexer, MCP stdio)
```

> **Note on `McpConfig.ts` `${VAR}` substitution & `StdioClientTransport` env isolation:**
> [McpConfig.ts](file:///c:/Users/anshul.karanth/Projects/AI-VIDCALL/backend/src/mcp/McpConfig.ts#L60-L174) skips any server whose `mcp.json` references an undefined `${VAR}`, and `@modelcontextprotocol/sdk`'s `StdioClientTransport` only inherits OS default env vars unless `env` is supplied in `mcp.json`. Therefore:
> - `mcp.json` will pass `"env": { "GEMINI_API_KEY": "${GEMINI_API_KEY}" }` (which is already required by `AI-VIDCALL`).
> - All other settings (`QDRANT_URL`, `DOC_RAG_DIR`, `QDRANT_COLLECTION`, etc.) have defaults in `config.json` and can optionally be overridden via `DOC_RAG_*` env vars if configured, preventing `McpConfig` from skipping the module out-of-the-box.

---

## 3. Interfaces & Data Contracts

### 3.1 Drop-In Manifest (`backend/mcp-servers/doc-rag/mcp.json`)

```json
{
  "id": "doc_rag",
  "name": "Local Document Store RAG",
  "enabled": true,
  "transport": "stdio",
  "command": "node",
  "args": ["./src/server.mjs"],
  "env": {
    "GEMINI_API_KEY": "${GEMINI_API_KEY}"
  },
  "instructionsHint": "You have access to a live local document store via doc_rag MCP tools (search_documents, get_document, list_documents). Whenever a participant asks about documentation, policies, runbooks, specifications, or uploaded local files, call search_documents with relevant keywords and optional filters (folder, category, tags, extension). Use get_document to inspect surrounding chunks of a matched document when needed. Narrate concise, grounded answers aloud with document title/section references by default, and ONLY chain generate_card if explicitly asked to display a card in the Workspace."
}
```

### 3.2 Module Configuration (`config.json` + Env Overrides)

| Setting | Env Override | Default | Description |
| :--- | :--- | :--- | :--- |
| `docsDir` | `DOC_RAG_DIR` | `./documents` (resolved relative to module dir) | Local folder root to index and watch recursively |
| `qdrantUrl` | `QDRANT_URL` | `http://127.0.0.1:6333` | Qdrant REST endpoint |
| `qdrantApiKey` | `QDRANT_API_KEY` | `undefined` | Optional Qdrant Cloud/auth API key |
| `collectionName` | `DOC_RAG_COLLECTION` | `ai_vidcall_docs` | Target Qdrant collection |
| `embeddingModel` | `DOC_RAG_EMBEDDING_MODEL` | `gemini-embedding-001` | Gemini embedding model |
| `embeddingDimensions` | `DOC_RAG_EMBEDDING_DIMS` | `768` | Matryoshka output dimensionality (`256..3072`) |
| `chunkMaxTokens` | `DOC_RAG_CHUNK_TOKENS` | `400` | Target max tokens (~1600 chars) per chunk |
| `chunkOverlapTokens` | `DOC_RAG_CHUNK_OVERLAP` | `60` | Overlap between consecutive chunks in same section |
| `debounceMs` | `DOC_RAG_WATCH_DEBOUNCE_MS` | `300` | File watcher stabilization debounce per path |
| `queryCacheSize` | `DOC_RAG_QUERY_CACHE_SIZE` | `128` | Max LRU cached query embeddings |
| `supportedExtensions` | — | `[".md", ".mdx", ".txt", ".json", ".csv", ".html", ".pdf"]` | Ignored files outside this set (and dotfiles/sidecar `*.meta.json`) |

### 3.3 Document & Chunk Payload Schema (Qdrant)

**Collection Vectors:**
- `dense`: `{ size: 768, distance: "Cosine" }`
- `sparse`: `{ modifier: "idf" }` (Qdrant server-side IDF weighting over sparse term indices)

**Point ID:** Deterministic UUIDv5 derived from `${docId}::${chunkIndex}`.

**Point Payload:**
```typescript
interface DocChunkPayload {
  docId: string;           // POSIX relative path from docsDir, e.g. "runbooks/checkout-latency.md"
  fileName: string;        // e.g. "checkout-latency.md"
  folder: string;          // Relative parent directory, e.g. "runbooks" (or "" for root)
  extension: string;       // Lowercase with dot, e.g. ".md"
  title: string;           // Frontmatter title, first H1, or fileName
  section: string;         // Heading breadcrumb, e.g. "Mitigation > Connection Pool"
  chunkIndex: number;      // 0-based index within document
  totalChunks: number;     // Total chunks for this document version
  contentHash: string;     // SHA-256 hex of raw file bytes (+ sidecar meta bytes if present)
  updatedAt: number;       // File mtimeMs (epoch ms)
  text: string;            // Normalized chunk text (prepended with contextual header)
  // Optional filterable metadata (from YAML frontmatter or <filename>.meta.json)
  category?: string;
  tags?: string[];
  roomId?: string;
  access?: string;
  metadata?: Record<string, string | number | boolean | string[]>;
}
```

**Indexed Qdrant Payload Fields:** `docId`, `folder`, `extension`, `category`, `tags`, `roomId`, `access` (keyword indexes) and `updatedAt` (integer/float range index) for sub-millisecond pre-filtering.

### 3.4 MCP Tool Contracts

#### Tool 1: `search_documents`
- **Description:** Hybrid semantic + keyword search across indexed local documents with optional metadata filtering.
- **Input Schema:**
  ```json
  {
    "type": "object",
    "properties": {
      "query": { "type": "string", "description": "Natural language question or exact keywords/codes." },
      "topK": { "type": "integer", "minimum": 1, "maximum": 15, "default": 5 },
      "filters": {
        "type": "object",
        "properties": {
          "folder": { "type": "string", "description": "Exact folder or folder prefix (e.g. 'runbooks')." },
          "extension": { "type": "string", "description": "File extension such as '.md' or '.pdf'." },
          "docId": { "type": "string", "description": "Restrict search to a specific relative file path." },
          "category": { "type": "string" },
          "tags": { "type": "array", "items": { "type": "string" }, "description": "Match docs having any of these tags (or all when matchAllTags=true)." },
          "matchAllTags": { "type": "boolean", "default": false },
          "roomId": { "type": "string" },
          "access": { "type": "string" },
          "updatedAfter": { "type": "string", "description": "ISO-8601 date/timestamp lower bound." },
          "updatedBefore": { "type": "string", "description": "ISO-8601 date/timestamp upper bound." },
          "metadata": { "type": "object", "additionalProperties": true, "description": "Exact key-value matches against custom metadata fields." }
        }
      }
    },
    "required": ["query"]
  }
  ```
- **Output (`content[0].text` JSON):**
  ```json
  {
    "query": "...",
    "appliedFilters": {},
    "totalReturned": 3,
    "latencyMs": 42,
    "mode": "hybrid",
    "matches": [
      {
        "docId": "runbooks/checkout-latency.md",
        "title": "Checkout Latency Runbook",
        "section": "Mitigation > Connection Pool",
        "folder": "runbooks",
        "tags": ["postgres", "sev1"],
        "chunkIndex": 2,
        "score": 0.0328,
        "snippet": "..."
      }
    ]
  }
  ```

#### Tool 2: `get_document`
- **Description:** Retrieve sequential chunks for a specific `docId` (by chunk index window or section heading) to inspect full context around a search hit.
- **Input Schema:**
  ```json
  {
    "type": "object",
    "properties": {
      "docId": { "type": "string", "description": "Relative document path returned by search_documents or list_documents." },
      "chunkStart": { "type": "integer", "minimum": 0, "default": 0 },
      "chunkCount": { "type": "integer", "minimum": 1, "maximum": 10, "default": 5 },
      "section": { "type": "string", "description": "Optional case-insensitive substring match on chunk section breadcrumb." }
    },
    "required": ["docId"]
  }
  ```
- **Output (`content[0].text` JSON):** Document metadata (`docId`, `title`, `folder`, `tags`, `totalChunks`, `updatedAt`) + ordered `chunks: [{ chunkIndex, section, text }]`.

#### Tool 3: `list_documents`
- **Description:** List currently indexed documents and available filter facets (`folders`, `categories`, `tags`, `extensions`), optionally narrowed by filters.
- **Input Schema:**
  ```json
  {
    "type": "object",
    "properties": {
      "folder": { "type": "string" },
      "extension": { "type": "string" },
      "category": { "type": "string" },
      "tags": { "type": "array", "items": { "type": "string" } },
      "limit": { "type": "integer", "minimum": 1, "maximum": 100, "default": 25 }
    }
  }
  ```
- **Output (`content[0].text` JSON):** `{ count, documents: [{ docId, title, folder, extension, category, tags, totalChunks, updatedAt }], facets: { folders, categories, tags, extensions } }`.

---

## 4. Behavioural Requirements

- **`REQ-1` (Drop-In MCP Protocol & Lifecycle):**
  `server.mjs` implements MCP JSON-RPC 2.0 over `stdio` (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`) with zero diagnostic logs written to `stdout` (all logs go to `stderr`). Calling `tools/list` returns `search_documents`, `get_document`, and `list_documents` with valid JSON Schemas.
- **`REQ-2` (Document Parsing & Metadata Extraction):**
  Parsers extract clean text for `.md`, `.mdx`, `.txt`, `.html`, `.json`, `.csv`, and `.pdf` files. YAML frontmatter in Markdown/text files and `<file>.meta.json` sidecars are parsed into `title`, `category`, `tags`, `roomId`, `access`, and `metadata`. Sidecar `*.meta.json` files themselves are never indexed as standalone documents, and editing a `.meta.json` sidecar triggers re-indexing of its paired document.
- **`REQ-3` (Structure-Aware Chunking):**
  Documents are split into chunks bounded by `chunkMaxTokens` with `chunkOverlapTokens` overlap, preferring Markdown heading / paragraph / line boundaries over mid-sentence cuts, and tracking the active heading breadcrumb (`section`) per chunk plus a concise contextual header (`[Title | Section]`) for embedding quality.
- **`REQ-4` (Deterministic Sparse + Dense Vector Generation):**
  Each chunk and query produces both:
  1. A sparse lexical vector via deterministic token hashing/frequency (`sparse.mjs`, normalizing case, preserving alphanumeric identifiers like `ERR-5042` / `INC-1042`, and removing common stopwords).
  2. A dense vector via Gemini embeddings (`embeddings.mjs`), with in-memory LRU caching on query embeddings and `AbortSignal` propagation.
- **`REQ-5` (Qdrant Collection Bootstrap & Hybrid RRF Retrieval):**
  On initialization, `qdrantStore.mjs` creates the collection if missing with both `dense` and `sparse` vector configs and creates payload indexes on filterable fields. `search_documents` executes a single Qdrant hybrid query combining dense prefetch + sparse prefetch via RRF fusion (`prefetchLimit = max(20, topK * 4)`), returning top `topK` results sorted by fused score.
- **`REQ-6` (Rich Payload Filtering):**
  Filters in `search_documents` and `list_documents` translate into Qdrant `filter.must` clauses supporting: exact or prefix `folder` matching (matching both `folder === "runbooks"` and nested `"runbooks/db"`), `extension` normalization (`"md"` or `".md"`), `docId`, `category`, `tags` (`any` by default, `all` when `matchAllTags: true`), `roomId`, `access`, ISO timestamp ranges (`updatedAfter` / `updatedBefore`), and custom `metadata.<key>` matches. Invalid filter values (e.g., unparseable date) return an MCP tool error (`isError: true`) with an actionable message.
- **`REQ-7` (Startup Reconciliation & Live File Watcher):**
  `indexer.mjs` reconciles `docsDir` against existing Qdrant `docId -> contentHash` records at startup:
  - New files are parsed, chunked, embedded, and upserted.
  - Modified files (changed `contentHash`) upsert new chunks and delete any leftover chunks (`chunkIndex >= newTotalChunks` or stale doc points) atomically so stale content never leaks into search.
  - Unchanged files are skipped without calling the embedding API.
  - Files present in Qdrant but missing from `docsDir` are deleted.
  - Live `chokidar` events (`add`, `change`, `unlink`) are debounced per path (`debounceMs`) and processed through a serialized per-`docId` queue.
- **`REQ-8` (Context Window & `get_document` Inspection):**
  `get_document` retrieves ordered chunks for a `docId` filtered optionally by `section` substring or `[chunkStart, chunkStart + chunkCount)`, returning `isError: true` if `docId` does not exist in the index.
- **`REQ-9` (Path Traversal & Sandbox Safety):**
  All `docId` values and watched paths are canonicalized and verified to stay strictly inside `docsDir`; symlinks or relative paths escaping `docsDir` are rejected/ignored.
- **`REQ-10` (Graceful Degradation & Resiliency):**
  - If `GEMINI_API_KEY` is absent or the embedding call fails transiently, `search_documents` falls back cleanly to **sparse-only** Qdrant search (`mode: "sparse_fallback"`) instead of failing the live call, while logging a warning to `stderr`.
  - If Qdrant is unreachable at startup, `server.mjs` still responds to MCP `initialize`/`tools/list` without crashing, retries Qdrant connection/sync with exponential backoff, and returns an actionable `isError: true` response on `tools/call` until Qdrant recovers.

---

## 5. Edge Cases & Error Handling

| Scenario | Expected Handling |
| :--- | :--- |
| Empty `query` or non-string `query` | Return MCP `isError: true`: `"search_documents requires a non-empty query string"`. |
| `docsDir` does not exist at startup | Create `docsDir` if configurable/writable or start cleanly with 0 documents and log warning to `stderr` (never throw fatally). |
| Rapid multi-write / editor atomic temp-rename save | `debounceMs` (default 300ms) + `awaitWriteFinish` + per-`docId` serialized queue prevents partial-file reads and concurrent upsert/delete races. |
| Corrupted or encrypted/empty PDF / malformed JSON | Catch parse error per-file, log warning with `docId` to `stderr`, skip indexing that file without interrupting watcher or other files. |
| Large file / oversized document | Cap max single-file size (configurable, default `10 MB`) and skip files exceeding cap with warning log. |
| File shrinks from 10 chunks to 3 chunks on edit | Delete old points for `docId` (or points with `chunkIndex >= 3`) during re-index so chunks `3..9` cannot appear as phantom matches. |
| Dotfiles / `.DS_Store` / `node_modules` / `*.meta.json` | Ignored by watcher and startup scan. |
| Client cancels / tool call times out | `AbortSignal` cancels pending HTTP embedding/Qdrant fetches cleanly. |

---

## 6. Acceptance Criteria

1. **Pure Drop-In Compatibility:** Adding `backend/mcp-servers/doc-rag/` causes `discoverMcpServers` and `McpClientManager` to register `doc_rag__search_documents`, `doc_rag__get_document`, and `doc_rag__list_documents` automatically; removing the folder leaves all existing backend/frontend tests green.
2. **All `REQ-1` through `REQ-10` Verified via Automated Tests:**
   - Unit tests cover `parsers.mjs`, `chunker.mjs`, `sparse.mjs`, `embeddings.mjs` (LRU + AbortSignal + fallback), `qdrantStore.mjs` (payload filter builder + RRF query construction against mock Qdrant client), and `indexer.mjs` (startup hash diffing, add/modify/shrink/unlink/sidecar `.meta.json` debounce using real temp directories).
   - End-to-end stdio MCP test spawns `src/server.mjs` over `stdin`/`stdout` (with a mock/in-memory Qdrant HTTP test server) and verifies `initialize`, `tools/list`, `list_documents`, `search_documents` with filters, `get_document`, live file creation/modification/deletion reflection, and error paths.
3. **Docker Compose Integration:** `backend/docker-compose.yml` includes an optional/profiled or ready-to-run `qdrant` service with persistent volume storage so `QDRANT_URL=http://qdrant:6333` works in containerized deployments.
4. **All Checks Pass:** `backend/mcp-servers/doc-rag` test suite passes, and `backend` existing `npm test`, `npm run typecheck`, and `npm run lint` remain green.
