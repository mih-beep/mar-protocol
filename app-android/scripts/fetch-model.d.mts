// Types de fetch-model.mjs (utilisés par les tests TypeScript). Le script reste en JavaScript pur pour tourner sans build.

export const MODEL_REPO: string;
export const DEFAULT_BASE: string;

export interface RevisionInfo {
  commit: string;
  lfs: Map<string, { sha256: string; size: number | null }>;
}

export function fetchRevisionInfo(options?: {
  base?: string;
  revision?: string;
  fetchImpl?: typeof fetch;
}): Promise<RevisionInfo>;

export function resolveFileUrl(base: string, commit: string, file: string): string;

export interface FetchedFile {
  file: string;
  sha256: string;
  size: number;
  reused: boolean;
}

export function fetchModel(options: {
  targetDir: string;
  base?: string;
  revision?: string;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}): Promise<{ commit: string; files: FetchedFile[] }>;
