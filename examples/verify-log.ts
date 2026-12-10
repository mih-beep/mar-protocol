// Outil d'audit : vérifie un fichier d'état MAR et affiche la chaîne de chaque session.
//   npx tsx examples/verify-log.ts <fichier.json>
// Si le fichier est authentifié par HMAC, fournir la clé : MAR_HMAC_KEY=... npx tsx examples/verify-log.ts <fichier.json>
// Code de sortie : 0 = fichier valide, 1 = fichier corrompu ou invalide, 2 = usage incorrect ou fichier illisible.
// Le fichier audité est lu SEUL : la sauvegarde .bak n'est jamais utilisée pour « réparer » le verdict.
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARStorage, MARCorruptionError, type MARCheckpoint } from '../src/index.js';

const target = process.argv[2];
if (!target) {
  console.error('Usage : npx tsx examples/verify-log.ts <fichier.json>');
  process.exit(2);
}
let tmp: string | undefined;
try {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-verify-'));
  const copy = path.join(tmp, 'state.json'); // copie isolée : pas de .bak voisin, donc pas de repli silencieux
  try {
    await fs.copyFile(target, copy);
  } catch (err: any) {
    console.error(`Fichier illisible : ${target} (${err?.code ?? err})`);
    process.exit(2);
  }
  const snap = await new MARStorage(copy, { hmacKey: process.env.MAR_HMAC_KEY }).load();
  if (!snap) throw new MARCorruptionError('MAR_CORRUPT', 'fichier vide');
  const n = Object.keys(snap.checkpoints).length;
  console.log(`VALIDE : ${n} checkpoint(s), ${Object.keys(snap.pointers).length} session(s), ${process.env.MAR_HMAC_KEY ? 'MAC vérifié' : 'sans clé HMAC (intégrité seulement, pas d\'authenticité)'}`);
  for (const [session, headHash] of Object.entries(snap.pointers)) {
    const chain: MARCheckpoint[] = [];
    for (let cp: MARCheckpoint | undefined = snap.checkpoints[headHash]; cp; ) {
      chain.push(cp);
      const key: string | null = cp.parentHash ?? cp.parentSessionHash ?? null;
      cp = key === null ? undefined : snap.checkpoints[key];
    }
    console.log(`\nSession « ${session} » : ${chain.length} checkpoint(s) jusqu'à la genèse`);
    for (const cp of chain) console.log(`  depth ${cp.depth}  ${cp.hash.slice(0, 16)}…  ${cp.summary}`);
  }
} catch (err) {
  if (err instanceof MARCorruptionError) {
    console.error(`INVALIDE : ${err.message}`);
    process.exitCode = 1;
  } else {
    console.error(`Erreur : ${(err as Error).message}`);
    process.exitCode = 2;
  }
} finally {
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
}
