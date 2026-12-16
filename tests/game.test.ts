import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

const run = (...a: string[]) => spawnSync(process.execPath, ['--import', 'tsx', path.resolve('examples/game-npc.ts'), ...a], { encoding: 'utf8', timeout: 60_000 });

test('examples/game-npc.ts --fake : tourne sans moteur, PNJ endormis/réveillés, intégrité vérifiée, KV injecté puis ignoré avec un autre modèle', () => {
  const r = run('--fake');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /PNJ endormis : 2 \(RAM d'agent : 0 onglets ouverts\)/);
  assert.match(r.stdout, /forgeron \(2 souvenirs\)/);
  assert.match(r.stdout, /Intégrité de tout le monde : vérifiée/);
  assert.match(r.stdout, /Scène \(KV\) : injectée, prefill de \d+ tokens évité/);
  assert.match(r.stdout, /Autre modèle : ignorée \(model\)/);
});

test('examples/game-npc.ts --bench : produit des mesures et refuse un argument invalide', () => {
  const r = run('--bench', '300', '--depth', '3');
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /300 PNJ, 3 échange\(s\)/); assert.match(r.stdout, /réveil\s+: [\d.]+ ms/);
  assert.notEqual(run('--bench', 'abc').status, 0);
});
