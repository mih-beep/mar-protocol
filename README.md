MAR — Memory Absolute Recall
[![npm version](https://badge.fury.io/js/mar-protocol.svg)](https://www.npmjs.com/package/mar-protocol)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.3)
Verifiable, auditable, and sovereign memory for AI systems.
"Update: MAR is now officially live on npm! You can test the verifiable memory locally with npm install mar-protocol. 84 tests passing. Includes Ollama adapter."

The Idea: From AI Amnesia to Auditable Memory

Large Language Models do not remember what they said. They re-read what you feed them at every turn, and what you feed them is unverified. This creates a massive cognitive burden: you have to repeat your context, re-explain your projects, and hope the AI doesn't hallucinate its own past.

"We tried to build AI like a computer: load everything into RAM (the context window). That's why it fails. The human brain doesn't work that way. We use a small working memory, and a massive long-term memory. We use attention to fetch only what is relevant. MAR applies this cognitive architecture to LLMs: a small native window (working memory), a verifiable Content Store (long-term memory), and a selection layer (attention). We didn't invent something new. We just remembered how the brain works.The best way for man to progress is to draw inspiration from the wonders of nature."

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

