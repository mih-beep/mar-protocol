/**
 * Glass Box : un dossier d'audit LISIBLE à côté du `.mar` (`memoire.audit/`), pour qu'un humain (auditeur, médecin, joueur)
 * voie ce que l'IA a lu et répondu à chaque tour sans parser de JSONL chaîné ni ouvrir une archive.
 *
 *   index.md                 vue d'ensemble : fichier, sessions, modèles déclarés, verdict de vérification
 *   session-<id>.md          l'historique, tour par tour
 *   turns/<id>.jsonl         copie brute du journal des tours (lisible par une machine, chaînée)
 *   audit.manifest.json      empreinte de chaque fichier d'audit, du `.mar`, des têtes du journal ; signé si une clé est fournie
 *
 * Le dossier est DÉRIVÉ de façon déterministe : mêmes entrées, mêmes octets. `marVerifyAudit` régénère tout depuis le `.mar` et le
 * journal puis compare : un fichier retouché à la main, même avec un manifeste réécrit, est détecté.
 *
 * Ce que l'audit prouve : questions, réponses, ordre et checkpoints = contenu scellé du `.mar` (vérifié). Pour chaque tour
 * journalisé : l'entrée enregistrée est cohérente (empreintes, chaînage), liée au checkpoint, et chaque message de contexte
 * est retrouvé dans le contenu scellé. Ce qu'il ne prouve pas : que ces octets sont bien ceux reçus par le modèle, ni quel modèle a
 * répondu ; ni l'authenticité de l'ensemble sans signature et ancre (voir le README).
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { marReadFile, marWriteFile, MARFileError, type MARFileContent, type MARTrustOptions } from './mar-file.js';
import { parentKeyOf } from './store.js';
import { marSignDigest, marVerifyDigestSignature, type MARDigestSignature } from './signature.js';
import { marParseTurnLines, marVerifyTurnRecords, marCanon, type MARTurnRecord } from './turnlog.js';
import { parseSealedMessage } from './rag.js';
import { byCodepoint, listDirSorted } from './portable.js';


export const MAR_AUDIT_FORMAT = 'MAR-AUDIT';
const sha = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');
const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface MARAuditManifest {
  format: typeof MAR_AUDIT_FORMAT; version: 1;
  marFile: { sha256: string; bytes: number; globalHash: string; name?: string };
  files: Record<string, string>;
  /** Dernière empreinte du journal des tours, par session (ancre l'état du journal). */
  turnHeads: Record<string, string>;
  globalHash: string;
  seal?: MARDigestSignature;
}
export interface MARAuditResult { files: Map<string, string>; manifest: MARAuditManifest; manifestText: string; summary: { sessions: number; turns: number; journaled: number; rejected: number } }

const fence = (text: string): string => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = '`'.repeat(longest + 1);
  return `${f}text\n${text}\n${f}`;
};
const short = (h: string | null | undefined): string => (h ? h.slice(0, 16) + '…' : '—');
const flat = (s: string): string => s.replace(/\s+/g, ' ').trim();
const textOf = (raw: string): { role: string; text: string } => {
  try { const m = parseSealedMessage(raw); return { role: m.role, text: m.content }; } catch { return { role: '?', text: raw }; }
};
/** Mise en forme indépendante de l'ordre des clés : le journal relu depuis le disque (clés triées) donne les mêmes octets que celui en mémoire. */
const pretty = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(JSON.parse(marCanon(v)), null, 2));

interface TurnView { depth: number; hash: string; parent: string | null; messages: string[]; record?: MARTurnRecord; verdict: string; checks: string[]; bad: boolean }

