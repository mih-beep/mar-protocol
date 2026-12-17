import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MARStatsLog, aggregate, tourFromTurn, rangeStart, WORDS_PER_TOKEN, type MARStatsTour } from '../src/stats.js';
import { removeTree } from '../src/portable.js';

const ID = (n: number) => n.toString(16).padStart(64, '0');
const at = (iso: string) => new Date(iso);

function tmpLog(): { dir: string; log: MARStatsLog; cleanup: () => void } {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mar-stats-')), 'stats');
  return { dir, log: new MARStatsLog(dir), cleanup: () => removeTree(path.dirname(dir)) };
}

test('tour complet : baseline chars/4 (estimation marquée), économie = baseline − prefill, pas incomplet', () => {
  const t = tourFromTurn({ id: ID(1), ts: at('2026-12-10T10:00:00Z'), prefill: 1000, decode: 50, historyChars: 8000, totalMs: 1200 });
  assert.equal(t.baseline, 2000);
  assert.equal(t.baselineMethod, 'chars4');
  assert.equal(t.saved, 1000);
  assert.equal(t.incomplete, undefined);
  assert.deepEqual(t.verifications, { ok: 0, fail: 0 });
});

test('tour incomplet : moteur sans compteurs => prefill et économie null, jamais une estimation déguisée', () => {
  const t = tourFromTurn({ id: ID(2), ts: at('2026-12-10T10:00:00Z'), prefill: undefined, decode: 12, historyChars: 4000, totalMs: 900 });
  assert.equal(t.prefill, null);
  assert.equal(t.saved, null);
  assert.equal(t.incomplete, true);
  assert.equal(t.baseline, 1000, 'la base reste une estimation signalée par sa méthode');
  const sansSortie = tourFromTurn({ id: ID(3), ts: at('2026-12-10T10:00:00Z'), prefill: 10, decode: null, historyChars: 40, totalMs: 5 });
  assert.equal(sansSortie.incomplete, true);
});

test('non-streaming : TTFT = total, genMs = 0', () => {
  const t = tourFromTurn({ id: ID(4), ts: at('2026-12-10T10:00:00Z'), prefill: 5, decode: 5, historyChars: 40, totalMs: 777.4 });
  assert.equal(t.streamed, false);
  assert.equal(t.ttftMs, t.totalMs);
  assert.equal(t.genMs, 0);
  assert.equal(t.totalMs, 777);
});

test('agrégation : sommes exactes, comparaison honnête (seulement les tours mesurés des deux côtés)', () => {
  const a = tourFromTurn({ id: ID(5), ts: at('2026-12-10T10:00:00Z'), prefill: 100, decode: 10, historyChars: 800, totalMs: 10 }); // base 200, saved 100
  const b = tourFromTurn({ id: ID(6), ts: at('2026-12-10T10:01:00Z'), prefill: 50, decode: 10, historyChars: 400, totalMs: 20 }); // base 100, saved 50
  const c = tourFromTurn({ id: ID(7), ts: at('2026-12-10T10:02:00Z'), prefill: undefined, decode: 1, historyChars: 4000, totalMs: 5 }); // incomplet
  const agg = aggregate([a, b, c]);
  assert.equal(agg.turns, 3);
  assert.equal(agg.complete, 2);
  assert.equal(agg.incomplete, 1);
  assert.equal(agg.saved, 150);
  assert.equal(agg.comparedWithout, 300);
  assert.equal(agg.comparedWith, 150);
  assert.equal(agg.savedRatio, 0.5);
  assert.equal(agg.savedWords, Math.round(150 * WORDS_PER_TOKEN));
  assert.equal(agg.totalMs, 35);
  assert.equal(agg.baselineEstimated, true);
});

test('zéro économie (conversation courte) : barre à 0, pas de minimum visuel', () => {
  const court = tourFromTurn({ id: ID(8), ts: at('2026-12-10T10:00:00Z'), prefill: 300, decode: 5, historyChars: 400, totalMs: 4 }); // base 100 < prefill 300
  assert.equal(court.saved, 0);
  const agg = aggregate([court]);
  assert.equal(agg.savedRatio, 0);
  assert.equal(agg.savedWords, 0);
  assert.equal(aggregate([]).savedRatio, 0);
});

