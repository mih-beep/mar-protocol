# MAR — Memory Absolute Recall

[![GitHub tag](https://img.shields.io/github/v/tag/mih-beep/mar-protocol?label=tag&color=10b981)](https://github.com/mih-beep/mar-protocol/releases)
[![npm version](https://img.shields.io/npm/v/mar-protocol?label=npm&color=10b981)](https://www.npmjs.com/package/mar-protocol)
[![CI](https://github.com/mih-beep/mar-protocol/actions/workflows/ci.yml/badge.svg)](https://github.com/mih-beep/mar-protocol/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)

**Verifiable, auditable and portable memory for AI systems.** MAR keeps a conversation's memory outside the model, seals it with SHA-256 hashes and Merkle chains, and checks it before the model reads it. The whole memory can be exported as a single `.mar` file.

(Français : [README.fr.md](README.fr.md))

## Contents

- [What MAR is](#what-mar-is)
- [Status](#status)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Chains and agents](#chains-and-agents)
- [The `.mar` file](#the-mar-file)
- [Tamper evidence](#tamper-evidence)
- [Glass box: what the AI read](#glass-box-what-the-ai-read)
- [The proxy](#the-proxy)
- [Apps](#apps)
- [Semantic search](#semantic-search-optional)
- [Command line](#command-line)
- [Language](#language)
- [Benchmarks](#benchmarks)
- [What the bounded window enables](#what-the-bounded-window-enables)
- [SDK examples](#sdk-examples)
- [Compatibility: read before upgrading](#compatibility-read-before-upgrading)
- [Honest limits](#honest-limits)
- [Documentation, contributing, license](#documentation-contributing-license)

## What MAR is

Language models do not remember. They re-read whatever the application sends them at every turn, and nothing proves that this text is what was really said. MAR keeps the memory *outside* the model, seals it, and checks it before the model sees it.

You can use it at three levels, with the same memory underneath:

| You are... | You use... | What you get |
| :--- | :--- | :--- |
| a non-developer | the local web app (`npm run app`) | a chat with a local model, a Memory tab (export and import `.mar` files), a Proxy tab |
| a developer | the `mar` command and the TypeScript SDK | `mar chat`, `mar ingest`, `mar export`, `mar import`, `mar verify`, and the `mar-protocol` API |
| a company or a tool | the OpenAI-, Anthropic- or Gemini-compatible proxy | existing applications get a bounded, verified memory without being modified |

## Status

| Part | Status |
| :--- | :--- |
| SDK and `mar` command (`mar-protocol` 4.1.3) | The SDK's only runtime dependency is `diff`. CI runs on Linux, Windows and macOS. Requires Node.js 22.5 or later. |
| Proxy (OpenAI, Anthropic and Gemini dialects) | Tested against protocol-level fakes. **Not validated against the real services.** |
| Desktop app (Electron) | Installers for Linux (AppImage, deb), Windows (NSIS) and macOS (dmg) are built by CI on tag `desktop-v0.6`. They are unsigned and were not tested on every operating system. |
| Android app (Capacitor) | Version 0.7 was installed and run on one real device on 18 December 2026: the app opens, the proxy starts, and keyword search is active. A real chat with a model, the statistics, and a real `.mar` export and import are not yet tested. |
| Semantic search | Optional. Off by default. A local model or Ollama. The semantic engine on Android is not verified. |
| KV cache sealing | Optional. Tested only against a fake llama.cpp server. |
| Browser extension | Experimental and observation only. Not run in a real browser. |

## Quick start

### As a developer (npm)

```bash
npm install mar-protocol      # SDK + the `mar` command
npx mar --help
```

```typescript
import { MARAgent, MARContentStore, marVerifyChain } from 'mar-protocol';

// The content store: the checkpoint proves the content, it does not contain it.
const store = new MARContentStore();
const agent = new MARAgent({ onSeal: store.onSeal });

agent.addMessage('session-1', 'My test code is 4242.');
const first = agent.createMemoryCheckpoint('session-1', 'first exchange');

agent.addMessage('session-1', 'What is my code?');
const head = agent.createMemoryCheckpoint('session-1', 'question');

marVerifyChain(head, store.lookup); // true
store.fullHistory('session-1');     // the verified messages, in order
```

### From source

```bash
git clone https://github.com/mih-beep/mar-protocol && cd mar-protocol
npm install
npm test                 # the test suite
npm run example          # examples/quickstart.ts
npm run app              # the local web app on http://127.0.0.1:8787
```

### As a proxy (no change to your application)

```bash
export OPENAI_API_KEY=sk-...
mar proxy --port 8080 --window-size 4000      # OpenAI-compatible endpoint on localhost:8080
mar proxy --ollama                            # same, in front of a local Ollama (no key)
```

## How it works

Three separate roles. Mixing them up is the most common misunderstanding.

* **The RAG is the librarian (a convenience).** It proposes which passages look relevant to the question. MAR ships a zero-configuration lexical one (SQLite FTS5, full-text ranking: it finds words, not synonyms). It also accepts a semantic engine and any other retriever through `MAR_RAG_Interface`. MAR's hashes do not guide the search.
* **MAR is the notary.** Every message is sealed in a checkpoint chained by SHA-256 and a Merkle tree. Whatever the librarian returns, MAR re-reads the sealed original, checks it against its proof, and rejects a passage that does not match, belongs to another session, or has no reference. The unit of verification is the **whole message**, never a fragment.
* **The window is the budget.** `windowSize` (default 4,000 tokens, from 256 to 10,000,000) is how much text reaches the model each turn. It sets cost, latency and memory use. The app warns when it is likely to saturate your RAM.

![Architecture: the application, MAR, the inference engine and the .mar memory](docs/diagrams/en/architecture.svg)

### The cycle of a turn

Each turn follows the same five steps. MAR loads the verified selection into the window (about 4,000 tokens). The model reasons and calls tools. MAR seals the result into the next checkpoint (hash, chain, signature). The window is released, and the next turn reloads from the latest checkpoint.

![The five steps of a turn: load, work, seal, unload, reload](docs/diagrams/en/cycle.svg)

The prompt sent per turn is bounded by `windowSize`, whatever the length of the history. Verifying a very long chain costs one pass over its depth, the first time; later turns are cheaper (see the limits below).

### User flow

1. **Ingestion**: `mar ingest contract.pdf` (txt, md or a simple text PDF) cuts the file into passages and seals each one (a hash per passage, a Merkle root per checkpoint) into a library.
2. **Selection (RAG)**: for each question, the librarian proposes passages, and the most recent messages are kept.
3. **Verification (MAR)**: each passage is re-read from the sealed store and checked. Only the session's allowed libraries are searched.
4. **Computation (model)**: only the verified, bounded context is sent. The answer is sealed.

### Why bound the window

A bounded window is a budget, not a handicap. Sending less text costs less prefill, needs a smaller KV cache and answers faster. That part is arithmetic, and the benchmarks below measure it on a low-end CPU.

There is also a quality argument, to be taken with care. Studies of long contexts (for example Liu et al., 2023, *Lost in the Middle*) show that models use information placed in the middle of a very long prompt less reliably than information at its edges. Long prompts also hold more irrelevant text competing for attention. The effect depends on the model and the task, and recent models suffer less. The claim MAR makes is modest: **if the selection is good, a short prompt made of the right messages is often as useful as a huge one made of everything, for much less compute.** Tasks that really need everything at once, such as summarising a 300-page book in a single pass, need a larger window. Move the cursor and measure on your own workload.

![Active window of 4,000 tokens against a .mar memory of 72,000,000 tokens: the RAG selects the useful pages](docs/diagrams/en/window-vs-archive.svg)

![Theoretical cumulative cost: without MAR it grows as N², with MAR as N](docs/diagrams/en/complexity.svg)

The chart above is **theoretical**. It assumes about 200 tokens added per turn, the full history resent at every turn without MAR, and 4,000 tokens per turn with MAR. The cumulative cost grows as N² without MAR and as N with it, so the cumulative ratio grows with N (about N ÷ 40 under these assumptions).

The gain on a single turn is capped by the model's native window. With a 128k-token native window and a 4,000-token window, one turn's prompt is at most about 32 times smaller. The measured figure of 25.21× in the benchmarks below is the real one, for a 100,000-token history.

MAR does not make a model smarter. It makes what the model reads smaller, checkable and cheaper.

### Where MAR fits

MAR is not an inference engine, and it is not a RAG. It is a memory layer that plugs into an existing stack.

| Component | What it does | How MAR interacts with it |
| :--- | :--- | :--- |
| Inference engines (Ollama, vLLM, llama.cpp) | Generate the text. | MAR provides the verified context to feed them. It does not replace them. |
| RAG (retrieval) | Finds relevant passages. | MAR proves that the passages it returns are unchanged. |
| Agent frameworks (LangChain, AutoGen) | Manage workflows and tools. | MAR can serve as a persistent, auditable state for each agent. |
| Cloud providers | Run the heavy compute. | MAR can keep the state on local disk, which reduces dependency on one provider. |

The integration goes one way: MAR is plugged into an existing system, not the other way round. It does not choose what is relevant, run inference, or route requests.

What this enables in return: a clinic that keeps its records on local disk and verifies them offline; a company that can show exactly what its AI was given (as recorded by the proxy); a person whose `.mar` file moves between models, providers and machines. The memory stays local, the check runs offline, and the format is defined by [docs/PROTOCOL.md](docs/PROTOCOL.md), not by a provider. None of this certifies compliance: MAR proves consistency, not truth.

## Chains and agents

Each checkpoint contains the hash of the previous one. If one byte changes, the chain breaks and the restore is refused.

![A chain of checkpoints: C2 is altered, so C3 and C4 are invalid downstream](docs/diagrams/en/proof-chain.svg)

Each agent, or tab, has its own chain. Agents do not copy each other's memory. An agent that descends from another carries the hash of its parent's head, so the proof is a hash, not a copy.

![Three agents with their own chains, linked by hash and drawing on one shared .mar library](docs/diagrams/en/multi-agent.svg)

`linkSession` connects the genesis of one session to the head of another. Nothing is copied.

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

* **What linking proves:** the continuation session descends from the exact head of `work`. `fullHistory` re-reads both sessions and re-verifies each message.
* **What it does not do:** it does not give memory to the model. The model only re-reads what the application places in its context. Linking does not merge tabs, and until the first checkpoint it lives in RAM only: after a restart, register it again if nothing has been sealed yet.

## The `.mar` file

A `.mar` file contains the memory. You can copy it to a USB stick, send it by email, archive it, or import it on another device.

```bash
mar export --all --output ~/Desktop/everything.mar   # every session in the store
mar export --session work --no-media                 # one session, media as hashes only
mar verify ~/Desktop/everything.mar                  # integrity check, imports nothing
mar import ~/Desktop/everything.mar                  # full check, then merge (never overwrites)
```

![Anatomy of a .mar file: manifest, checkpoints, optional media and a global seal](docs/diagrams/en/mar-file.svg)

![One .mar file moving between models, providers, machines, countries and eras](docs/diagrams/en/portability.svg)

* **Format.** A ZIP container with `manifest.json` (format version, export date, sessions with their head, media list with hashes, hash of every file, global hash), `checkpoints/<session>.jsonl` (the full checkpoint tree of each session) and an optional `media/` folder. A global seal covers every byte: change one byte anywhere and the import is refused.
* **Media.** A message can reference an image or audio file by its SHA-256 (`marMediaMessage`, `MARMediaStore`). On export you choose to embed the files or keep only their hashes. On import each media is looked up by hash on the device, then extracted from the file, or reported as *missing*: the history still shows that it existed, but it cannot be displayed. No adapter attaches media automatically yet.
* **Whole history.** `--all` (or the checkbox in the app) walks every session in the store. Each session keeps its checkpoint tree intact. The file size depends on your data: measure it on yours.
* **Import never overwrites.** New sessions are added, and a session that the file extends is extended. If your local copy is already ahead, it is kept. If the same session ID has two different histories, that is a **conflict**: the session ID is part of every checkpoint hash, so a session cannot be renamed. You keep your local version, or cancel the import.
* **What a valid file proves, and what it does not.** On its own, a file proves that it is internally consistent and untouched since it was written. It does not prove that it is the history you really held. SHA-256 is public, so someone can build another consistent file and recompute every hash. The next section closes that gap with a secret key and an outside reference.

## Tamper evidence

A signature, an HMAC and an external anchor close the gap left by a plain hash chain.

```bash
mar keygen --out mykey                                   # mykey.key (private, mode 600) + mykey.pub
mar export --all --sign-key mykey.key --anchor -o memory.mar
mar verify memory.mar --trusted-key mykey.pub --anchor memory.anchor
mar import memory.mar --trusted-key mykey.pub --anchor memory.anchor
```

* **Ed25519 signature.** The export signs the global seal, which covers every file, every session head, the date and the agent name. The public key travels in the file, but a key found *inside* a file proves nothing about who holds it. The import treats a file as yours only when you give it the public key you know (`--trusted-key`). With a trusted key, an unsigned file, a file signed by someone else, and a file whose signature was stripped are all refused. An attacker who rebuilds a whole consistent history still cannot produce your signature. Without `--trusted-key`, `mar verify` says so plainly: the signature proves consistency, not authorship. The private key is never written into the file. `mar keygen` creates it with mode 600 and refuses to overwrite; `--sign-key` refuses a key file readable by other users. The variable `MAR_SIGNING_KEY` can carry the key instead.
* **Multiple signatures.** `mar export --sign-key k1.key --sign-key k2.key` signs with several keys, and `mar verify --trusted-key k1.pub --trusted-key k2.pub --threshold 2` requires two distinct trusted signatures.
* **HMAC (regulated mode).** `MAR_HMAC_KEY=<32+ bytes> mar export --hmac ...` adds an HMAC-SHA256 of the seal, and `mar verify --hmac` requires it. Use it when both sides share a secret and you do not want to manage key pairs. An HMAC proves that someone with the key wrote the file. It cannot tell the two key holders apart.
* **External anchor.** `--anchor` writes a small text file with the head of every session and the SHA-256 of the `.mar`. Keep it somewhere the file's holder cannot rewrite. `mar verify --anchor` then refuses a **rollback** (an older valid file that stops before the anchored head), a **truncation** (an anchored session is missing), and a **different history** (the anchored head is not in the file's chain). A file that *extends* the anchor is accepted. `--strict-anchor` demands the exact anchored bytes, and `--head <session>=<hash>` checks one head you noted by hand.
* **Timestamp.** An anchor proves *what*, not *when*, until a third party stamps it. `mar anchor-tsa memory.mar` requests an RFC 3161 timestamp (default authority `https://freetsa.org/tsr`, changeable with `MAR_TSA_URL`) and writes `memory.mar.tsr`. `mar verify memory.mar --tsa memory.mar.tsr` checks it against the manifest. The timestamp tokens were checked with `openssl ts` against responses produced locally; no live authority was queried.
* **Revocation.** `mar revoke <key.pub> --authority-key authority.key` appends a chained, signed revocation. A file signed by a revoked key is refused for use. Its integrity is not affected. The journal is only as trustworthy as the authority that signs it.
* **Container hardening.** The reader refuses paths with `..` or absolute paths, duplicate entries, local headers that disagree with the central directory, bytes that no entry describes, leading or trailing garbage, abnormal compression ratios, oversized contents, non-canonical JSON, and duplicate sessions. The security tests mutate a deterministic sample of byte offsets and of truncation points. Exhaustive byte-by-byte corruption loops cover the `MARStorage` snapshot JSON, and the `.kvc` decoder tests each byte of its envelope. This is not an exhaustive bit-flip test of every byte of a `.mar` file.
* **What this does not give you.** A signature proves that a key signed, nothing more. An old file with a valid signature stays valid: rollback is detected only against an anchor or a head you kept, or by the local store at import. The date inside a file (`exportedAt`) is the signer's clock.

## Glass box: what the AI read

A checkpoint seals the question and the answer. It does not seal the system prompt, the RAG selection, or the recent messages that were actually shown to the model. The proxy therefore keeps a **turn journal** (`<dir>/turns/<session>.jsonl`, hash-chained and tied to the checkpoint that seals each answer; `--no-audit-log` turns it off). The audit folder turns that journal into something a person can read, without parsing JSONL or opening a ZIP file.

![Black box versus glass box: the glass box lists the context the AI read, with token counts and a fingerprint](docs/diagrams/en/glass-box.svg)

```bash
mar export --all --with-audit --sign-key mykey.key --anchor -o memory.mar   # also writes memory.audit/
mar audit memory.mar --out memory.audit                                     # write the folder from a .mar and its journal
mar audit memory.mar --verify memory.audit --trusted-key mykey.pub          # regenerate and compare, byte for byte
```

```
memory.audit/
  index.md              file, hashes, sessions, declared models, verification result
  session-<id>.md       turn by turn: metadata, input actually sent, output, checks
  turns/<id>.jsonl      the raw chained journal (machine-readable copy)
  audit.manifest.json   hash of every file, of the .mar and of the journal heads; signed if you give a key
```

For each turn, the file shows the time, the session, the model, the parent and current checkpoint hashes, the **input as sent** (system prompt, stable history, the exact RAG passages injected, the latest messages, your current turn) with its SHA-256, the **output** (answer and tool calls), and a status: *verified and intact*, *rejected or altered* with the reason, or *input not journaled* when only the sealed question and answer exist. Turns that ask for a tool are journaled in their own section, because MAR seals only final text answers.

* **Derived, not trusted.** The folder is regenerated from the `.mar` and the journal. `mar audit --verify` rebuilds every file and compares bytes, so an edited Markdown file is caught even if someone rewrites the manifest. Sign the manifest and put its hash in the anchor (`--with-audit --anchor` does this) to catch a journal that was rewritten and re-chained as a whole.
* **What it proves.** Questions, answers and their order are exactly the sealed content. For journaled turns, the recorded input matches its hash and is bound to the checkpoint, the recorded question and answer equal the sealed ones, and each context message is found in the sealed content. RAG passages from documents are found in the sealed library, when the library is in the file.
* **What it does not prove.** That these bytes are what the model really received: it is the proxy's own record, and the model is not a witness. Which model answered: the name comes from the request, and no checkpoint binds it. The time: the clock is local. Images are replaced by their hash in the record. Without a signature and an anchor, nothing shows that the journal is the one the proxy wrote.

## The proxy

Point any OpenAI-compatible client at `http://localhost:8080/v1`, or at `http://localhost:8080/s/<name>/v1` for a named session when the client cannot set headers. The same proxy also speaks the native Anthropic and Gemini APIs, over the same memory.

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

* **Only `messages` is replaced.** The proxy rewrites the message history into the verified context. `tools`, `tool_choice`, `functions`, `response_format`, `stream_options` and every other field pass through unchanged. Images and audio in the current turn pass through untouched. Other `/v1/*` routes (models, embeddings, audio) are relayed as they are.
* **Anthropic.** `system` stays a top-level field. `max_tokens`, `tools`, `tool_choice`, `thinking` and `metadata` pass through. A tool loop is recognised: a `tool_result` is not a new question, so the current turn is forwarded intact and only the final text answer is sealed. Server-sent events are relayed as they arrive. Prompt caching places `cache_control` on the last block of the stable prefix, never on the variable part (RAG passages, recent exchanges, your question). If your own request already carries four cache breakpoints, MAR adds none. Turn it off with `upstreams.anthropic.cacheControl: false`. Thinking blocks and `refusal` or `pause_turn` answers are not sealed.
* **Gemini.** `systemInstruction`, `generationConfig`, `safetySettings`, `tools` and `toolConfig` pass through. `contents` is replaced by the MAR context. Streaming works with `alt=sse` and with the plain JSON-array stream. The API key can be sent in `x-goog-api-key` or in `?key=`. Gemini has no `cache_control`; its automatic prefix caching benefits from the stable prefix, and nothing is added. Requests with `cachedContent` are forwarded untouched.
* **Prefix caching in general.** OpenAI and Anthropic cache the beginning of a request. The context is therefore built in two parts: a **stable prefix** (system prompt and history in aligned blocks, identical from one turn to the next) and a **variable part** (latest exchanges, RAG passages, your question). The RAG never touches the prefix.
* **Same rules everywhere.** History with images, attachments or tool calls is forwarded untouched and not remembered (`x-mar-passthrough` says why). Errors from the upstream are relayed as they are and seal nothing. A client that disconnects mid-stream seals nothing. One memory serves all three dialects: a conversation started through OpenAI can continue through Anthropic.
* **Client's key mode** (`mar proxy --passthrough-auth`): the proxy holds no provider key. The client's own `Authorization` or `x-api-key` header passes through and is never stored. Not compatible with `--ollama` or with a configured key.
* **Security.** The proxy listens on 127.0.0.1 only, rejects foreign `Host` headers, requires `application/json`, and answers CORS preflight only for the origins you list. If you configure an API key, set `MAR_ACCESS_TOKEN` as well, or any local program can spend your key. It is plain HTTP, with no TLS.
* **Not validated against the real services.** The three dialects are tested against protocol-level fakes that imitate the documented formats. Run your own acceptance test against the real endpoints before relying on them.

## Apps

### MAR App (local web app)

`app/` is a host application that uses the SDK. It does not modify it. Pick a model, chat, close, reopen, and the conversation is read back from the verified chain.

```bash
ollama serve            # Ollama must be installed and running
npm run app             # then open http://127.0.0.1:8787
```

* Chat through the Ollama adapter, with one sealed checkpoint per exchange. Sessions are saved in `data/app/sessions.json` and re-verified at start-up: a tampered file refuses to load.
* A session list. Each reopened conversation is rebuilt from the verified chain, with a "verified" or "invalid chain" badge.
* Upload of quantized `.gguf` files. The file is streamed to disk, its GGUF signature is checked, its SHA-256 is computed on the fly and compared with an expected digest if you give one, and then it is registered in Ollama.
* Optional regulated mode: set `MAR_HMAC_KEY` (32 bytes or more) and the state file is authenticated.
* Limits: single user, `127.0.0.1` only, no authentication. Do not expose it on a network. Each save rewrites the whole state file, so very long histories are slower to persist. Context selection is "the most recent messages within the budget"; semantic retrieval is a plug-in point, not shipped in this app. Ollama is a separate install. llama.cpp is not embedded.

`app/` is not part of the published npm package. It ships in the repository.

### Desktop app

`app-desktop/` runs the same interface as `npm run app` in an Electron window, on Linux, Windows and macOS. The server runs inside the app, on `127.0.0.1` only. The installers are not signed: Windows may show a SmartScreen warning, and macOS may block the app. The desktop package does not include the semantic model or `@huggingface/transformers`. To run from source, see [app-desktop/README-desktop.md](app-desktop/README-desktop.md).

### Android app

`app-android/` is a Capacitor application with an embedded Node runtime. The app runs the proxy on the device itself (`http://127.0.0.1:8080/v1`, OpenAI-compatible). Any client on the same device configured with an OpenAI-compatible base URL can connect to it. The APK intercepts nothing. Intercepting the Claude, ChatGPT or Gemini apps on Android (VPN and certificate authority) is planned for a later version.

The release build can embed the local semantic model (about 280 MB, an estimate to confirm in the CI log). CI fetches it with `app-android/scripts/fetch-model.mjs`, and with `MAR_REQUIRE_MODEL=1` the build fails if the model is missing. Without the model, the APK stays on keyword search. Whether the semantic engine loads on a phone is not verified. The app's own interface is French only, as noted in the language section. See [app-android/README-android.md](app-android/README-android.md).

### Browser extension (experimental, observation only)

`extension/` is a Manifest V3 extension. It observes the last question and answer on claude.ai, chatgpt.com and gemini.google.com once the answer is complete, and seals each exchange in a SHA-256 hash chain kept in the browser. It sends nothing, rewrites no request, and does not reduce tokens or quotas. The chain is unsigned: it shows that the journal was not changed, not who wrote it. Verify an export outside the browser with `node extension/tools/verify-journal.mjs <file>`. Details and limits: [extension/README.md](extension/README.md).

### Builds and releases

Pushing a tag starts a build. A tag named `desktop-v*` runs `.github/workflows/desktop.yml` and attaches the installers to a pre-release. A tag named `android-v*` runs `.github/workflows/android.yml` and attaches a debug APK, which is not signed for distribution.

```bash
git tag -a desktop-v0.1 -m "Desktop test build" && git push origin desktop-v0.1
```

iOS is not supported. Distributing on iOS requires an Apple developer account, App Store review, and a way to ship the embedded Node runtime. An iOS port is possible, and the protocol specification in [docs/PROTOCOL.md](docs/PROTOCOL.md) is enough to write a compatible client.

## Semantic search (optional)

MAR can retrieve passages by meaning, not only by keywords. Three options:

| Engine | Setup | Notes |
| :--- | :--- | :--- |
| Keyword search (SQLite FTS5) | none | The default, always available. Finds words, not synonyms. |
| Local model `multilingual-e5-small` | Install `@huggingface/transformers` in your project and point `MAR_ONNX_MODEL_DIR` at the model folder. | About 118 MB, ONNX, no network access. The device defaults to `cpu`; `MAR_EMBED_DEVICE` changes it. |
| Ollama | `ollama pull nomic-embed-text` | An advanced option that uses your own Ollama server. |

The semantic engine loads on demand. If the package is missing, MAR reports `engine-unavailable`, and it never falls back silently. Each retrieved passage is checked against the sealed message before it is shown. Setup and limits: [docs/RAG.md](docs/RAG.md).

## Command line

| Command | What it does |
| :--- | :--- |
| `mar chat` | Chat in the terminal with a local model, with memory and documents. |
| `mar ingest <files>` | Seal documents (txt, md, simple text PDF) into a library. |
| `mar proxy` | Run the OpenAI-, Anthropic- and Gemini-compatible proxy. |
| `mar export` / `mar import` | Write a `.mar` file, or merge one in. Import never overwrites. |
| `mar verify <file.mar>` | Check a `.mar` file. Imports nothing. |
| `mar keygen --out <prefix>` | Create an Ed25519 key pair: `<prefix>.key` (private) and `<prefix>.pub`. |
| `mar anchor <file.mar>` | Write an external anchor for a `.mar` file. |
| `mar anchor-tsa <file.mar>` | Request an RFC 3161 timestamp for a `.mar` file. |
| `mar sync <a.mar> <b.mar> -o <merged.mar>` | Merge two local files into a new file. Never overwrites an input. |
| `mar revoke <key.pub> --authority-key <file>` | Record a signed revocation of a key. |
| `mar audit <file.mar>` | Write the readable audit folder, or verify one with `--verify`. |
| `mar seal-kvcache` / `mar kvcache-info` | Seal and inspect an optional llama.cpp KV cache. |
| `mar doctor` | Check the local store and list session-name collisions. |

Run `mar <command> --help` for the options.

## Language

The MAR App, and the desktop app that shows the same page, are available in **French** and **English**, and in no other language for now. On first launch the page follows your browser language: French if it starts with `fr`, English otherwise. Change it in **Settings**, at the bottom of the left sidebar. The choice is kept in the browser, and the page reloads to apply it.

* **Translated:** every text of the page, the messages it shows, the search-engine descriptions, and the errors the server reports. The server sends a stable `code` next to its French message, and the page translates the code.
* **Not translated yet:** the messages from the SDK's integrity checks (for example a broken chain) and the technical details they quote. The Android app's interface is French only. The documentation files stay in their current language.
* The API keeps its French `error` field for existing callers. New callers can use `code` and `kind`.

## Benchmarks

The figures below were measured with `npm run bench:ratios` on a low-end consumer CPU (**Intel Celeron N4020 @ 1.10 GHz**), simulating a conversation of about 100,000 tokens. To reproduce them on your hardware:

```bash
npm run bench:ratios -- --history-tokens 100000 --select-tokens 4000 --markdown
```

### Prefill and KV cache

| Metric | Without selection | With bounded selection and MAR | Ratio |
| :--- | :--- | :--- | :--- |
| Prefill tokens per turn | 100,672 | 3,993 | **25.21× fewer** |
| KV cache (active agent) | 12.3 GB | 499.1 MB | — |

The reduction in prefill comes from the bounded selection. MAR's contribution is that the selected text is verified as exactly what was recorded.

### Memory of inactive agents

| Measured metric | Value |
| :--- | :--- |
| History kept in plain RAM (JS heap) | 427.5 KB |
| Pointer usable by `restoreTab` (inactive agent) | 104.5 bytes |
| Full rehydration from disk (read and verify) | 132.65 ms, for a 600.8 KB state file |

The 104.5 bytes is the size of the JavaScript object that holds the pointer. It is not the total memory footprint of a suspended agent.

### Cryptographic cost

| Measured metric | Value |
| :--- | :--- |
| SHA-256 throughput (CPU limit) | 431 MB/s |
| Verified re-read of the selection and its chain | 5.288 ms |
| Verified re-read of the entire history | 55.89 ms |

Verified selection is 10.6× faster than re-reading the whole history.

The disk store was measured separately with `npm run bench:disk`: over 100,000 messages, the store holds about 0.4 MB of RAM after a verified tail read, and about 3 MB after reading the whole history.

## What the bounded window enables

The measurements above are not only costs. They set what is practical.

* **The cost of each turn is bounded.** The prompt sent at turn 10,000 is bounded by the same `windowSize` as at turn 10. Without selection, the cumulative cost of a conversation grows with the square of its number of turns. With a bounded window, it grows linearly (theoretical, see the chart above).
* **An inactive agent keeps a small pointer in memory.** The pointer object measures 104.5 bytes. The agent's history stays on disk, and it is reloaded and verified when the agent resumes (132.65 ms for a 600.8 KB state file, measured).
* **The memory is a file.** The history does not depend on the provider that hosted the conversation. The `.mar` file stays on disk and can be verified offline, without network access.

These are consequences of the measurements in this section, not promises about a product.

## SDK examples

Short programs in `examples/` show the SDK's use. They run with a dummy model, because the SDK contains no inference engine.

| Example | What it shows | Run |
| :--- | :--- | :--- |
| `quickstart.ts` | The minimal seal-and-verify loop. | `npm run example` |
| `integrity.ts` | An alteration of the state file is detected on reload. The healthy `.bak` is used. If both files are altered, loading fails. | `npx tsx examples/integrity.ts` |
| `persistent-memory.ts` | A conversation resumes after three restarts, and one tab can be linked to another. | `npx tsx examples/persistent-memory.ts` |
| `agent-relay.ts` | What a verified chain proves between two agents, and what it does not prove without an external anchor. | `npx tsx examples/agent-relay.ts` |
| `verify-log.ts` | Verifies a state file and displays the chain of each session. Exit code 0, 1 or 2. | `npx tsx examples/verify-log.ts <file.json>` |
| `ollama-chat.ts` | A chat loop with a local model through Ollama, with sealed memory that survives restarts. `--fake` runs without Ollama. | `npx tsx examples/ollama-chat.ts --fake "Hello"` ; voir aussi `examples/game-npc.ts` et `examples/regulated-demo.ts` |
| `regulated-demo.ts` | Regulated mode with HMAC keys. | `npm run example:regulated` |

### Reference adapter: Ollama

`MAROllama` is a deliberately minimal adapter for the native Ollama API (`POST /api/chat`). It uses the built-in `fetch`, with no extra dependency.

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

* The history is re-read and re-verified before each call. The role of each message is sealed with it, so changing a role is detected.
* The context sent to the model is the most recent messages that fit the budget. Replace it with your own selection through the `select` option.
* If the Ollama call fails, nothing is sealed, and the next turn works normally.
* Limits: the budget is an estimate (bytes ÷ 4). The adapter saves nothing by itself. It covers the native Ollama API only, and only one turn at a time per tab.

## Compatibility: read before upgrading

* **MAR 3.x does not read `.mar` files written by 4.0.** They carry `integrityVersion: 4`, which 3.x does not recognise, so it reports them as altered. Upgrade every reader to 4.0 before sending it a 4.0 file. Files written by 2.x and 3.x are still read by 4.0, without migration.
* **"`.mar` verified" means the header and the envelope are intact at import.** The full KV cache blob is decoded only when it is re-injected into an engine (see [docs/KVCACHE.md](docs/KVCACHE.md)).
* **Session names are lowercase.** A new session written through the API or the proxy with an uppercase letter gets a `400` (`invalid_session`). This is a breaking change for such clients. Existing sessions are read as they are and never renamed. A new name that differs from an existing one only by case gets a `409` (`session_case_collision`). Importing an old `.mar` keeps its session names. Only a case collision with a session already present is refused, before anything is written.

## Honest limits

* **Proxy:** plain local HTTP. It covers the OpenAI chat completions, Anthropic messages and Gemini `generateContent` APIs. It does not cover the OpenAI responses API, Anthropic batches, or Gemini's explicit caching. It has not been validated against the real services, or against real Chatbox, Open WebUI or Cursor sessions. Some hosted clients call the API from their own servers and cannot reach `localhost`.
* **Proof, not truth.** A chain proves that a state was not altered. Authorship needs a signature checked against a key you know, freshness needs an anchor kept elsewhere, and the date needs a third-party timestamp. None of this says that the model's answers are correct.
* **Audit folder:** a record, not a witness. The model name is the one in the request, and the input is what the proxy declares it sent.
* **Timestamps:** tested against locally produced responses only. No live authority was queried.
* **Revocation and sync are local.** `mar sync` merges two files on one machine, and there is no network sync between devices. Revocation records the authority's claimed date. Removing the last lines of the journal cannot be detected without an external anchor. Licensing is out of scope.
* **Model binding:** `modelFingerprint` is informative. It enters neither the hash nor the verification, so no checkpoint is cryptographically bound to a model.
* **KV cache sealing** is tested only against a fake llama.cpp server, not against a real llama.cpp server or a real model. vLLM is not supported. The "KV Cache" toggle of the Android app and the `kvAccel` proxy option have no effect until an engine exposes its cache.
* **Default retrieval is lexical.** SQLite FTS5 (through Node's built-in `node:sqlite`, still flagged experimental) does not find synonyms. Plug in a semantic retriever through `MAR_RAG_Interface` or the optional local engine.
* **PDF ingestion is minimal.** Text-based, unencrypted PDFs with ordinary fonts. Scanned PDFs, encrypted PDFs and some font encodings are refused with a clear message, never ingested as garbage.
* **Disk store:** single-writer, one process at a time per directory. The first verification of a very long chain reads every checkpoint once (O(depth)); later turns are O(1).
* **Durability:** the atomic write sequence is standard, but the directory fsync is not executed on Windows. Power-outage behaviour on real targets (such as eMMC or SD cards) has not been tested.
* **Semantic search on Android** is not verified on a phone. Keyword search stays active.
* **Browser extension:** not run in a real browser. Its page selectors are unverified (`extension/adapters.js`), and the sealed journal is stored in clear text in the browser profile.
* **Desktop installers** are unsigned and were not tested on every operating system.
* **The SDK does not run inference.** It provides the state to preserve and the proof of that state. The Ollama adapter calls an engine that you run yourself.

## Documentation, contributing, license

* **Documentation:** [docs/VISION.md](docs/VISION.md) (the vision, in plain words), [docs/INDEX.md](docs/INDEX.md), [docs/PROTOCOL.md](docs/PROTOCOL.md) (format specification), [docs/RAG.md](docs/RAG.md) (semantic search), [docs/KVCACHE.md](docs/KVCACHE.md) (KV cache sealing), [CHANGELOG.md](CHANGELOG.md), [ROADMAP.md](ROADMAP.md).
* **Contributing:** see [CONTRIBUTING.md](CONTRIBUTING.md) and [CONTRIBUTORS.md](CONTRIBUTORS.md). Changes to the core require a dedicated review. The code of conduct is in [.github/CODE_OF_CONDUCT.md](.github/CODE_OF_CONDUCT.md).
* **Security:** see [SECURITY.md](SECURITY.md). Please report vulnerabilities privately.
* **License:** dual licensing.
  1. **AGPL-3.0** for free use. A distributed product that integrates MAR must publish its code under AGPL-3.0.
  2. **Commercial license** for integration into a closed-source product, or a hosted service whose modified code is not published. See [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md).
  
  The full AGPL text is in [LICENSE](LICENSE), and attribution notices are in [NOTICE](NOTICE).
