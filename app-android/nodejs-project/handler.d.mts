/** Types du gestionnaire Node embarqué (écrit en .mjs pour tourner tel quel sous nodejs-mobile). */
export interface HandlerRequest { id: number; method: string; params?: unknown }
export interface HandlerResponse { id: number; ok: boolean; result?: unknown; error?: string }
export interface HandlerEnv {
  nodeVersion?: string;
  sqliteAvailable?: boolean;
  /** Dossier du modèle sémantique embarqué (contient manifest.json). Absent : pas de recherche sémantique. */
  modelDir?: string;
  /** Émetteur d'événements vers l'app (progression d'indexation : « mar:progress »). */
  emit?: (...args: never[]) => void;
  /** Chargeur du moteur ONNX. Absent en production (le SDK charge @huggingface/transformers) ; les tests le remplacent. */
  embeddingsLoader?: (...args: never[]) => Promise<unknown>;
  /** Avertissements non bloquants remontés par le SDK. */
  onWarning?: (message: string) => void;
}
export function createHandler(sdk: Record<string, unknown>, dataDir: string, env?: HandlerEnv): (req: unknown) => Promise<HandlerResponse>;
