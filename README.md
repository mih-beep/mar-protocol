MAR — Memory Absolute Recall

Verifiable, auditable, and sovereign memory for AI systems.

The Idea: From AI Amnesia to Auditable Memory

Large Language Models do not remember what they said. They re-read what you feed them at every turn, and what you feed them is unverified. This creates a massive cognitive burden: you have to repeat your context, re-explain your projects, and hope the AI doesn't hallucinate its own past.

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

Where Does MAR Fit in the AI Ecosystem?

MAR is not an inference engine, and it is not a RAG system. It is a cryptographic memory layer—a brick that plugs into your existing stack.

| Component | What it does | How MAR interacts with it |
| :--- | :--- | :--- |
| **Inference Engines** (Ollama, vLLM, llama.cpp) | Generates the text. | MAR provides the verified context to feed into it. It does not replace the engine. |
| **RAG** (Retrieval-Augmented Generation) | Fetches relevant documents via embeddings. | MAR secures the *result*. The RAG fetches it, MAR proves it hasn't been tampered with. |
| **Agent Schedulers** (LangChain, AutoGen) | Manages the workflow and tool usage. | MAR acts as the persistent, auditable state machine for the agents. |
| **Cloud Providers** | Hosts the heavy compute. | MAR allows you to move the state (memory) to the local disk, reducing cloud dependency. |
---

What MAR Guarantees (and What It Doesn't)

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

| Module | Role |
| :--- | :--- |
| `src/mar-core.ts` | The 4 invariants: fingerprints, diffs, Merkle, checkpoints, chain verification. |
| `src/mar-storage.ts` | Atomic persistence (POSIX), backup copy, optional HMAC authentication. |
| `src/content-store.ts` | The sealed content, re-verified upon reading against its proof. |
| `src/signature.ts` | **(v1.3)** Ed25519 asymmetric signatures for checkpoints. |
| `src/anchor.ts` | **(v1.3)** Interface and local log for anchoring hashes. |
| `src/regulated.ts` | **(v1.3)** Hardened storage for regulated sectors. |
| `src/history.ts` | **(v1.3)** Verified state at checkpoint N, diffs, and standalone proof bundles. |
| `src/adapters/mar-agent.ts` | One checkpoint per tab, synchronous/asynchronous sealing, eviction, rehydration, session linking. |
| `src/adapters/mar-local.ts` | Indexes the user's files by path, fingerprint, and timestamp, without copying. |
| `src/adapters/mar-ollama.ts` | **(v1.3)** Drop-in adapter to connect MAR memory to an Ollama inference engine. |
---

Executable Examples

Note: The SDK contains no inference engine. These examples use a dummy model or require a local Ollama instance.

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

