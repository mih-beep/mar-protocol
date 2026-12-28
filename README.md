MAR — Memory Absolute Recall
[![GitHub tag](https://img.shields.io/github/v/tag/mih-beep/mar-protocol?label=tag&color=10b981)](https://github.com/mih-beep/mar-protocol/releases)
[![npm version](https://img.shields.io/npm/v/mar-protocol?label=npm&color=10b981)](https://www.npmjs.com/package/mar-protocol)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
Verifiable, auditable, and sovereign memory for AI systems.
"Update: MAR is now officially live on npm! You can test the verifiable memory locally with npm install mar-protocol. v2.0 adds a disk store, document ingestion, an OpenAI-compatible proxy and a portable `.mar` file."

The Idea: From AI Amnesia to Auditable Memory

Large Language Models do not remember what they said. They re-read what you feed them at every turn, and what you feed them is unverified. This creates a massive cognitive burden: you have to repeat your context, re-explain your projects, and hope the AI doesn't hallucinate its own past.

"We tried to build AI like a computer: load everything into RAM (the context window). That's why it fails. The human brain doesn't work that way. We use a small working memory, and a massive long-term memory. We use attention to fetch only what is relevant. MAR applies this cognitive architecture to LLMs: a small native window (working memory), a verifiable Content Store (long-term memory), and a selection layer (attention). We didn't invent something new. We just remembered how the brain works.The best way for man to progress is to draw inspiration from the wonders of nature."


(Français : [README.fr.md](README.fr.md))

## What is MAR?

Language models do not remember. They re-read whatever the application sends them at every turn, and nothing proves that this text is what was really said. MAR keeps the memory *outside* the model, seals it, and checks it before the model sees it.

It is used at three levels, with the same memory underneath:

| You are... | You use... | |
| :--- | :--- | :--- |
| a non-developer | the local app (`npm run app`) | chat with a local model, **Memory** tab (export/import a `.mar` file), **Proxy** tab |
| a developer | the `mar` command and the TypeScript SDK | `mar chat`, `mar ingest`, `mar export`, `mar import`, `mar verify` |
| a company | the OpenAI-compatible proxy | any application that speaks the OpenAI chat API gets a bounded, verified memory without being modified |

```bash
npm install mar-protocol           # SDK + the `mar` command
npx mar --help
```

![MAR architecture](docs/diagrams/architecture.svg)

## How does it work?

Three separate roles. Mixing them up is the most common misunderstanding.

* **The RAG is the librarian (a convenience).** It decides *which* passages look relevant to the question. MAR ships a zero-configuration one (SQLite FTS5, full-text/BM25 ranking, lexical: it finds words, not synonyms) and accepts any other through the `MAR_RAG_Interface`. MAR's hashes do not guide the search.
* **MAR is the notary (cryptographic).** Every message is sealed in a checkpoint chained by SHA-256 and a Merkle tree. Whatever the librarian returns, MAR re-reads the sealed original, checks it against its proof, and rejects a passage that does not match, belongs to another session, or has no reference. The unit of verification is the **whole message**, never a fragment.
* **The cursor is the budget.** `windowSize` (default 4,000 tokens, 256 to 10,000,000) is how much text is sent to the model each turn. It is a cost, latency and memory dial, and the app warns when it is likely to saturate your RAM.

```
 question ─▶ RAG (selects) ─▶ MAR (re-reads, verifies, bounds to windowSize) ─▶ model ─▶ answer ─▶ MAR seals it
```

![The MAR cycle](docs/diagrams/cycle.svg)

## Why bound the window?

A bounded window is a budget, not a handicap. Sending less text costs less prefill, needs a smaller KV cache and answers faster; that part is arithmetic (see the benchmarks below, measured on a Celeron N4020).

There is also a quality argument, to be taken with care. Studies of long contexts (for example Liu et al., 2023, *Lost in the Middle*) show that models can use information placed in the middle of a very long prompt less reliably than information at its edges, and long prompts also contain more irrelevant text competing for the model's attention. The effect depends on the model and the task, and recent models suffer less. So the claim MAR makes is modest: **if the selection is good, a short prompt made of the right messages is often as useful as a huge one made of everything, for much less compute.** A whole turn (question + prefill + decode) very often fits in 4,000 to 32,000 tokens. Tasks that genuinely need everything at once (summarising a 300-page book in one pass) need a larger window: move the cursor, and measure on your own workload.

MAR does not make a model smarter. It makes what the model reads smaller, checkable, and cheaper.

![Complexity — O(N²) vs O(N)](docs/diagrams/complexity.svg)

> **Note on the ratio.** The chart shows the theoretical growth of the ratio
> without a capped window. In practice, the model's native window (128k) caps
> the cost per turn: once history exceeds 128k tokens, a model without MAR
> truncates or summarises instead of re-reading everything. The practical
> ratio plateaus at ~32× (128k ÷ 4k). The chart shows why bounding matters,
> not a promise of unbounded growth.

![Window vs archive](docs/diagrams/window-vs-archive.svg)

## User flow

1. **Ingestion**: `mar ingest contract.pdf` (txt, md, simple text PDF) cuts the file into passages, seals each one (hash per passage, Merkle root per checkpoint) into a library.
2. **Selection (RAG)**: for each question, the librarian proposes passages and recent messages are kept.
3. **Verification (MAR)**: each passage is re-read from the sealed store and checked, within the session's allowed libraries only.
4. **Computation (model)**: only the verified, bounded context is sent. The answer is sealed.

## Use cases

* **Individual**: months of conversation with a local model, a personal document library, one `.mar` file you can back up or move to another computer.
* **Company**: one OpenAI-compatible endpoint in front of any cloud model; several agents (a doctor, a lawyer) with separate memories, windows and libraries on the same disk store; an auditable record of what each agent was shown.
* **State / sovereignty**: memory that stays on local disks, verifiable offline, portable between systems without a vendor format (see the `.mar` file).

## The `.mar` file: your portable intelligence

A single file that contains your memory. You can copy it, send it, and import it on any MAR-compatible device. It is the end of lock-in.

```bash
mar export --all --output ~/Desktop/everything.mar   # every session in the store
mar export --session work --no-media                 # one session, media as hashes only
mar verify ~/Desktop/everything.mar                  # integrity check, imports nothing
mar import ~/Desktop/everything.mar                  # full check, then merge (never overwrites)
```

* **Format**: a compressed binary archive (ZIP container) with `manifest.json` (format version, export date, sessions with their head, media list with hashes, hash of every file, global hash), `checkpoints/<session>.jsonl` (the full checkpoint tree of each session) and an optional `media/`. It is not readable in a text editor. A global seal covers every byte: change one byte anywhere and the import is refused.
* **Media**: a message can reference an image or audio file by SHA-256 (`marMediaMessage`, `MARMediaStore`). On export you choose to embed the files (heavier) or keep only their hashes (lighter). On import each media is looked up by hash on the device, then extracted from the file, otherwise reported as *missing*: the AI knows it existed, it just cannot display it. No adapter attaches media automatically yet.
* **Whole history**: `--all` (or the checkbox in the app) walks every sealed tab of the store. Each session keeps its checkpoint tree intact. Rough size: text compresses well; about 10 to 15 MB for 10,000 messages is a reasonable expectation, to be measured on your data.
* **Import never overwrites.** New sessions are added; a session the file extends is extended; if your local copy is already ahead it is kept. If the same session ID has two different histories it is a **conflict**: the session ID is part of every checkpoint hash, so a session cannot be renamed; you keep your local version (the file's version of that session is ignored) or cancel the whole import.
* **What a valid file proves, and what it does not.** On its own, it proves the file is internally consistent and untouched since it was written. It does not prove it is the history you really held: SHA-256 is public, so someone can build another, fully consistent file and recompute every hash. The next section closes that gap with a secret key (signature, HMAC) and an outside reference (anchor).

### Making the `.mar` tamper-evident: signature, HMAC, anchor

```bash
mar keygen --out mykey                                   # mykey.key (private, mode 600) + mykey.pub
mar export --all --sign-key mykey.key --anchor -o memory.mar
mar verify memory.mar --trusted-key mykey.pub --anchor memory.anchor
mar import memory.mar --trusted-key mykey.pub --anchor memory.anchor
```

* **Ed25519 signature.** The export signs the global seal, which covers every file, every session head, the date and the agent name. The public key travels in the file, but a key found *inside* a file proves nothing about who holds it: the import only treats the file as yours when you give it the public key you know (`--trusted-key`). With a trusted key, an unsigned file, a file signed by someone else, and a file whose signature was stripped are all refused, so an attacker who rebuilds a whole consistent history still cannot produce your signature. Without `--trusted-key`, `mar verify` says so plainly: the signature proves consistency, not authorship. The private key is never written into the file; `mar keygen` creates it with mode 600 and refuses to overwrite, and `--sign-key` refuses a key file readable by other users (or use the `MAR_SIGNING_KEY` variable).
* **HMAC (regulated mode).** `MAR_HMAC_KEY=<32+ bytes> mar export --hmac ...` adds an HMAC-SHA256 of the seal; `mar verify --hmac` (same variable) requires it. Use it when both sides share a secret and you do not want to manage key pairs. An HMAC proves that someone with the key wrote the file; it cannot tell the two key holders apart.
* **External anchor.** `--anchor` (or `mar anchor file.mar`) writes a small text file with the head of every session and the SHA-256 of the `.mar`. Keep it somewhere the file's holder cannot rewrite. `mar verify --anchor` then refuses: a **rollback** (an older valid file: it stops before the anchored head), a **truncation** (an anchored session is missing), and a **different history** (the anchored head is not in the file's chain, even when the chain is perfectly consistent). A file that *extends* the anchor is accepted (it only has more turns); `--strict-anchor` demands the exact anchored bytes. `--head <session>=<hash>` does the same check for one head you noted by hand.
* **Timestamping the anchor.** An anchor proves *what*, not *when*, until a third party stamps it. With the standard RFC 3161 tools: `openssl ts -query -data memory.anchor -sha256 -cert -no_nonce -out memory.tsq`, send the `.tsq` to a timestamp authority you trust (`curl -H 'Content-Type: application/timestamp-query' --data-binary @memory.tsq <TSA url> -o memory.tsr`), keep the `.tsr`, and check it later with `openssl ts -verify -data memory.anchor -in memory.tsr -CAfile <TSA certificates>`. E-mailing the anchor to yourself or a counterparty, or committing it to a repository, gives a weaker date from the mail server or the forge. MAR does not ship a timestamp client, and these commands were not run here against a live authority.
* **Container hardening.** The reader refuses: paths with `..` or absolute paths, duplicate entries, local headers that disagree with the central directory, bytes not described by any entry, trailing or leading garbage, abnormal compression ratios (configurable `maxRatio`) and oversized contents, non-canonical JSON (duplicate keys, reordered or re-spaced text) and duplicate sessions. For `.mar`, the security suite mutates a deterministic sample of byte offsets and samples truncation points; exhaustive byte-by-byte corruption and truncation loops currently cover `MARStorage` snapshot JSON, while the `.kvc` decoder tests each byte of its envelope. This is not an exhaustive bit-flip test of every `.mar` byte.
* **What this does not give you.** A signature only proves a key signed. If the private key leaks, the signature means nothing for trust; `mar revoke` records a signed revocation so that files signed by that key are refused for use. The revocation journal is only as trustworthy as the authority that signs it. An old file with a valid signature is still valid: rollback is detected only against an anchor or a head you kept, or by the local store when you import. The date inside the file (`exportedAt`) is the signer's clock.

## Quick start

```bash
mar ingest contract.pdf notes.md                  # seal documents (library lib-default)
mar chat --model llama3.2 "What does clause 4 say?"   # Ollama + memory + documents
mar proxy --port 8080 --window-size 4000          # OpenAI-compatible proxy (OPENAI_API_KEY from the environment)
mar proxy --ollama                                # same, in front of local Ollama (no key)
npm run app                                       # local web app (Conversation / Memory / Proxy tabs)
```

### The proxy

Point any OpenAI-compatible client to `http://localhost:8080/v1` (or `http://localhost:8080/s/<name>/v1` for a named session, for clients that cannot set headers). The same proxy also speaks the **native Anthropic** and **native Gemini** APIs, over the same memory:

```bash
export MAR_ANTHROPIC_API_KEY=sk-ant-...  GEMINI_API_KEY=...
mar proxy --anthropic --gemini                 # OpenAI + Anthropic + Gemini on one port
mar proxy --anthropic --no-openai              # Anthropic only
```

| API | Endpoint on the proxy | Client setting |
|---|---|---|
| OpenAI-compatible | `POST /v1/chat/completions` | base URL `http://localhost:8080/v1` |
| Anthropic | `POST /v1/messages` | base URL `http://localhost:8080` (the SDK adds `/v1/messages`) |
| Gemini | `POST /v1beta/models/<model>:generateContent` and `:streamGenerateContent` | base URL `http://localhost:8080` |

* **Anthropic.** `system` stays a top-level field and is forwarded as sent; `messages` is replaced by the MAR context as typed content blocks; `max_tokens`, `tools`, `tool_choice`, `thinking`, `metadata` and every other field pass through. A tool loop is recognised (a `tool_result` is not a new question): the current turn, from your last real user message to the end, is forwarded intact and only the final text answer is sealed. The SSE events (`message_start` … `message_stop`) are relayed as they arrive. **Prompt caching:** `cache_control: {type: "ephemeral"}` is placed on the last block of the stable prefix, never on the variable part (RAG passages, recent exchanges, your question); if your own request already carries four cache breakpoints, MAR adds none (the API allows four). Turn it off with `upstreams.anthropic.cacheControl: false`. Anthropic caches only prefixes above a model-dependent minimum length: below it, the mark is simply ignored. Consecutive messages of the same role are merged by the Anthropic API, a documented behaviour MAR relies on at the boundary between the context and your current turn. Thinking blocks and `refusal`/`pause_turn` answers are not sealed.
* **Gemini.** `systemInstruction` (or `system_instruction`), `generationConfig`, `safetySettings`, `tools` and `toolConfig` pass through; `contents` is replaced by the MAR context (roles `user`/`model`). Streaming works with `alt=sse` and with the plain JSON-array stream. Your API key can be in `x-goog-api-key` or in `?key=`; if the proxy has its own key it replaces yours, including in the URL. Gemini has no `cache_control`: its automatic prefix caching benefits from the stable prefix, nothing is added. A request with `cachedContent` is forwarded untouched. Gemini also offers an OpenAI-compatible endpoint (`https://generativelanguage.googleapis.com/v1beta/openai`) which the OpenAI route can use as upstream.
* **Same rules everywhere.** History with images, attachments or tool calls is forwarded untouched and unremembered (`x-mar-passthrough`); the current turn's images and tools go through; errors from the upstream are relayed as they are and seal nothing; a client that disconnects mid-stream seals nothing; one memory serves all three dialects (a conversation started through OpenAI can continue through Anthropic).
* **Not validated against the real services.** The three dialects are tested against protocol-level fakes that imitate the documented formats (JSON, SSE, tools, images, cache marks, errors). Run your own acceptance test against the real Anthropic and Gemini endpoints before relying on it.

* The proxy only touches `messages`. `tools`, `tool_choice`, `functions`, `function_call`, `response_format`, `stream_options` and every other field go through unchanged. Images and audio in the **current turn** go through untouched; other `/v1/*` routes (models, embeddings, audio...) are relayed as-is.
* **Streaming** (`text/event-stream`) is relayed chunk by chunk, with no buffering; a copy is parsed to seal the final answer. A client that disconnects mid-stream seals nothing.
* **Prompt caching.** OpenAI and Anthropic cache the *beginning* of a request. The context is therefore built in two parts: a **stable prefix** (system prompt + history in aligned blocks, identical from one turn to the next, growing only when a block completes) then a **variable part** (latest exchanges, RAG passages, your question). The RAG never touches the prefix. `--cache-control` adds `cache_control: {type: "ephemeral"}` on its last message for Anthropic-style upstreams (not validated against a real Anthropic endpoint; do not enable it for OpenAI).
* The memory is MAR's: the history the client re-sends is replaced by the verified context. A conversation whose *earlier* turns contain images or tool calls is forwarded untouched and unremembered (`x-mar-passthrough` says why), rather than silently losing them (`nonTextHistory: 'drop'` changes that choice).
* **Client's key mode** (`mar proxy --passthrough-auth`): the proxy holds no provider key. The client's own `Authorization` (or `x-api-key`) goes through unchanged and is never stored. If you also set `MAR_ACCESS_TOKEN`, the client sends the proxy's token in the `x-mar-access-token` header instead, and that header is never forwarded upstream. Not compatible with `--ollama` or with a configured key.
* **Security**: listens on 127.0.0.1 only, rejects foreign `Host` headers, requires `application/json`, answers CORS preflight only for origins you list. If you configure an API key, add `MAR_ACCESS_TOKEN`, otherwise any local program can spend your key. Plain HTTP, no TLS.

## Compatibility note for 4.0 (read first)

* **MAR 3.x does not read `.mar` files written by 4.0.** They carry `integrityVersion: 4`, which 3.x does not recognise, so it reports them as altered. Upgrade every reader to 4.0 before sending it a 4.0 file. Files written by 2.x and 3.x are still read by 4.0, without migration.
* **"`.mar` verified" means the header and the envelope are intact at import.** The full KV cache blob is decoded only when it is re-injected into an engine (see `docs/KVCACHE.md`). Nothing is decoded in full at import.
* **Session names**: new sessions are written in lowercase. An API or proxy client that creates a session with an uppercase letter now gets a 400 (`invalid_session`): this is a breaking change for such clients. Existing sessions are read as they are and never renamed. A new name that differs from an existing one only by case gets a 409 (`session_case_collision`). Importing an old `.mar` keeps its session names; only a case collision with a session already present is refused, before anything is written. `mar doctor` lists such collisions in the local store and, with `--app`, in the web app's store.

## What's new in 3.0 (optional features, read the limits)

### Optional KV cache sealing

`mar seal-kvcache` captures the KV cache of a document from a local llama.cpp server (slots), wraps the engine's bytes in a MAR envelope and binds it to the model fingerprint (SHA-256 of the GGUF, chat template and exact system prompt). The cache is **optional**: if anything changes, it is ignored without error and the source is re-read. The `.mar` stores only the cache's fingerprint by default; embedding the bytes is opt-in (`mar export --with-kv`, with a warning above 500 MB). The SHA-256 proves the stored bytes are intact, not that a recomputation would produce the same bytes. The envelope (version 3) binds the engine's runtime configuration (context length, RoPE scaling, LoRA adapters, KV format); a version 2 envelope is still read but never reinjected. "`.mar` verified" means the header and the whole envelope are intact at import; the KV blob itself is decoded and checked only at injection. vLLM is not supported. Details, binary layout and measurements: [docs/KVCACHE.md](docs/KVCACHE.md).

### Local sync, revocation and multi-signature

- `mar sync a.mar b.mar -o merged.mar` merges two local files into a **new** file. It never overwrites an input, needs no network, and asks you to choose on conflict.
- `mar export --sign-key k1.key --sign-key k2.key` signs with several keys; `mar verify --trusted-key k1.pub --trusted-key k2.pub --threshold 2` requires two distinct trusted signatures.
- `mar revoke <key.pub> --authority-key authority.key` appends a chained, signed revocation. A file signed by a revoked key is refused for use; its integrity is not affected.

### RFC 3161 timestamp

`mar anchor-tsa memory.mar --url <tsa>` writes `memory.mar.tsr`, and `mar verify memory.mar --tsa memory.mar.tsr` checks it against the manifest. The default TSA is `https://freetsa.org/tsr`, overridable with `MAR_TSA_URL`. Tokens were checked with `openssl ts` against locally produced responses; no live TSA was queried.

### Auto-Intelligent window

`--auto-window` on `mar chat` and `mar proxy` proposes a window between 2k and 32k tokens from the task. It proposes; an explicit `--window-size` always wins.

### Android app (built in CI; run on one real device, limited scope)

`app-android/` is a Capacitor application with an embedded Node runtime. Its logic is tested. The v0.7 APK builds in CI, and it was installed and run on a real Android device on 18 December 2026. That test covers only this: the app opens, the proxy starts, and the light RAG (SQLite FTS5) is active. Not yet tested: a real chat exchange with a model, the statistics, and a real `.mar` export and import. See [app-android/README-android.md](app-android/README-android.md).

#### Full APK (with the embedded semantic RAG)

The release APK is meant to bundle the local semantic model. CI downloads it during the build with `app-android/scripts/fetch-model.mjs`, and the build fails if the model is missing. This step has not yet run on GitHub Actions, and the on-device behaviour is not verified. Expected APK size: about 280 MB (an estimate, to confirm in the CI log). See [app-android/README-android.md](app-android/README-android.md).

#### Download the APK (test build)

Pushing a tag named `android-v*` (for example `android-v0.1`) runs `.github/workflows/android.yml`. It builds a debug APK and attaches it to the GitHub release of that tag, marked as a pre-release. This is a test build, not signed for distribution.

```bash
git tag -a android-v0.1 -m "APK de test" && git push origin android-v0.1
```

Compatible clients: the app runs the proxy on the device itself (`http://127.0.0.1:8080/v1`, OpenAI-compatible API). Any client on that same device configured with an OpenAI-compatible base URL can connect to it. The APK intercepts nothing. Intercepting the Claude, ChatGPT or Gemini apps on Android (VPN and certificate authority) is planned for v3.2 at the earliest.

Built by CI on the tag `android-v0.7`. Installed and tested on one Android device on 18 December 2026, within the scope stated above. The "In numbers" screen stays empty until the first exchange with a model.

#### Download the desktop app (test build)

`app-desktop/` runs the same interface as `npm run app` in an Electron window, on Linux, Windows and macOS. The server runs inside the app, on `127.0.0.1` only. Pushing a tag named `desktop-v*` (for example `desktop-v0.1`) runs `.github/workflows/desktop.yml`. It builds an AppImage and a deb (Linux), an NSIS installer (Windows) and a dmg (macOS), and attaches them to the GitHub release of that tag, as a pre-release. The installers are not signed: Windows may show a SmartScreen warning and macOS may block the app. To run from source, see [app-desktop/README-desktop.md](app-desktop/README-desktop.md).

```bash
git tag -a desktop-v0.1 -m "Application de bureau de test" && git push origin desktop-v0.1
```

Status: the desktop workflow is green on tag `desktop-v0.6` (v4.1.3) and produces the installers. Each installer has not been tested on every operating system.

#### iOS: not officially supported

The Capawesome Node plugin does support iOS, through Swift Package Manager, so a port is technically possible. It is not provided here. Distributing on iOS means the App Store: USD 99 a year, Apple's review, a justification for embedding a Node runtime, and no simple installation like the Android APK (testers need a developer account or TestFlight). No Apple developer account has been created. The decision: Android and desktop are enough for now. iOS forks are welcome: the protocol specification is enough to write a compatible client. See [docs/PROTOCOL.md](docs/PROTOCOL.md).

#### Browser extension: MAR Observer (experimental, observation only)

`extension/` is a Manifest V3 extension. It observes the last question and answer on claude.ai, chatgpt.com and gemini.google.com once the answer is complete, and seals each exchange in a SHA-256 hash chain kept in the browser. It sends nothing, rewrites no request, and does not reduce tokens or quotas. The chain is unsigned: it shows that the journal was not changed, not who wrote it. Its page selectors are unverified and it has not been run in a real browser. Verify an export outside the browser with `node extension/tools/verify-journal.mjs <file>`. Details and limits: [extension/README.md](extension/README.md).

## Semantic RAG (optional: local model or Ollama)

MAR can retrieve passages by meaning, not only by keywords. The default engine is a local model, `multilingual-e5-small` (about 118 MB, ONNX, no network), which runs on your computer. On Android it is not verified yet (see Honest limits). [Ollama](https://ollama.com) remains available as an advanced option, using your own server. It is off by default: until an engine is turned on, MAR keeps its keyword search. Each retrieved passage is checked against the sealed message before it is shown. See [docs/RAG.md](docs/RAG.md) for the setup and the limits.

## Language / Langue

The MAR App (and the desktop app, which shows the same page) is available in **French** and **English**, and in nothing else for now. On first launch it follows your browser language: French if it starts with `fr`, English otherwise. Change it in **Settings** (bottom of the left sidebar, in beginner and expert modes alike). The choice is kept in the browser, and the page reloads to apply it.

Scope, precisely:
- Translated: every text of the page, the messages it shows, the search-engine descriptions, and the errors the server reports. The server sends a stable `code` next to its French message, and the page translates the code.
- Not translated yet: the messages that come from the MAR SDK's integrity checks (for example a broken chain) and the technical details they quote. The Android app has its own interface, which is still French only. Documentation files other than these READMEs stay in English or French as they are.
- The API keeps its French `error` field for existing callers; new callers can use `code` and `kind` instead.

## Honest limits

* **The browser extension has not run in a real browser.** Its page selectors are unverified (`extension/adapters.js`), and the sealed journal is stored in clear text in the browser profile. Its logic and its guard rails are tested under Node only.

* **Semantic search on Android is not verified.** The local model is embedded in the APK, but its engine (`@huggingface/transformers` through `onnxruntime-node`, a native binary) has not been loaded on a phone. Keyword search (FTS5) stays active.

* **The store is on disk** (`MARDiskStore`: `index.jsonl`, `checkpoints/`, `content/`, lazily read, bounded RAM; measured with `npm run bench:disk`: 100,000 messages, store RAM about 0.4 MB after a verified tail read, about 3 MB after reading the whole history). It is **single-writer**: one process at a time per directory. The first verification of a very long chain reads every checkpoint once (O(depth)); later turns are O(1).
* **The default RAG is basic**: lexical full-text (SQLite FTS5 through Node's built-in `node:sqlite`, Node ≥ 22.5, still flagged experimental). It does not find synonyms. Plug a vector RAG through `MAR_RAG_Interface` for semantic search.
* **PDF ingestion is minimal**: text-based, unencrypted PDFs with ordinary fonts. Scanned PDFs, encrypted PDFs and some font encodings are refused with a clear message, never ingested as garbage.
* **The proxy is plain local HTTP** and covers the OpenAI *chat completions*, Anthropic *messages* and Gemini *generateContent* APIs (not the OpenAI *responses* API, not Anthropic batches or Gemini's explicit caching). It was tested against protocol-level fakes in the test suite; it has not been validated here against the real services, nor against real Chatbox, Open WebUI or Cursor sessions. Some hosted clients call the API from their own servers and therefore cannot reach `localhost` at all.
* **MAR proves consistency, not truth.** A chain proves a state was not altered. Authorship needs a signature checked against a key you know (`--trusted-key`); freshness needs an anchor you kept elsewhere; the date needs a third-party timestamp. None of it says the model's answers are correct.
* **The audit folder is a record, not a witness** (see the next section): the model name is the one in the request, the input is what the proxy declares it sent.
* **Sync is local.** `mar sync` merges two files on one machine. There is no network sync between devices. Revocation records the authority's claimed date: removing the last lines of the journal cannot be detected without an external anchor. Licensing is out of scope.
* **KV cache sealing is not validated on a real llama.cpp server or real model** (only against a fake server in the test suite). vLLM is not supported. The "KV Cache" toggle of the Android app and the `kvAccel` proxy option have no effect until an engine exposes its cache.

## The audit folder: see what the AI read and answered

A checkpoint seals the question and the answer. It does not seal the system prompt, the RAG selection or the choice of recent messages that were actually shown to the model. The proxy therefore keeps a **turn journal** (`<dir>/turns/<session>.jsonl`, hash-chained, tied to the checkpoint that seals each answer; `--no-audit-log` turns it off), and the audit folder turns it into something a human can read, without parsing JSONL or opening a ZIP:

```bash
mar export --all --with-audit --sign-key mykey.key --anchor -o memory.mar   # also writes memory.audit/
mar audit memory.mar --out review.audit                                      # from a .mar (and the journal, if you have it)
mar audit memory.mar --verify memory.audit --trusted-key mykey.pub           # regenerate and compare, byte for byte
```

```
memory.audit/
  index.md              file, hashes, sessions, declared models, verification result
  session-<id>.md       turn by turn: metadata, input actually sent, output, checks
  turns/<id>.jsonl      the raw chained journal (machine-readable copy)
  audit.manifest.json   hash of every file, of the .mar and of the journal heads; signed if you give a key
```

For each turn the file shows: time, session, model, parent and current checkpoint hashes; the **input as sent** (system prompt, stable history, the exact RAG passages injected, the latest messages, your current turn) with its SHA-256; the **output** (answer and tool calls); and a status: *Vérifié / Intègre*, *Rejeté / Altéré* with the reason, or *entrée non journalisée* when only the sealed question and answer exist (turns sealed before the journal, or outside the proxy). Answers that ask for a tool are journaled in their own section: MAR seals only final text answers.

* **Derived, not trusted.** The folder is regenerated from the `.mar` and the journal; `mar audit --verify` rebuilds every file and compares bytes, so an edited Markdown file is caught even if someone rewrites the manifest. Sign the manifest and put its hash in the anchor (`--with-audit --anchor` does) to catch a journal that was rewritten and re-chained wholesale.
* **What it proves.** Questions, answers and their order are exactly the sealed content. For journaled turns: the recorded input matches its hash, is bound to the checkpoint, the recorded question and answer equal the sealed ones, and each context message is found in the sealed content (RAG passages from documents are found in the sealed library, when the library is in the file).
* **What it does not prove.** That these bytes are what the model really received (it is the proxy's own record; the model is not a witness); which model answered (the name comes from the request, and no checkpoint binds it); the time (local clock). Images are replaced by their hash in the record. Without a signature and an anchor, nothing says the journal is the one the proxy wrote.

---

## 🔍 From Black Box to Glass Box: MAR and the AGI Trust Problem

As the industry races toward AGI (Artificial General Intelligence), we face a fundamental crisis: **The Black Box problem.** 

If an AGI becomes smarter than us in medicine, law, or strategy, but we cannot understand *why* it made a specific decision, we cannot trust it. We cannot deploy it in critical sectors. Just like chess grandmasters who refuse to play an AI's move if they cannot comprehend the logic behind it, humanity will reject an intelligence it cannot audit.

MAR does not try to open the neural network's "black box" (the billions of parameters). Instead, **MAR turns the AI's memory into a "Glass Box."**

### Separating "How it thinks" from "What it read"

To trust an AGI, we must separate two distinct problems:
1.  **The Reasoning (The Model):** How the neural network processes information. This remains a mathematical black box.
2.  **The Memory (The Context):** What the AI actually read to make its decision. 

Before MAR, the context window was just a temporary, unverified text buffer. If the AI said, *"You told me the code was 4242 yesterday,"* you had to *hope* it wasn't hallucinating. You had no mathematical proof. 

With MAR, the context is cryptographically sealed. Before the model reads a single token, MAR verifies the SHA-256 hash against the Content Store. 

### The "Truth Serum" for AGI

With MAR, the AGI cannot hallucinate its own past. 
*   If the data was tampered with, the Merkle chain breaks, and MAR rejects it.
*   If the hash matches, the AI is reading *exactly* what was recorded, untampered.

When a doctor uses an AGI to prescribe a treatment, MAR can prove *exactly* which medical records the AI consulted. When a lawyer uses an AGI to draft a contract, MAR can prove which version of the text was analyzed. 

The human remains in control. The human can audit the exact 4,000 verified tokens the AI used to make its decision. **We don't need to understand the math of the Transformer to trust the output; we just need to verify the integrity of the input.**

MAR doesn't just make AI local and infinite. **It makes AGI auditable, and therefore, acceptable for humanity.**

MAR gives AI a memory that proves itself. It operates on two fundamental layers: The Recto (User Experience & Local Multi-Agent) and The Verso (Cryptographic Proof & Compliance).

---

🟢 The Recto: Infinite Context, Local Multi-Agents, Zero Mental Load

· Persistent Memory: Chat for months. The AI never forgets your backstory, your code preferences, or previous decisions.
· Local Multi-Agent Sync (Connected Tabs): Run a coding agent, a writing agent, and a research agent simultaneously on your local machine. They share the same verifiable memory substrate. What is said in one is instantly verifiable by the other—no messy copy-pasting, no cloud required.
· Ultra-Low RAM Footprint (Active & Inactive Windows): An inactive agent in the background consumes virtually zero RAM. It becomes a simple 32-byte pointer in memory, rehydrated from the disk on demand and verified before use. This makes running multiple agents on consumer hardware (like a standard laptop) finally viable.
· Decoupled Context Cost: You no longer need to re-read 100k tokens of history to the model. Through bounded selection, the AI only reloads the exact memory it needs. (Note: MAR does not magically expand the model's attention window; it provides the verified infrastructure to fetch and inject only what is necessary).

---

🔴 The Verso: The Cryptographic Fortress (Institutional Trust)

· Absolute Auditability: Every state (conversation, agent tab, document, fact) is sealed in a checkpoint chained to its parent via SHA-256 and Merkle trees.
· Tamper-Proof: A restored state is compared against its cryptographic fingerprint. Any alteration—accidental or malicious—is instantly detected before the model even sees it.
· Identity over Content: A checkpoint proves identity, not the content itself. The sealed text is entrusted to a content store. MAR re-verifies that the content matches the cryptographic proof before rendering it.
· v1.3.0 Additions (New):
  · Ed25519 Signatures: Checkpoints can be signed asymmetrically. The verifier only needs the public key.
  · External Anchoring: Interfaces to anchor a checkpoint hash to a third party (e.g., RFC 3161 timestamping) to prove when it was sealed.
  · Regulated Mode: A hardened wrapper (MARRegulatedStorage) with mandatory HMAC keys (≥32 bytes) and rigorous read-after-write audits for healthcare, law, and public sectors.

---
## MAR App: a local reference interface

`app/` is a **host application** that uses the MAR SDK; it does not modify it. It gives a non-developer the full loop: pick a model, chat, close, reopen, and the conversation is read back from the verified chain.

```bash
git clone https://github.com/mih-beep/mar-protocol && cd mar-protocol
npm install
ollama serve            # Ollama must be installed and running
npm run app             # then open http://127.0.0.1:8787
```

What it does today:
- Chat through the Ollama adapter (`MAROllama`), one sealed checkpoint per exchange, sessions persisted in `data/app/sessions.json` and re-verified at start-up (a tampered file refuses to load).
- Session list; each reopened conversation is rebuilt from the verified chain, with a "verified / invalid chain" badge.
- Upload of quantized `.gguf` files: streamed to disk, GGUF signature checked, SHA-256 computed on the fly and compared with an expected digest if you give one, size capped, then registered in Ollama (blob push + create). The model is then selectable in the chat.
- Optional regulated mode: set `MAR_HMAC_KEY` (32 bytes or more) and the state file is authenticated.

What it does not do (yet):
- **It is a local web app, not an installable desktop package.** Wrapping it in Tauri/Electron is future work.
- **Ollama is a separate install.** llama.cpp is not embedded, and only Ollama is supported.
- Context selection is "the most recent messages within the budget"; semantic retrieval is a plug-in point (`select`), not shipped.
- No upload resume after a connection drop, no authentication (single user, `127.0.0.1` only; it also rejects foreign `Host` headers and requires a custom header on writes). Do not expose it on a network.
- Each save rewrites the whole state file, so very long histories get slower to persist.
- The GGUF registration path follows Ollama's blob/create API and is tested against a fake Ollama server, not against a real one.

`app/` is not part of the published npm package (`files` lists `dist`, `docs` only); it ships in the repository.
("Note: The app/ is a reference implementation using Ollama for ease of setup. The MAR SDK itself is engine-agnostic and can be plugged into vLLM, llama.cpp, or any OpenAI-compatible endpoint via the examples/engines/ adapters.")
## The Physics of MAR: Measured Benchmarks

MAR does not ask you to believe its promises; it provides the tools to measure them. Using `npm run bench:ratios`, you can see exactly what happens to your hardware when MAR is introduced.

Here is the actual output measured on a low-end consumer CPU (**Intel Celeron N4020 @ 1.10GHz**), simulating a long conversation of ~100,000 tokens.

### 1. The Economic Impact (Prefill & KV Cache)

| Metric | Without Selection | With Bounded Selection + MAR | Impact |
| :--- | :--- | :--- | :--- |
| **Prefill tokens per turn** | 100,672 | 3,993 | **25.21x less computation** |
| **KV Cache (Active Agent RAM)** | 12.3 GB | 499.1 MB | **Fits on a standard laptop** |

*(Note: MAR does not magically reduce the prefill of the selected text. The bounded selection does that. MAR guarantees that the selected text is exactly what was recorded, untampered.)* 
(Note: 104.5 bytes is the size of the JavaScript object holding the pointer in the heap, not the total memory footprint of a suspended agent).

### 2. The Memory Footprint (Active vs. Inactive Agents)

| Measured Metric | Value |
| :--- | :--- |
| History kept in plain RAM (JS Heap) | 427.5 KB |
| **Pointer usable by `restoreTab` (Inactive Agent)** | **104.5 bytes** |
| Full rehydration from disk (Read + Verify) | 132.65 ms (for a 600.8 KB state file) |

*   **Impact:** An inactive agent in the background consumes virtually zero RAM (104 bytes). You can run dozens of multi-agent tabs on a Chromebook without crashing.

### 3. The Cryptographic Cost (Auditable Verification)

| Measured Metric | Value |
| :--- | :--- |
| SHA-256 Hash Rate (CPU limit) | 431 MB/s |
| Verified re-read of the *selection* + chain | 5.288 ms |
| Verified re-read of the *entire* history | 55.89 ms |

*   **Impact:** Cryptographic verification is **10.6x faster** than re-reading the whole history, and it takes only milliseconds. Security does not slow down the AI.

To reproduce these results on your own hardware, run:

"```bash
npm run bench:ratios -- --history-tokens 100000 --select-tokens 4000 --markdown"
## 🎮 The "Living Memory" Game Genre

For decades, game designers have dreamed of **Living Memory Games**: text-based RPGs, economic simulations, or AI-driven MUDs (Multi-User Dungeons) where the world evolves indefinitely, and NPCs *actually remember* you for months or years. 

Until now, this genre was **mathematically impossible**. Not because the AI wasn't smart enough, but because of **the bill**. 

### The "Impossible Bill" of the Past
In a traditional AI game, every single action requires the model to re-read the entire history of the session (the Prefill). 
*   **Turn 10:** 5,000 tokens to read. Cheap.
*   **Turn 1,000:** 500,000 tokens to read. Expensive.
*   **Turn 10,000:** 5,000,000 tokens. The context window is blown, the server crashes, and the API bill bankrupts the studio.

### The MAR Solution: Infinite Worlds, Zero Context Bloat
MAR decouples the **Cost of Memory** from the **Length of the Game**. 

Because MAR stores the world state on disk and only injects the exact cryptographic fragments the AI needs via its hash pointer, the cost of a conversation at Turn 10,000 is **exactly the same** as at Turn 10.

| Game Requirement | Traditional AI Architecture | MAR-Powered "Living Memory" Game |
| :--- | :--- | :--- |
| **World Persistence** | The game forgets quests, NPCs, and player choices after the context window fills up. | **Infinite Persistence:** The world state is stored on disk. The AI only fetches the specific lore it needs. |
| **API Cost** | O(N) cost. The longer the player stays, the more expensive it gets. Eventually, unplayable. | **O(1) Context Cost:** Bounded selection means the bill stays flat, whether the player is on Day 1 or Day 1000. |
| **NPC Integrity** | The AI hallucinates past events, or players gaslight the AI into giving them infinite gold. | **Cryptographic Truth:** Every game state is sealed in a Merkle tree. The AI *cannot* forget, and the player *cannot* cheat the save file. |
| **Local Hosting** | Requires massive cloud servers to maintain the KV cache for thousands of players. | **Runs on a Laptop:** Inactive players drop to a 104-byte pointer. Host entire campaigns locally. |

### The Vision: The "Westworld" of Text Games
With MAR, you can build a game where an NPC remembers that you stole their sword 6 real-world months ago, and they have been plotting their revenge ever since. 
You can build an economy where every transaction is cryptographically auditable by the players themselves. 

MAR doesn't just make AI cheaper; it unlocks entirely **new categories of interactive entertainment**. 

Where Does MAR Fit in the AI Ecosystem?

MAR is not an inference engine, and it is not a RAG system. It is a cryptographic memory layer—a brick that plugs into your existing stack.

| Component | What it does | How MAR interacts with it |
| :--- | :--- | :--- |
| **Inference Engines** (Ollama, vLLM, llama.cpp) | Generates the text. | MAR provides the verified context to feed into it. It does not replace the engine. |
| **RAG** (Retrieval-Augmented Generation) | Fetches relevant documents via embeddings. | MAR secures the *result*. The RAG fetches it, MAR proves it hasn't been tampered with. |
| **Agent Schedulers** (LangChain, AutoGen) | Manages the workflow and tool usage. | MAR acts as the persistent, auditable state machine for the agents. |
| **Cloud Providers** | Hosts the heavy compute. | MAR allows you to move the state (memory) to the local disk, reducing cloud dependency. |
---

Where MAR Fits: A Brick, Not a Stack

MAR does not replace any part of an AI system. It plugs into the universe that already exists: retrieval (RAG), schedulers and routers, inference engines, agent frameworks, tools, summarizers, prompt caches, everything that makes up an AI. It gives each of them a memory whose state can be proven and restored exactly.

· RAG and context selection: the retriever or router still decides what is relevant. MAR makes that selection verifiable: whatever is reinjected can be shown to come from the sealed state, unchanged.
· Schedulers and agents: seal a checkpoint after each step. After a failure, resume from the last verified step instead of starting again from zero.
· Inference engines: the state lives outside the engine. src/adapters/mar-ollama.ts is a reference adapter for Ollama; other engines follow the same pattern.
· Tools and applications: any component can seal what it produces and verify what it receives.

What MAR does not do here: it does not choose what is relevant, it does not run inference, and it does not replace the router, the model or the tools. The integration goes one way: MAR is plugged into an existing system, not the other way around.

---

The 4 Invariants

MAR is built by engineers, for engineers. We believe in explicit limits.

| MAR Guarantees | MAR Does NOT Do |
| :--- | :--- |
| **A restored state is identical** to the sealed state (detects any alteration). | It does **not** expand the model's attention window. Recalling ancient content requires the content store and targeted reinjection. |
| **A checkpoint is verified** by a single hash without re-reading the sealed content. | **Verifying a chain costs O(depth)**, not constant time. It does not contain the state in the hash. A hash proves; it does not restore. |
| **Atomic Writes:** Exclusive temp file, fsync, rename, directory fsync (POSIX), and `.bak` fallback. | It does **not** authenticate by default. Without a key or signature, anyone can recalculate a consistent chain. Enable HMAC or Ed25519 to secure it. |
| **Bounded RAM:** An inactive agent holds only one checkpoint pointer in memory. | It does **not** handle revocation, nor does it include a licensing mechanism. |
| **Hardened Save:** `MARRegulatedStorage` re-reads and audits the file before confirming a successful save. | It does **not** guarantee rename durability on Windows (directory fsync is not executed there). Hardware power-outage testing is left to your target deployment. |

The full format specification is available in docs/PROTOCOL.md.

---

Quick Start

```bash
npm install
npm test # 84 tests
npm run example
```

```typescript
import { MARAgent, MARContentStore, marVerifyChain } from 'mar-protocol';

// The content store: the checkpoint proves the content, it doesn't contain it.
const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });

agent.addMessage('session-1', 'My test code is 4242.');
const first = agent.createMemoryCheckpoint('session-1', 'first exchange');

agent.addMessage('session-1', 'What is my code?');
const head = agent.createMemoryCheckpoint('session-1', 'question');

marVerifyChain(head, store.lookup); // true
store.fullHistory('session-1'); // Returns verified messages
```

---

Modules

Module Role
src/mar-core.ts The 4 invariants: fingerprints, diffs, Merkle, checkpoints, chain verification.
src/mar-storage.ts Atomic persistence (guaranteed durability on POSIX), backup copy, optional HMAC authentication.
src/content-store.ts The sealed content, re-verified upon reading against its proof.
src/adapters/mar-agent.ts One checkpoint per tab, synchronous sealing (createMemoryCheckpoint) or asynchronous (createMemoryCheckpointAsync), eviction (closeTab), rehydration (restoreTab), and session linking (linkSession). Tabs remain separate: each has its own chain.
src/adapters/mar-local.ts Indexes the user's files by path, fingerprint, and timestamp, without copying the content.
src/adapters/mar-ollama.ts Reference adapter for Ollama (native /api/chat): verified history in, one checkpoint per turn out. See Reference Adapter: Ollama.

---

Linking Sessions

linkSession connects the genesis of one session to the head of another. Nothing is copied: the linked session keeps its own chain, and its first checkpoint carries the parent head's fingerprint.

```typescript
import { MARAgent, MARContentStore } from 'mar-protocol';

const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });

agent.addMessage('work', 'Project: the test code is 4242.');
const head = agent.createMemoryCheckpoint('work', 'work session');

agent.linkSession('continuation', head.hash);
agent.addMessage('continuation', 'Let us resume the project.');
agent.createMemoryCheckpoint('continuation', 'work continuation');

store.fullHistory('continuation'); 
// ['Project: the test code is 4242.', 'Let us resume the project.']
```

· What linking does: It proves that the continuation session descends from the exact head of work, and fullHistory re-reads the history of both sessions by re-verifying each content.
· What it doesn't do: It doesn't give memory to the model. A model only re-reads what is reinjected into it. It is up to the application to take the messages returned by fullHistory and place them in the model's context at each turn. Linking does not merge tabs, and it is only kept in RAM before the first checkpoint: after a restart, re-register it if nothing has been sealed yet.

---

Reference Adapter: Ollama

One adapter, deliberately minimal, to show how MAR plugs into a real inference engine. It uses the native Ollama API (POST /api/chat) through the built-in fetch, with no extra dependency.

```typescript
import { MAROllama, MARContentStore, MARStorage } from 'mar-protocol';

const storage = new MARStorage('./session.json');
const store = new MARContentStore();
const saved = await storage.load();           // throws if the file is corrupted
if (saved) store.importState(saved);

const mar = new MAROllama({ model: 'llama3.2', store, budgetTokens: 2000 });
const turn = await mar.chat('work', 'My test code is 4242.');
await storage.save(mar.store.exportState());  // persistence stays under your control
console.log(turn.text, turn.promptTokens);    // prompt tokens as measured by Ollama
```

· Before each call, the history is re-read and re-verified (chain and Merkle roots). The role of each message (user or assistant) is sealed with it, so changing a role is detected.
· The context sent to the model is the most recent messages that fit the budget. Replace it with your own selection (a RAG, a router) through the select option.
· If the Ollama call fails, nothing is sealed and nothing is left pending: the next turn works normally.
· Limits: the budget is an estimate (bytes / 4); the adapter does not persist anything by itself; it covers the native Ollama API only (llama.cpp is not supported by this adapter); one turn at a time per tab.
· Try it without Ollama: npx tsx examples/ollama-chat.ts --fake "Hello".

---

Not Included in This Version

· The inference engine and routing to it. The SDK does not perform inference. It provides the state to be preserved and the proof of that state. The Ollama adapter calls an engine that you run yourself.
· Other adapters (only the Ollama reference adapter is included) and structured working state. They are not included in this version.
· Differential compression and storage deduplication. The content store keeps complete messages.
· A cryptographic link between a checkpoint and a model. modelFingerprint is informative: it enters neither the hash nor the verification.
· Guaranteed durability on Windows. The directory fsync is not executed there.
· Hardware validation. A power outage on a real target (eMMC, SD) has not been tested. The write sequence is standard, but it deserves a campaign on your hardware.

---

Executable Examples

Short programs in examples/ showcase SDK usage. They use the code from src/ and a dummy model: the SDK contains no inference engine.

Example What it shows Run
integrity.ts An alteration of the state file is detected upon reload. The healthy .bak is used. If both files are altered, loading fails. npx tsx examples/integrity.ts
persistent-memory.ts A conversation resumes after three restarts, and one tab can be linked to another. npx tsx examples/persistent-memory.ts
agent-relay.ts What a verified chain proves between two agents, and what it doesn't prove without an external anchor. npx tsx examples/agent-relay.ts
verify-log.ts Audit tool: verifies a state file and displays the chain of each session. Exit code 0, 1, or 2. npx tsx examples/verify-log.ts <file.json>
ollama-chat.ts A conversation with Ollama whose memory is sealed and survives restarts. --fake runs without Ollama. npx tsx examples/ollama-chat.ts [--fake] "message"

| Example | What it shows | Run |
| :--- | :--- | :--- |
| `integrity.ts` | An alteration of the state file is detected upon reload. The healthy `.bak` is used. | `npx tsx examples/integrity.ts` |
| `persistent-memory.ts` | A conversation resumes after three restarts, and one tab can be linked to another. | `npx tsx examples/persistent-memory.ts` |
| `ollama-chat.ts` | **(v1.3)** A real chat loop with a local LLM (Ollama). Proves the MAR-Ollama adapter. | `MAR_ENGINE=ollama MAR_MODEL=llama3.2 npx tsx examples/ollama-chat.ts` |
| `agent-relay.ts` | What a verified chain proves between two agents, and what it doesn't prove without an external anchor. | `npx tsx examples/agent-relay.ts` |
| `verify-log.ts` | Audit tool: verifies a state file and displays the chain of each session. | `npx tsx examples/verify-log.ts <file.json>` |
| `bench/bench.ts` | **(v1.3)** Honest benchmark measuring MAR overhead, exact restoration, and failure-recovery fractions. | `npm run bench` |
---

Security, License & Contributing

· Security: See SECURITY.md. Please report vulnerabilities privately.
· Contributing: See CONTRIBUTING.md. Any modification to the core requires a dedicated review.
· License: Dual licensing:
  1. AGPL-3.0 for free usage. A distributed product integrating MAR must publish its code under AGPL-3.0.
  2. Commercial License for integration into a closed-source product or a hosted service whose modified code is not published. See LICENSE-COMMERCIAL.md.

