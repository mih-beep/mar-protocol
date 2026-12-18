/**
 * API publique de MAR : mémoire vérifiable pour les IA.
 * Le moteur d'inférence (et le routage vers lui) n'est pas inclus dans cette version.
 */
export * from './mar-core.js';
export * from './mar-storage.js';
export * from './content-store.js';
export { MARDiskStore, marSyncTab, marVerifyAll, type MARStore, type MARDiskStoreOptions, type MARIntegrityReport } from './store.js';
export * from './adapters/mar-agent.js';
export * from './adapters/mar-local.js';
export * from './proof.js';
export * from './signature.js';
export * from './anchor.js';
export * from './regulated.js';
export * from './history.js';
export * from './adapters/mar-ollama.js';
export * from './rag.js';
export * from './ingest.js';
export * from './rag-local.js';
export * from './embeddings.js';
export * from './embeddings-ollama.js';
export * from './embeddings-onnx.js';
export * from './vector-store.js';
export * from './rag-semantic.js';
export * from './proxy.js';
export * from './archive.js';
export * from './zip.js';
export * from './media.js';
export * from './mar-file.js';
export { main as marCli, type MARCliIO } from './cli.js';
export * from './anchor-file.js';
export * from './turnlog.js';
export * from './audit.js';
export { MAR_DIALECTS, openaiDialect, anthropicDialect, geminiDialect, type MARDialect, type MARDialectId, type MARTurnPlan } from './dialects.js';

export * from './kvcache.js';
export * from './adapters/mar-llamacpp.js';
export * from './adapters/mar-vllm.js';
export * from './tsa.js';
export * from './revocation.js';
export * from './sync.js';
export * from './autowindow.js';
export * from './human-error.js';
export * from './ux-vocabulary.js';
