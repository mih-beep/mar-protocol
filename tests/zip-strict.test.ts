import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipWrite, zipRead, MARZipError } from '../src/zip.js';

// Archives fabriquées à la main : on modifie les octets d'un .mar valide et on vérifie le refus.
const EOCD_SIG = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const TEXT = Buffer.from('bonjour '.repeat(200)); // compressible : l'entrée est en deflate, pas en stored

function single(): Buffer {
  return zipWrite([{ name: 'a.txt', data: TEXT }]);
}

function layout(buf: Buffer) {
  const eocd = buf.lastIndexOf(EOCD_SIG);
  return { eocd, cdOff: buf.readUInt32LE(eocd + 16), cdSize: buf.readUInt32LE(eocd + 12) };
}

test('zip strict : archive propre relue à l’identique', () => {
  const out = zipRead(single());
  assert.deepEqual(out.get('a.txt'), TEXT);
});

test('zip strict : données parasites après le flux deflate → refus', () => {
  // Une entrée dont csize déborde le flux deflate : les 5 octets en trop ne doivent pas être ignorés.
  const buf = single();
  const { eocd, cdOff } = layout(buf);
  const junk = Buffer.from('XXXXX');
  const out = Buffer.concat([buf.subarray(0, cdOff), junk, buf.subarray(cdOff, eocd), buf.subarray(eocd)]);
  const newCdOff = cdOff + junk.length;
  out.writeUInt32LE(buf.readUInt32LE(18) + junk.length, 18); // csize, en-tête local
  out.writeUInt32LE(buf.readUInt32LE(cdOff + 20) + junk.length, newCdOff + 20); // csize, répertoire central
  out.writeUInt32LE(newCdOff, out.lastIndexOf(EOCD_SIG) + 16); // décalage du répertoire central
  assert.throws(() => zipRead(out), (e: unknown) => e instanceof MARZipError && /octets non déclarés après les données compressées/.test(e.message));
});

test('zip strict : octets glissés entre le répertoire central et la fin d’archive → refus', () => {
  const buf = single();
  const { eocd } = layout(buf);
  const out = Buffer.concat([buf.subarray(0, eocd), Buffer.from('XXXXX'), buf.subarray(eocd)]);
  assert.throws(() => zipRead(out), MARZipError);
});

test('zip strict : octets glissés dans le répertoire central (taille ajustée) → refus', () => {
  // Le décalage de fin reste cohérent ; c'est le contrôle « répertoire central entièrement parcouru » qui échoue.
  const buf = single();
  const { eocd, cdSize } = layout(buf);
  const junk = Buffer.from('XXXXX');
  const out = Buffer.concat([buf.subarray(0, eocd), junk, buf.subarray(eocd)]);
  out.writeUInt32LE(cdSize + junk.length, eocd + junk.length + 12);
  assert.throws(() => zipRead(out), (e: unknown) => e instanceof MARZipError && /octets non déclarés dans le répertoire central/.test(e.message));
});

test('zip strict : plusieurs entrées deflate et stored relues sans régression', () => {
  const entries = [
    { name: 'dossier/texte.txt', data: TEXT },
    { name: 'petit.bin', data: Buffer.from([1, 2, 3]) },
    { name: 'vide', data: Buffer.alloc(0) },
  ];
  const out = zipRead(zipWrite(entries));
  for (const e of entries) assert.deepEqual(out.get(e.name), Buffer.from(e.data));
});