export function marBuildAudit(content: MARFileContent, fileBytes: Buffer, turns: ReadonlyMap<string, readonly MARTurnRecord[]> = new Map(), options: { signingKey?: string; fileName?: string } = {}): MARAuditResult {
  const files = new Map<string, string>();
  const m = content.manifest;
  const allSealed = new Set<string>();
  const allDocs = new Set<string>();
  for (const c of content.checkpoints.values()) for (const raw of c.messages) { allSealed.add(raw); const p = textOf(raw); if (p.role === 'document') allDocs.add(p.text); }
  const hasLibraries = m.sessions.some((s) => s.id.startsWith('lib-'));
  const turnHeads: Record<string, string> = {};
  const indexRows: string[] = [];
  const models = new Set<string>();
  let nTurns = 0, nJournaled = 0, nRejected = 0;

  for (const s of [...m.sessions].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    // chaîne de la session, du plus ancien au plus récent
    const chain = [...content.checkpoints.values()].filter((c) => c.session === s.id).sort((a, b) => a.cp.depth - b.cp.depth);
    const records = [...(turns.get(s.id) ?? [])];
    const chainCheck = records.length ? marVerifyTurnRecords(s.id, records) : { ok: true as const };
    if (records.length && chainCheck.ok) turnHeads[s.id] = records[records.length - 1].recordHash;
    const byCp = new Map(records.filter((r) => r.checkpointHash !== null).map((r) => [r.checkpointHash as string, r]));
    const seenBefore = new Set<string>();
    const views: TurnView[] = [];
    for (const c of chain) {
      const r = byCp.get(c.cp.hash);
      const v: TurnView = { depth: c.cp.depth, hash: c.cp.hash, parent: parentKeyOf(c.cp), messages: c.messages, record: r, verdict: '', checks: [], bad: false };
      if (!r) v.verdict = 'Intègre (scellé) — entrée non journalisée : seules la question et la réponse sont connues';
      else if (!chainCheck.ok) { v.verdict = 'Rejeté / Altéré'; v.bad = true; v.checks.push(`✗ journal des tours : ${chainCheck.error}`); }
      else {
        const sealedUser = JSON.stringify({ role: 'user', content: r.question });
        const sealedAns = JSON.stringify({ role: 'assistant', content: r.output.text });
        const ok = (cond: boolean, yes: string, no: string): void => { v.checks.push(`${cond ? '✓' : '✗'} ${cond ? yes : no}`); if (!cond) v.bad = true; };
        ok(r.checkpointHash === c.cp.hash, 'lié au checkpoint', 'checkpoint différent');
        ok(r.parentHash === v.parent || (r.parentHash === null && v.parent === null), 'checkpoint parent concordant', `parent enregistré ${short(r.parentHash)} ≠ parent scellé ${short(v.parent)}`);
        ok(c.messages[0] === sealedUser && c.messages[1] === sealedAns && c.messages.length === 2, 'question et réponse enregistrées = contenu scellé', 'la question ou la réponse enregistrée ne correspond pas au contenu scellé');
        let found = 0, missing = 0, notCheckable = 0, unverified = 0;
        for (const x of r.input.context) {
          const rendered = JSON.stringify({ role: x.role, content: x.content });
          if (seenBefore.has(rendered)) { found++; continue; }
          if (x.origin === 'rag' && x.content.startsWith('[Extrait du document')) {
            const body = x.content.slice(x.content.indexOf('\n') + 1);
            if (allDocs.has(body)) { found++; continue; }
            if (!hasLibraries) { notCheckable++; continue; }
            missing++; continue;
          }
          if (x.origin === 'rag' && allSealed.has(rendered)) { found++; continue; }
          if (x.origin === 'rag' && r.input.rag && r.input.rag.unverified > 0) { unverified++; continue; }
          missing++;
        }
        ok(missing === 0, `${found} message(s) de contexte retrouvé(s) dans le contenu scellé${notCheckable ? `, ${notCheckable} passage(s) de bibliothèque non vérifiable(s) (bibliothèque absente du fichier)` : ''}${unverified ? `, ${unverified} passage(s) du RAG déclaré(s) non vérifié(s)` : ''}`, `${missing} message(s) de contexte introuvable(s) dans le contenu scellé`);
        v.checks.push(`✓ empreinte de l'entrée ${short(r.inputHash)} et de la sortie ${short(r.outputHash)} recalculées`);
        v.verdict = v.bad ? 'Rejeté / Altéré' : 'Vérifié / Intègre';
        nJournaled++;
        if (r.model) models.add(r.model);
      }
      if (v.bad) nRejected++;
      nTurns++;
      for (const raw of c.messages) seenBefore.add(raw);
      views.push(v);
    }
    const unsealed = records.filter((r) => r.checkpointHash === null);
    const lines: string[] = [];
    lines.push(`# Session ${s.id}`, '', `- Tête : \`${s.head.hash}\` (profondeur ${s.head.depth})`, `- Checkpoints : ${s.checkpoints} — messages scellés : ${s.messages}${s.linked ? ' — session parente (incluse pour que la chaîne se vérifie)' : ''}`);
    if (records.length) lines.push(`- Journal des tours : ${records.length} entrée(s), chaînage ${chainCheck.ok ? 'intact' : 'ROMPU : ' + chainCheck.error}`);
    lines.push('');
    for (const v of views) {
      lines.push(`## Tour ${v.depth}${v.record ? '' : ' (checkpoint)'}`, '');
      lines.push(`- Checkpoint : \`${v.hash}\``, `- Checkpoint parent : ${v.parent ? '`' + v.parent + '`' : '— (genèse)'}`);
      if (v.record) lines.push(`- Horodatage (déclaré par le proxy) : ${v.record.ts}`, `- Modèle (nom de la requête, non prouvé) : ${v.record.model ?? 'non précisé'}`, `- Protocole : ${v.record.dialect}`, `- Fenêtre : ${v.record.input.windowSize} tokens`);
      lines.push(`- **Statut : ${v.verdict}**`, '');
      if (v.record) {
        const r = v.record;
        lines.push('### Entrée effective envoyée au modèle', '');
        lines.push('**Prompt système**', '', fence(r.input.system === undefined || r.input.system === null ? '(aucun)' : pretty(r.input.system)), '');
        const seg = (o: string, title: string): void => {
          const ms = r.input.context.filter((x) => x.origin === o);
          lines.push(`**${title}** (${ms.length})`, '');
          if (ms.length === 0) lines.push('_(aucun)_', '');
          for (const x of ms) lines.push(`*${x.role}*`, '', fence(x.content), '');
        };
        seg('stable', 'Historique figé (préfixe stable, identique d\'un tour à l\'autre)');
        seg('rag', 'Sélection du RAG (passages réellement injectés)');
        seg('recent', 'Derniers messages inclus');
        lines.push('**Tour courant du client** (question et éventuels appels d\'outils ; binaires remplacés par leur empreinte)', '', fence(pretty(r.input.tail)), '');
        lines.push(`**Preuve — empreinte de l'entrée consolidée** : \`${r.inputHash}\``, '');
        lines.push('### Sortie effective', '', fence(r.output.text), '');
        if (r.output.toolCalls.length) lines.push('**Appels d\'outils**', '', fence(pretty(r.output.toolCalls)), '');
        lines.push(`**Empreinte de la sortie** : \`${r.outputHash}\``, '');
      } else {
        lines.push('### Contenu scellé', '');
        for (const raw of v.messages) { const t = textOf(raw); lines.push(`*${t.role}*`, '', fence(t.role === 'document' && t.text.length > 400 ? t.text.slice(0, 400) + ' […]' : t.text), ''); }
      }
      if (v.checks.length) lines.push('### Vérifications', '', ...v.checks.map((x) => `- ${x}`), '');
    }
    if (unsealed.length) {
      lines.push('## Réponses non scellées (appels d\'outils)', '', 'MAR ne scelle que les réponses finales en texte : une réponse qui demande un outil est journalisée ici, sans checkpoint.', '');
      for (const r of unsealed) lines.push(`- ${r.ts} — après le checkpoint ${short(r.parentHash)} — appels : ${flat(marCanon(r.output.toolCalls)).slice(0, 300)} — empreinte \`${r.recordHash.slice(0, 16)}…\``);
      lines.push('');
    }
    files.set(`session-${s.id}.md`, lines.join('\n'));
    if (records.length) files.set(`turns/${s.id}.jsonl`, records.map((r) => marCanon(r)).join('\n') + '\n');
    indexRows.push(`| ${s.id} | ${s.messages} | ${s.head.depth} | \`${short(s.head.hash)}\` | ${records.length ? (chainCheck.ok ? `${records.length} tour(s), chaîne intacte` : 'journal altéré') : 'aucun journal'} | ${views.filter((v) => v.bad).length === 0 ? 'Vérifié / Intègre' : 'Rejeté / Altéré'} |`);
  }
  const idx = [
    `# Audit de ${options.fileName ?? 'la mémoire'}`, '',
    `- Fichier .mar : empreinte SHA-256 \`${sha(fileBytes)}\`, ${fileBytes.length} octets`,
    `- Empreinte globale du manifeste : \`${m.globalHash}\``, `- Exporté le : ${m.exportedAt} — agent : ${m.agent}`,
    `- Signature du fichier : ${content.trust.signature === 'none' ? 'aucune' : 'clé ' + content.trust.keyId?.slice(0, 16) + '… (' + (content.trust.signature === 'trusted' ? 'clé de confiance' : 'valide, clé non confrontée à une clé de confiance') + ')'}`,
    `- Modèles déclarés par les requêtes : ${models.size ? [...models].join(', ') : 'aucun (pas de journal)'}`,
    `- **Résultat de vérification : ${nRejected === 0 ? 'Vérifié / Intègre' : `Rejeté / Altéré (${nRejected} tour(s))`}** — ${m.sessions.length} session(s), ${nTurns} tour(s) scellé(s), dont ${nJournaled} avec entrée journalisée`, '',
    '| Session | Messages | Profondeur | Tête | Journal | Statut |', '|---|---|---|---|---|---|', ...indexRows, '',
    '## Ce que cet audit prouve, et ne prouve pas', '',
    '- Prouvé : les questions, réponses et leur ordre sont exactement le contenu scellé du fichier .mar, dont la chaîne a été recalculée.',
    '- Prouvé pour les tours journalisés : l\'entrée enregistrée est cohérente (empreintes, chaînage), liée au checkpoint, et chaque message de contexte provient du contenu scellé.',
    '- Non prouvé : que le modèle a reçu exactement ces octets (déclaration du proxy), ni quel modèle a répondu (nom de la requête), ni la date (horloge locale).',
    '- Non prouvé sans signature ni ancre : que ce fichier est l\'historique que vous avez réellement tenu. Voir `mar export --sign-key` et `mar anchor`.', ''
  ].join('\n');
  files.set('index.md', idx);

  const hashes: Record<string, string> = {};
  for (const [k, v] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) hashes[k] = sha(v);
  const marFile = { sha256: sha(fileBytes), bytes: fileBytes.length, globalHash: m.globalHash, ...(options.fileName ? { name: options.fileName } : {}) };
  const globalHash = sha(marCanon([MAR_AUDIT_FORMAT, 1, marFile, hashes, turnHeads]));
  const manifest: MARAuditManifest = { format: MAR_AUDIT_FORMAT, version: 1, marFile, files: hashes, turnHeads, globalHash, ...(options.signingKey ? { seal: marSignDigest('audit-seal', globalHash, options.signingKey) } : {}) };
  return { files, manifest, manifestText: JSON.stringify(manifest, null, 2) + '\n', summary: { sessions: m.sessions.length, turns: nTurns, journaled: nJournaled, rejected: nRejected } };
}

