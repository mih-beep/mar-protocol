
MAR — Memory Absolute Recall

Verifiable memory for AI systems.

The Idea: The End of AI Amnesia

Large Language Models do not remember what they said. They re-read what you feed them at every turn, and what you feed them is unverified. This creates a massive cognitive burden: you have to repeat your context, re-explain your projects, and hope the AI doesn't hallucinate its own past.

MAR gives AI a memory that proves itself.

This protocol operates on two fundamental layers: The Recto (User Experience) and The Verso (Cryptographic Proof).

🟢 The Recto: Infinite Context, Zero Mental Load

· Infinite Memory: Chat for months. The AI never forgets your backstory, your code preferences, or the decisions made in previous sessions.
· Connected Tabs (Multi-Agent Sync): Open a coding tab, a writing tab, and a research tab. They share the same verifiable memory substrate. What is said in one is instantly known in the other without messy copy-pasting.
· Active & Inactive Windows: An inactive agent consumes virtually zero RAM. It becomes a simple pointer, rehydrated on demand and verified before use.
· Radical Cost Reduction: Stop sending 100k tokens of history to the cloud. The AI only reloads the exact memory it needs. This makes stateful inference faster, cheaper, and locally viable.

🔴 The Verso: The Cryptographic Fortress (Institutional Trust)

· Absolute Auditability: Every state (conversation, agent tab, document, fact) is sealed in a checkpoint chained to its parent.
· Identity over Content: A checkpoint proves an identity, not the content itself. The sealed text is entrusted to a content store. MAR re-verifies that the content matches the cryptographic proof before rendering it.
· Tamper-Proof: A restored state is compared against its cryptographic fingerprint. Any alteration—accidental or malicious—is instantly detected.
· Institutional Compliance: Built for healthcare, law, and public sectors where you need mathematical proof of what was said, when it was said, and how it was recorded.

---

What MAR Guarantees (and What It Doesn't)

MAR Guarantees MAR Does NOT Do
A restored state is identical to the sealed state (detects any alteration). It does not expand the model's attention window. Recalling ancient content requires the content store and targeted reinjection.
A checkpoint is verified by a single hash, without re-reading the sealed content. Verifying a chain costs O(depth), not constant time. It does not contain the state in the hash. A hash proves; it does not restore.
Atomic Writes: Exclusive temp file, fsync, rename, directory fsync (POSIX). A .bak backup is written before the main file. (Note: Rename durability is not guaranteed on Windows). It does not authenticate by default. Without a key, anyone can recalculate a consistent chain. Enable hmacKey to secure it.
Bounded RAM: An inactive agent holds only one checkpoint pointer in memory. It does not handle revocation and does not include a licensing mechanism.

The full format specification is available in docs/PROTOCOL.md.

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

The core (src/mar-core.ts) has no I/O and only one dependency (diff).

1. Hash: SHA-256, a deterministic fingerprint per piece of data.
2. Diff: marDiff produces forward and backward patches between two versions. marApplyDiff verifies the result via hash when the expected fingerprint is provided. (Note: Storage does not use this; the content store keeps complete messages, once. In the exported state, the patches field contains complete messages, not patches; the name is kept for disk format and will be renamed in v1.3).
3. Merkle Tree: Aggregates fingerprints into a root. The leaf: and node: prefixes separate domains.
4. Checkpoint: hash and merkleRoot for the machine, summary for the human. Checkpoints form a chain via parentHash.

---

Quick Start

```bash
npm install
npm test # 84 tests
npm run example
```

```typescript
import { MARAgent, MARCheckpoint, marVerifyChain } from 'mar-protocol';

// The content store: the checkpoint proves the content, it doesn't contain it.
const sealed = new Map<string, readonly string[]>();
const checkpoints = new Map<string, MARCheckpoint>();

const agent = new MARAgent({
  onSeal: (cp, messages) => {
    sealed.set(cp.hash, [...messages]);
    checkpoints.set(cp.hash, cp);
  },
});

agent.addMessage('session-1', 'My test code is 4242.');
const first = agent.createMemoryCheckpoint('session-1', 'first exchange');

agent.addMessage('session-1', 'What is my code?');
const head = agent.createMemoryCheckpoint('session-1', 'question');

marVerifyChain(head, (h) => checkpoints.get(h)); // true
sealed.get(first.hash); // ['My test code is 4242.']
```

· onSeal is called before messages are freed from memory. If recall fails, nothing is freed.
· If onSeal writes to disk asynchronously, use createMemoryCheckpointAsync: the head only advances and messages are only freed after the write succeeds. Messages added during the wait are for the next seal. Synchronous sealing rejects a callback that returns a Promise.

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

---

Security

See SECURITY.md. Please report vulnerabilities privately, without opening a public issue.

Contributing

See CONTRIBUTING.md. Any modification to the core requires a dedicated review.

License

Dual licensing:

1. AGPL-3.0: See LICENSE. Free usage. A distributed product integrating MAR must publish its code under AGPL-3.0.
2. Commercial License: For integration into a closed-source product, or for a hosted service whose modified code is not published. See LICENSE-COMMERCIAL.md.

NOTICE indicates the copyright holder.
