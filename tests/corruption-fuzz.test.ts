import { removeTree } from '../src/portable.js';
/**
 * Fuzzing de corruption de MARStorage. Invariant testé pour CHAQUE octet du fichier, modifié de 3 façons :
 * le chargement doit soit REFUSER le fichier, soit rendre un état IDENTIQUE à l'original
 * (headHash, checkpoints, pointers, patches). Jamais un état différent accepté en silence.
 * `backup: false` : sinon un fichier corrompu serait remplacé par la sauvegarde valide (comportement voulu, mais qui masquerait le test).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARStorage } from '../src/mar-storage.js';
import { buildStore } from './helpers/fixtures.js';

const core = (s: any) => JSON.stringify([s.headHash, s.checkpoints, s.pointers, s.patches]);

for (const withKey of [false, true]) {
  test(`fuzz octet par octet (${withKey ? 'avec' : 'sans'} hmacKey)`, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-fz-'));
    const file = path.join(dir, 's.json');
    const opts = { backup: false, ...(withKey ? { hmacKey: 'k'.repeat(32) } : {}) };
    const state = buildStore(3).store.exportState();
    await new MARStorage(file, opts).save(state);
    const original = await fs.readFile(file);
    const expected = core(await new MARStorage(file, opts).load());

    let refused = 0, harmless = 0;
    const harmlessOffsets: string[] = [];
    for (let i = 0; i < original.length; i++) {
      for (const mutate of [(b: number) => b ^ 0x01, (b: number) => b ^ 0xff, (b: number) => (b === 0x30 ? 0x31 : 0x30)]) {
        const buf = Buffer.from(original);
        buf[i] = mutate(buf[i]);
        if (buf[i] === original[i]) continue;
        await fs.writeFile(file, buf);
        let loaded: any;
        try {
          loaded = await new MARStorage(file, opts).load();
        } catch {
          refused++;
          continue;
        }
        assert.ok(loaded !== null, `octet ${i} : fichier existant rendu comme absent`);
        assert.equal(core(loaded), expected, `octet ${i} : état DIFFÉRENT accepté en silence`);
        harmless++;
        harmlessOffsets.push(original.subarray(Math.max(0, i - 12), i + 1).toString('utf8').replace(/\s+/g, ' '));
      }
    }
    // Les seules mutations tolérées sont celles qui ne changent pas l'état (espaces JSON, horodatage savedAt...).
    assert.ok(refused > harmless, 'la grande majorité des corruptions doit être refusée');
    console.log(`  fuzz ${withKey ? 'hmac' : 'sans clé'} : ${original.length} octets, ${refused} refus, ${harmless} sans effet sur l'état`);
    removeTree(dir);
  });
}

test('troncature à toute longueur : toujours refusée', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mar-fz-'));
  const file = path.join(dir, 's.json');
  await new MARStorage(file, { backup: false }).save(buildStore(3).store.exportState());
  const original = await fs.readFile(file);
  // le dernier octet est un saut de ligne éventuel : on teste les troncatures qui retirent au moins l'accolade finale
  for (let len = 0; len < original.length - 2; len++) {
    await fs.writeFile(file, original.subarray(0, len));
    let ok = false;
    try { ok = (await new MARStorage(file, { backup: false }).load()) === null && len > 0; } catch { ok = true; }
    assert.ok(ok || len === 0, `troncature à ${len} octets acceptée`);
  }
  removeTree(dir);
});
