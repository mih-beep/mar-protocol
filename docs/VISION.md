# MAR — Vision

*What MAR does, and the direction of the arrow.*

---

## What MAR does

MAR keeps a conversation's memory **outside the model's window, on disk**, seals it with fingerprints, and checks it before the model reads it.

The model, the RAG and the inference engine stay what they are. MAR changes only where the memory lives, and it proves that what reaches the model matches what was recorded.

![Architecture: the application, MAR, the inference engine and the .mar memory](diagrams/en/architecture.svg)

---

## The arrow

![What MAR does each turn](diagrams/en/vision-flow.svg)

In one line:

**Question → Passages found (RAG) → Checked by MAR → Model → Sealed answer → .mar file on disk → re-read on the next turn**

The direction never changes. The memory leaves the disk, passes a check, and enters the window. The answer goes back to disk as a sealed checkpoint. The RAG can be wrong: MAR does not trust what it returns, it checks it.

![Active window of 4,000 tokens against a .mar memory of 72,000,000 tokens](diagrams/en/window-vs-archive.svg)

---

## The cycle of a turn

A turn follows five steps: load the checked selection, let the model work, seal the answer, release the window, then reload from the latest checkpoint on the next turn.

![The five steps of a turn: load, work, seal, unload, reload](diagrams/en/cycle.svg)

The prompt sent at each turn is bounded by `windowSize`, however many turns came before. Without selection, the cumulative cost of a conversation grows with the square of its number of turns. With a bounded window, it grows linearly. That second point is theoretical, as this chart shows:

![Theoretical cumulative cost: without MAR it grows as N², with MAR as N](diagrams/en/complexity.svg)

---

## What the arrow changes

| Topic | Without MAR (common case) | With MAR |
| :--- | :--- | :--- |
| Cost per turn | the prompt grows with the history | the prompt is bounded by the window |
| Proof | nothing proves what the model read | each message is sealed; the proxy journal keeps what was sent |
| Where memory lives | often with the provider hosting the conversation | on disk, in a `.mar` file |
| Several agents | each agent copies the context | each agent has its own chain, linked by fingerprint |
| Switching provider | the memory leaves with the service | the memory stays in the file, whose format is documented |
| Audit | hard to reconstruct afterwards | a readable folder, verifiable offline |

Figures and method: see the [README](../README.md#benchmarks).

---

## What the arrow makes possible

These follow from the shape of the arrow. They are not announced products.

### A long conversation

Cost per turn stays bounded: turn 10,000 is bounded by the same window as turn 10. Over a task that runs for a week, the cost grows with the number of turns, not with the square of it.

### Memory that outlives its host

The memory stays on disk. The `.mar` file can be copied, archived, moved to another machine, and verified offline. Its format is documented in [PROTOCOL.md](PROTOCOL.md): it does not depend on a provider.

![Anatomy of a .mar file: manifest, checkpoints, optional media and a global seal](diagrams/en/mar-file.svg)

![One .mar file moving between models, providers, machines, countries and eras](diagrams/en/portability.svg)

### One chain per agent

Each agent has its own chain. An agent that descends from another carries the hash of its parent's head: the proof is a hash, not a copy. Agents can draw on a shared library without duplicating it.

![Three agents with their own chains, linked by hash](diagrams/en/multi-agent.svg)

![A chain of checkpoints: an altered checkpoint breaks the chain downstream](diagrams/en/proof-chain.svg)

### A readable audit

Each turn is sealed. The journal records what was sent to the model, as the proxy recorded it. The audit folder turns that journal into files a person can read and verify offline.

![Black box versus glass box: what the AI read](diagrams/en/glass-box.svg)

### A world that remembers (hypothesis)

A *living memory game* would be a world whose characters remember what happened months earlier. The arrow makes this kind of world practical at bounded cost: an inactive character keeps only a small pointer in memory while its history stays on disk, and an active character loads only what it needs.

None of this is built today. It is a consequence of the measurements, not a roadmap.

---

## What the arrow does not do

- MAR proves consistency, not truth: it shows that a state was not altered, not that the model's answer is right.
- It does not make the model smarter or more accurate.
- It does not replace the RAG, the inference engine, or the tools.
- It does not authenticate by default. Trust requires a signature checked against a known key, an anchor kept elsewhere, and a third-party timestamp.
- It does not synchronise between devices by itself.
- It cannot see inside the model. The journal is the proxy's, not a witness.

---

## The diagrams

- [The arrow](diagrams/en/vision-flow.svg): what MAR does each turn
- [Architecture](diagrams/en/architecture.svg): the application, MAR, the engine, the memory
- [The cycle of a turn](diagrams/en/cycle.svg): load, work, seal, unload, reload
- [Window versus archive](diagrams/en/window-vs-archive.svg): 4,000 tokens against 72,000,000
- [Complexity](diagrams/en/complexity.svg): N² without MAR, N with it (theoretical)
- [The .mar file](diagrams/en/mar-file.svg): manifest, checkpoints, media, global seal
- [Portability](diagrams/en/portability.svg): one file across models, providers, machines, countries
- [Proof chain](diagrams/en/proof-chain.svg): an altered checkpoint breaks the chain downstream
- [Multi-agent](diagrams/en/multi-agent.svg): three chains, linked by hash
- [Glass box](diagrams/en/glass-box.svg): what the AI read, with token counts and a fingerprint

---

Further reading: [README](../README.md) (status, quick start, limits), [RAG](RAG.md) (semantic search), [PROTOCOL](PROTOCOL.md) (format).

*MAR is a building block. It replaces nothing: it gives the existing stack a memory whose state can be proven, and restored as it was sealed.*