/** Lit le journal d'un dossier (`<session>.jsonl`) : les entrées sont vérifiées par `marBuildAudit`. */
export function marReadTurnDir(dir: string): Map<string, MARTurnRecord[]> {
  const out = new Map<string, MARTurnRecord[]>();
  let names: string[] = [];
  try { names = listDirSorted(dir); } catch { return out; }
  for (const f of names) if (f.endsWith('.jsonl') && SESSION_RE.test(f.slice(0, -6))) out.set(f.slice(0, -6), marParseTurnLines(fs.readFileSync(path.join(dir, f), 'utf8')));
  return out;
}

/**
 * Écrit le dossier d'audit. Il contient le contenu des conversations : fichiers en 0600 et dossiers en 0700.
 * `marWriteFile` remplace chaque fichier par un temporaire privé, donc le mode vaut aussi pour un fichier déjà présent.
 */
export function marWriteAudit(dir: string, result: MARAuditResult): void {
  const root = path.resolve(dir);
  fs.mkdirSync(path.join(root, 'turns'), { recursive: true, mode: 0o700 });
  for (const [name, text] of result.files) marWriteFile(path.join(root, name), Buffer.from(text, 'utf8'));
  marWriteFile(path.join(root, 'audit.manifest.json'), Buffer.from(result.manifestText, 'utf8'));
}

