// Types de verify-engine.mjs (utilisés par les tests TypeScript). Le script reste en JavaScript pur pour tourner sans build.

export const MODEL_SUBDIR: string;
export const REQUIRED_MODEL_FILE: string;

export interface ModelCheck {
  ok: boolean;
  errors: string[];
  files: { path: string; size: number }[];
  model?: string | null;
  dtype?: string | null;
}

export function checkModelDir(modelDir: string): ModelCheck;
export function checkTransformersImport(nodeRoot: string): { ok: boolean; output: string };
export function findStaticNativeImports(pkgDir: string): string[];
export function listPackageSizes(nodeModulesDir: string): { name: string; bytes: number }[];
export function verifyEngine(
  nodeRoot: string,
  options?: { importCheck?: boolean },
): {
  ok: boolean;
  model: ModelCheck;
  importResult: { ok: boolean; output: string } | null;
  staticNativeImports: string[];
  largestPackages: { name: string; bytes: number }[];
};