test('retours 👍/👎 : comptés, le plus récent l\'emporte, ratio sur les seuls votes', () => {
  const { dir, log, cleanup } = tmpLog();
  try {
    const t1 = tourFromTurn({ id: ID(9), ts: at('2026-12-10T10:00:00Z'), prefill: 10, decode: 2, historyChars: 80, totalMs: 3 });
    const t2 = tourFromTurn({ id: ID(10), ts: at('2026-12-10T10:01:00Z'), prefill: 10, decode: 2, historyChars: 80, totalMs: 3 });
    log.append(t1); log.append(t2);
    log.append({ kind: 'feedback', tourId: ID(9), vote: 'up', ts: '2026-12-10T10:05:00.000Z' });
    log.append({ kind: 'feedback', tourId: ID(9), vote: 'down', ts: '2026-12-10T10:06:00.000Z' });
    log.append({ kind: 'feedback', tourId: ID(10), vote: 'up', ts: '2026-12-10T10:07:00.000Z' });
    const { tours } = log.views('all', at('2026-12-11T00:00:00Z'));
    assert.equal(tours.find((t) => t.id === ID(9))!.feedback, 'down', 'le dernier vote l\'emporte');
    const agg = aggregate(tours);
    assert.deepEqual(agg.feedback, { up: 1, down: 1, positiveRatio: 0.5 });
    assert.equal(log.tour(ID(10))!.feedback, 'up');
    assert.equal(log.hasTour(ID(99)), false);
    assert.equal(aggregate([]).feedback.positiveRatio, null, 'aucun vote : pas de pourcentage inventé');
    assert.ok(dir.length > 0);
  } finally { cleanup(); }
});

test('stats-AAAA-MM.jsonl en 0600, rotation mensuelle, ligne corrompue ignorée sans échec', () => {
  const { dir, log, cleanup } = tmpLog();
  try {
    log.append(tourFromTurn({ id: ID(11), ts: at('2026-11-30T23:00:00Z'), prefill: 1, decode: 1, historyChars: 8, totalMs: 1 }));
    log.append(tourFromTurn({ id: ID(12), ts: at('2026-12-01T01:00:00Z'), prefill: 1, decode: 1, historyChars: 8, totalMs: 1 }));
    assert.deepEqual(fs.readdirSync(dir).sort(), ['stats-2026-11.jsonl', 'stats-2026-12.jsonl']);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dir, 'stats-2026-12.jsonl')).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    }
    fs.appendFileSync(path.join(dir, 'stats-2026-12.jsonl'), '{ ligne coupée\n');
    fs.appendFileSync(path.join(dir, 'stats-2026-12.jsonl'), '{"kind":"autre"}\n');
    const lu = log.readAll();
    assert.equal(lu.tours.length, 2);
    assert.equal(lu.skipped, 2, 'JSON invalide et type inconnu comptés, sans crash');
  } finally { cleanup(); }
});

test('périodes : aujourd\'hui, 7 jours, 30 jours, tout', () => {
  const now = at('2026-12-17T15:00:00');
  const { dir, log, cleanup } = tmpLog();
  try {
    log.append(tourFromTurn({ id: ID(13), ts: new Date(now.getTime() - 60_000), prefill: 1, decode: 1, historyChars: 8, totalMs: 1 })); // il y a 1 min
    log.append(tourFromTurn({ id: ID(14), ts: new Date(now.getTime() - 3 * 86400_000), prefill: 1, decode: 1, historyChars: 8, totalMs: 1 }));
    log.append(tourFromTurn({ id: ID(15), ts: new Date(now.getTime() - 20 * 86400_000), prefill: 1, decode: 1, historyChars: 8, totalMs: 1 }));
    assert.equal(log.views('today', now).tours.length, 1);
    assert.equal(log.views('week', now).tours.length, 2);
    assert.equal(log.views('month', now).tours.length, 3);
    assert.equal(log.views('all', now).tours.length, 3);
    assert.ok(rangeStart('today', now).getHours() === 0);
  } finally { cleanup(); }
});

test('composition cohérente : économie = max(0, base − prefill) pour chaque tour', () => {
  for (const [h, p] of [[100, 10], [10, 100], [0, 0], [7, 3]] as const) {
    const t: MARStatsTour = tourFromTurn({ id: ID(16), ts: at('2026-12-10T10:00:00Z'), prefill: p, decode: 1, historyChars: h * 4, totalMs: 1 });
    assert.equal(t.saved, Math.max(0, h - p));
  }
});
