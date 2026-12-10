import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';

test('README : tout fichier cité sous examples/ ou src/ existe', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const cited = new Set([...readme.matchAll(/\b((?:examples|src)\/[\w./-]+\.ts)\b/g)].map((m) => m[1]));
  assert.ok(cited.size >= 8, 'le README doit citer des fichiers (le motif de recherche est-il encore valide ?)');
  const missing = [...cited].filter((f) => !fs.existsSync(new URL(`../${f}`, import.meta.url)));
  assert.deepEqual(missing, [], `fichiers cités dans le README mais absents : ${missing.join(', ')}`);
});
