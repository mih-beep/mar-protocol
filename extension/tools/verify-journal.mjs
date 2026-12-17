#!/usr/bin/env node
// Vérifie hors navigateur un export de MAR Observateur.
//   node extension/tools/verify-journal.mjs <export.json> [--count N] [--last HASH]
// --count et --last : valeurs que vous avez conservées ailleurs au moment de l'export. Elles détectent une fin tronquée,
// que la chaîne seule ne voit pas. Code de sortie : 0 si tout est cohérent, 1 sinon, 2 si l'usage est incorrect.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { FORMAT, verifyJournal } from '../lib/seal.mjs';

/** Vérifie le texte d'un export. Retourne `{ ok, message }`. Fonction pure, testée. */
export async function checkExport(text, expect = {}) {
  let data;
  try { data = JSON.parse(text); } catch { return { ok: false, message: 'fichier illisible : JSON invalide' }; }
  if (data?.format !== FORMAT) return { ok: false, message: `format inconnu : ${String(data?.format)}` };
  const v = await verifyJournal(data.exchanges);
  if (!v.ok) return { ok: false, message: `chaîne ALTÉRÉE à l'enregistrement ${v.index} : ${v.reason}` };
  const problems = [];
  if (data.count !== v.count) problems.push(`en-tête : ${String(data.count)} enregistrements annoncés, ${v.count} trouvés`);
  if (data.lastHash !== v.lastHash) problems.push("en-tête : dernier hachage différent de celui du journal");
  if (expect.count !== undefined && expect.count !== v.count) problems.push(`${expect.count} enregistrements attendus, ${v.count} trouvés (fin tronquée ou ajoutée ?)`);
  if (expect.last !== undefined && expect.last !== v.lastHash) problems.push('dernier hachage différent de celui que vous avez conservé');
  if (problems.length) return { ok: false, message: 'chaîne intacte mais incohérente : ' + problems.join(' ; ') };
  return { ok: true, message: `chaîne intacte : ${v.count} enregistrement(s), dernier hachage ${v.lastHash}` };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { count: { type: 'string' }, last: { type: 'string' } } });
  } catch (err) {
    console.error(`Usage incorrecte : ${err.message}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) {
    console.error('Usage : node extension/tools/verify-journal.mjs <export.json> [--count N] [--last HASH]');
    return 2;
  }
  let text;
  try { text = readFileSync(positionals[0], 'utf8'); } catch (err) { console.error(`✗ lecture impossible : ${err.message}`); return 1; }
  const expect = { count: values.count !== undefined ? Number(values.count) : undefined, last: values.last };
  if (expect.count !== undefined && !Number.isInteger(expect.count)) { console.error('--count attend un entier'); return 2; }
  const res = await checkExport(text, expect);
  console.log(`${res.ok ? '✓' : '✗'} ${res.message}`);
  return res.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
