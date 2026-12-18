// Types de prepare-node-onnx.mjs (utilisés par les tests TypeScript). Le script reste en JavaScript pur pour tourner sans build.

export const EXCLUDED_PACKAGES: Set<string>;
export const MODEL_FILES: string[];
export const TRANSFORMERS: string;

export interface ModelFileEntry {
  path: string;
  sha256: string | null;
}

export interface ModelTemplate {
  model: string;
  source: string;
  dtype: string;
  dimensions: number;
  prefixes?: { query?: string; passage?: string };
  files: ModelFileEntry[];
}

export interface ModelManifest {
  model: string;
  source: string;
  dtype: string;
  dimensions: number;
  prefixes?: { query?: string; passage?: string };
  files: { path: string; sha256: string }[];
}

export function findPackageDir(name: string, fromDir: string): string | null;
export function collectClosure(
  rootDir: string,
  options?: { exclude?: Set<string> },
): { packages: Map<string, string>; missing: string[]; excluded: string[] };
export function copyPackage(srcDir: string, destDir: string): void;
export function dirSize(dir: string): number;
export function resolveModelSource(env?: Record<string, string | undefined>, home?: string): string | null;
export function copyModelFiles(srcDir: string, destDir: string): { missing: string[] };
export function sha256OfFile(file: string): string;
export function buildModelManifest(template: ModelTemplate, modelDir: string): ModelManifest;