export type MARAuditVerdict = { ok: true; summary: MARAuditResult['summary']; signature: 'none' | 'valid-untrusted' | 'trusted' } | { ok: false; error: string };

/**
 * Vérifie un dossier d'audit : empreintes des fichiers, signature, puis RÉGÉNÉRATION complète depuis le `.mar` et le journal
 * (copie dans `turns/`) et comparaison octet pour octet. `trust` porte sur la signature de l'AUDIT ; `marTrust` sur celle du .mar. Ne lève jamais.
 */
export function marVerifyAudit(dir: string, marBytes: Buffer, trust: MARTrustOptions = {}, marTrust: MARTrustOptions = {}): MARAuditVerdict {
  try {
    const root = path.resolve(dir);
    const text = fs.readFileSync(path.join(root, 'audit.manifest.json'), 'utf8');
    const man = JSON.parse(text) as MARAuditManifest;
    if (JSON.stringify(man, null, 2) + '\n' !== text) return { ok: false, error: 'manifeste d\'audit non canonique (altéré ?)' };
    if (man.format !== MAR_AUDIT_FORMAT || man.version !== 1) return { ok: false, error: "ce n'est pas un manifeste d'audit MAR" };
    let signature: 'none' | 'valid-untrusted' | 'trusted' = 'none';
    if (man.seal) {
      if (!marVerifyDigestSignature('audit-seal', man.globalHash, man.seal)) return { ok: false, error: "signature de l'audit invalide" };
      signature = trust.trustedPublicKey !== undefined && man.seal.publicKey === trust.trustedPublicKey ? 'trusted' : 'valid-untrusted';
    }
    if ((trust.trustedPublicKey !== undefined || trust.requireSignature) && (!man.seal || (trust.trustedPublicKey !== undefined && man.seal.publicKey !== trust.trustedPublicKey))) return { ok: false, error: "l'audit n'est pas signé par la clé de confiance" };
    if (sha(marBytes) !== man.marFile.sha256) return { ok: false, error: "cet audit ne correspond pas à ce fichier .mar (empreinte différente)" };
    const content = marReadFile(marBytes, {}, marTrust); // la confiance dans le .mar lui-même est un autre contrôle (mar verify --trusted-key)
    const turns = marReadTurnDir(path.join(root, 'turns'));
    const regen = marBuildAudit(content, marBytes, turns, { fileName: man.marFile.name });
    const onDisk = new Set<string>();
    const walk = (d: string, rel: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => byCodepoint(a.name, b.name))) { const r = rel ? `${rel}/${e.name}` : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else if (r !== 'audit.manifest.json') onDisk.add(r); } };
    walk(root, '');
    for (const name of onDisk) if (!(name in man.files)) return { ok: false, error: `fichier non déclaré dans l'audit : ${name}` };
    for (const [name, h] of Object.entries(man.files)) {
      const real = fs.readFileSync(path.join(root, name), 'utf8');
      if (sha(real) !== h) return { ok: false, error: `${name} a été modifié (empreinte différente du manifeste)` };
      if (regen.files.get(name) !== real) return { ok: false, error: `${name} ne correspond pas à ce qu'on déduit du fichier .mar et du journal` };
    }
    if (Object.keys(man.files).length !== regen.files.size) return { ok: false, error: "la liste des fichiers d'audit ne correspond pas à ce qu'on déduit du fichier .mar" };
    if (regen.manifest.globalHash !== man.globalHash) return { ok: false, error: "l'empreinte globale de l'audit ne correspond pas" };
    if (regen.summary.rejected > 0) return { ok: false, error: `${regen.summary.rejected} tour(s) rejeté(s) / altéré(s) : voir le détail dans les fichiers session-*.md` };
    return { ok: true, summary: regen.summary, signature };
  } catch (err) {
    return { ok: false, error: err instanceof MARFileError ? err.message : `audit illisible : ${(err as Error).message}` };
  }
}
