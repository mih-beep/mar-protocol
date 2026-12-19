/** Types du gestionnaire Node embarqué (écrit en .mjs pour tourner tel quel sous nodejs-mobile). */
export interface HandlerRequest { id: number; method: string; params?: unknown }
export interface HandlerResponse { id: number; ok: boolean; result?: unknown; error?: string }
export interface HandlerEnv {
  modelDir?: string; nodeVersion?: string; sqliteAvailable?: boolean }
export function createHandler(sdk: Record<string, unknown>, dataDir: string, env?: HandlerEnv): (req: unknown) => Promise<HandlerResponse>;
