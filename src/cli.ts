/**
 * Ligne de commande unifiée `mar`.
 *
 *   mar chat                       converse avec un modèle Ollama, mémoire MAR sur disque
 *   mar proxy                      proxy compatible OpenAI (http://localhost:8080/v1)
 *   mar ingest <fichier...>        scelle des documents (txt, md, pdf) dans une bibliothèque
 *   mar export                     écrit un fichier .mar (une session, ou --all)
 *   mar import <fichier.mar>       importe un .mar après vérification complète, sans rien écraser
 *   mar verify <fichier.mar>       vérifie un .mar sans l'importer (ou --dir : le store local)
 *   mar keygen                     génère une paire de clés de signature Ed25519
 *   mar anchor <fichier.mar>       écrit le fichier .anchor (têtes + empreinte), à confier à un tiers
 *   mar audit <fichier.mar>        dossier d'audit lisible (Glass Box) à côté du .mar, ou --verify <dossier>
 *
 * `main` est exportée pour les tests : elle ne touche ni à process.exit ni à la sortie standard hors de `io`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { MARDiskStore, marVerifyAll, type MARStore } from './store.js';
import { MARDocumentIngester, MAR_DEFAULT_LIBRARY } from './ingest.js';
import { MARLocalRag } from './rag-local.js';
import { MAROllama } from './adapters/mar-ollama.js';
import { MAROpenAIProxy } from './proxy.js';
import { MARMediaStore } from './media.js';
import { marExportFile, marImportFile, marVerifyFile, marScanStore, marWriteFile, MARFileError, type MARConflictChoice } from './mar-file.js';
import { marVerifyArchive } from './archive.js';
import { marGenerateSigningKeys, marKeyFingerprint } from './signature.js';
import { marCreateAnchor, marParseAnchor, type MARAnchorFile } from './anchor-file.js';
import { marBuildAudit, marReadTurnDir, marVerifyAudit, marWriteAudit } from './audit.js';
import { marReadFile, type MARTrustOptions } from './mar-file.js';
import { MARTurnLog } from './turnlog.js';
import * as crypto from 'node:crypto';
import type { MAR_RAG_Interface } from './rag.js';

export interface MARCliIO {
  out: (text: string) => void;
  err: (text: string) => void;
  /** Pose une question à l'utilisateur ; undefined si l'entrée est fermée. Absent : non interactif. */
  ask?: (question: string) => Promise<string | undefined>;
  /** Lignes saisies (mode `chat` interactif). */
  lines?: () => AsyncIterable<string>;
  env: Record<string, string | undefined>;
  cwd: string;
  /** `mar proxy` s'arrête quand ce signal est levé (Ctrl-C dans le vrai programme). */
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

const VERSION = ((): string => {
  try { return (JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version; } catch { return '0.0.0'; }
})();

const HELP = `mar ${VERSION} — mémoire vérifiable pour l'IA locale

Usage : mar <commande> [options]

Commandes
  chat                 Converser avec un modèle Ollama (la mémoire survit aux redémarrages)
  proxy                Lancer le proxy compatible OpenAI (http://localhost:8080/v1)
  ingest <fichier...>  Sceller des documents (txt, md, pdf) pour que l'IA puisse s'y référer
  export               Écrire un fichier .mar (votre mémoire dans un seul fichier)
  import <fichier>     Importer un fichier .mar (vérification complète, rien n'est écrasé)
  verify <fichier>     Vérifier un fichier .mar sans l'importer
  keygen               Générer une paire de clés de signature (Ed25519)
  anchor <fichier>     Écrire le fichier .anchor (têtes des sessions + empreinte du .mar)
  audit <fichier>      Dossier d'audit lisible : ce que l'IA a lu et répondu, tour par tour

Options communes
  --dir <dossier>      Dossier de la mémoire (défaut : ./.mar)
  -h, --help           Aide de la commande     -v, --version

Exemples
  mar ingest contrat.pdf
  mar proxy --port 8080 --window-size 4000
  mar export --all --output ~/Bureau/tout.mar
  mar verify ~/Bureau/tout.mar
  mar keygen --out ma-cle && mar export --all --sign-key ma-cle.key --anchor --with-audit
  mar verify tout.mar --trusted-key ma-cle.pub --anchor tout.anchor
`;

const HELPS: Record<string, string> = {
  chat: `mar chat [message...] [options]
  Sans message : conversation interactive (ligne vide ou Ctrl-D pour finir).
  --model <nom>          Modèle Ollama (ou variable MAR_MODEL / OLLAMA_MODEL)
  --ollama-url <url>     Défaut : http://localhost:11434
  --session <nom>        Conversation à poursuivre (défaut : default)
  --window-size <n>      Fenêtre active en tokens (256 à 10 000 000, défaut 4000)
  --library <nom>        Bibliothèque de documents consultable (répétable ; défaut : ${MAR_DEFAULT_LIBRARY})
  --no-rag               Pas de recherche dans les documents`,
  proxy: `mar proxy [options]
  --port <n>             Défaut : 8080          --host <adresse>  Défaut : 127.0.0.1
  --window-size <n>      Fenêtre envoyée à l'API (défaut 4000)
  --upstream <url>       API cible (défaut : https://api.openai.com/v1 ; --ollama : http://localhost:11434/v1)
  --ollama               Cible Ollama en local (aucune clé nécessaire)
  --library <nom>        Bibliothèque consultable (répétable ; défaut : ${MAR_DEFAULT_LIBRARY})
  --no-rag               Pas de recherche dans les documents
  --no-prompt-cache      Fenêtre glissante simple (désactive le préfixe stable)
  --cache-control        Ajoute cache_control sur le préfixe stable (amonts de type Anthropic)
  --allow-origin <url>   Autorise une page web (CORS), répétable
  --anthropic            Sert aussi l'API Anthropic native (POST /v1/messages), vers https://api.anthropic.com
  --anthropic-upstream <url>   Autre amont Anthropic (implique --anthropic)
  --gemini               Sert aussi l'API Gemini native (POST /v1beta/models/<m>:generateContent), vers https://generativelanguage.googleapis.com
  --gemini-upstream <url>      Autre amont Gemini (implique --gemini)
  --no-openai            Ne pas servir la route OpenAI (utile avec --anthropic ou --gemini seuls)
  --no-audit-log         Ne pas tenir le journal des tours (entrée et sortie de chaque tour, pour \`mar audit\`)
  Clés des amonts : MAR_ANTHROPIC_API_KEY ou ANTHROPIC_API_KEY ; MAR_GEMINI_API_KEY, GEMINI_API_KEY ou GOOGLE_API_KEY.
  Clé de l'API : variable MAR_UPSTREAM_API_KEY ou OPENAI_API_KEY (jamais en argument : elle apparaîtrait dans la liste des processus).
  Jeton d'accès local (recommandé avec une clé) : variable MAR_ACCESS_TOKEN (16 caractères minimum).
  Sessions : http://localhost:8080/s/<nom>/v1 donne une mémoire séparée par nom, ou en-tête x-mar-session.`,
  ingest: `mar ingest <fichier...> [options]
  --library <nom>        Bibliothèque de destination (défaut : ${MAR_DEFAULT_LIBRARY})
  --chunk-tokens <n>     Taille d'un passage (défaut 300)
  --force                Ré-ingérer un fichier déjà scellé`,
  export: `mar export [options]
  -o, --output <fichier> Fichier .mar à écrire (défaut : <agent>-<date>.mar dans le dossier courant)
  --all                  Toutes les sessions du store (sinon : seulement --session)
  --session <nom>        Session à exporter (défaut : default)
  --agent <nom>          Nom utilisé dans le nom de fichier proposé (défaut : assistant)
  --media | --no-media   Inclure les fichiers médias, ou seulement leurs empreintes (sans l'une ni l'autre : question)
  -y, --yes              Ne pas demander de confirmation
  --sign-key <fichier>   Signer le fichier avec cette clé privée Ed25519 (ou variable MAR_SIGNING_KEY, en hexadécimal). Voir mar keygen.
  --hmac                 Ajouter un HMAC avec la clé secrète de la variable MAR_HMAC_KEY (32 octets minimum)
  --anchor               Écrire aussi le fichier .anchor à côté du .mar
  --with-audit           Écrire aussi le dossier d'audit <nom>.audit/ (journal des tours : --turns, défaut <dir>/turns)`,
  import: `mar import <fichier.mar> [options]
  --on-conflict <choix>  keep (garder ma version locale), abort (tout annuler) ou ask (demander ; défaut en interactif)
  --media-dir <dossier>  Où chercher, par empreinte, des médias déjà sur l'appareil (répétable)
  --dry-run              Montrer ce qui serait importé sans rien écrire
  --trusted-key <clé|fichier>  Clé publique de confiance : un fichier non signé ou signé par une autre clé est refusé
  --require-signature    Exiger une signature (de n'importe quelle clé)
  --hmac                 Exiger un HMAC correct avec la clé de MAR_HMAC_KEY
  --anchor <fichier>     Refuser un fichier qui n'atteint pas les têtes ancrées (retour en arrière, troncature)
  --strict-anchor        Avec --anchor : exiger exactement le fichier ancré`,
  verify: `mar verify <fichier.mar> [options]
  --head <session>=<hash>  Exiger cette tête pour une session (répétable)
  --trusted-key <clé|fichier>  Clé publique de confiance (hexadécimal, ou fichier .pub) : exige la signature de cette clé
  --require-signature      Exiger une signature valide (de n'importe quelle clé)
  --hmac                   Exiger un HMAC correct (clé : variable MAR_HMAC_KEY)
  --anchor <fichier>       Comparer aux têtes ancrées : détecte retour en arrière, troncature, historique refabriqué
  --strict-anchor          Avec --anchor : exiger exactement le fichier ancré (octets identiques)
  --dir <dossier>          Sans fichier : vérifier à fond le store local
  Code de sortie : 0 = intact, 1 = altéré ou invalide, 2 = mauvaise utilisation.`,
  keygen: `mar keygen [--out <préfixe>]
  Écrit <préfixe>.key (clé PRIVÉE, lecture seule pour vous, à ne jamais partager) et <préfixe>.pub (clé publique, à distribuer).
  Défaut : mar-signing. Refuse d'écraser un fichier existant.`,
  anchor: `mar anchor <fichier.mar> [options]
  -o, --output <fichier>  Défaut : <fichier>.anchor (même nom, extension .anchor)
  --sign-key <fichier>    Signer l'ancre (ou variable MAR_SIGNING_KEY)
  Confiez le .anchor à un tiers (e-mail, dépôt, horodatage RFC 3161) : voir le README, « Ancrage externe ».`,
  audit: `mar audit <fichier.mar> [options]
  --out <dossier>         Défaut : <fichier>.audit à côté du .mar
  --turns <dossier>       Journal des tours (défaut : <dir>/turns)
  --sign-key <fichier>    Signer le manifeste d'audit (ou variable MAR_SIGNING_KEY)
  --verify <dossier>      Vérifier un dossier d'audit existant contre ce .mar (régénération complète), au lieu d'en écrire un
  --trusted-key, --require-signature : comme pour verify`
};

class UsageError extends Error {}

const plural = (n: number, one: string, many = one + 's'): string => `${n} ${n > 1 ? many : one}`;
const mb = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} Mo` : `${Math.max(1, Math.round(n / 1e3))} Ko`);

export async function main(argv: string[], io: MARCliIO): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === undefined || cmd === '-h' || cmd === '--help' || cmd === 'help') { io.out(HELP); return cmd === undefined ? 2 : 0; }
    if (cmd === '-v' || cmd === '--version' || cmd === 'version') { io.out(VERSION + '\n'); return 0; }
    if (!(cmd in HELPS)) throw new UsageError(`commande inconnue : ${cmd}`);
    if (rest.includes('-h') || rest.includes('--help')) { io.out(HELPS[cmd] + '\n'); return 0; }
    const run = { chat, proxy, ingest, export: exportCmd, import: importCmd, verify, keygen, anchor: anchorCmd, audit: auditCmd }[cmd as 'chat'];
    return await run(rest, io);
  } catch (err) {
    if (err instanceof UsageError) { io.err(`mar : ${err.message}\nAide : mar ${cmd && cmd in HELPS ? cmd + ' ' : ''}--help\n`); return 2; }
    if (err instanceof MARFileError) { io.err(`✗ ${err.message}\n`); return 1; }
    io.err(`✗ ${(err as Error).message}\n`);
    return 1;
  }
}

function parse<T extends Record<string, { type: 'string' | 'boolean'; short?: string; multiple?: boolean }>>(args: string[], options: T, positionals = false) {
  try { return parseArgs({ args, options, allowPositionals: positionals, strict: true }); } catch (err) { throw new UsageError((err as Error).message); }
}
const openStore = (dir: string | undefined, io: MARCliIO): MARDiskStore => new MARDiskStore({ dir: path.resolve(io.cwd, dir ?? '.mar') });
const mediaOf = (dir: string | undefined, io: MARCliIO): MARMediaStore => new MARMediaStore(path.join(path.resolve(io.cwd, dir ?? '.mar'), 'media'));

function defaultRag(io: MARCliIO, disabled: boolean | undefined): MAR_RAG_Interface | undefined {
  if (disabled) return undefined;
  try { return new MARLocalRag(); } catch (err) { io.err(`(recherche dans les documents désactivée : ${(err as Error).message})\n`); return undefined; }
}
const intOpt = (v: string | undefined, name: string, dflt: number): number => {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new UsageError(`${name} doit être un entier`);
  return n;
};

// --- clés, confiance --------------------------------------------------------------------------------------------------
function readSecretFile(file: string, io: MARCliIO): string {
  const full = path.resolve(io.cwd, file);
  if (process.platform !== 'win32') { const mode = fs.statSync(full).mode & 0o077; if (mode !== 0) throw new UsageError(`${file} est lisible par d'autres utilisateurs : chmod 600 ${file}`); }
  return fs.readFileSync(full, 'utf8').trim();
}
const HEXKEY = /^[0-9a-f]{40,}$/;
function signingKeyOf(file: string | undefined, io: MARCliIO): string | undefined {
  const k = file !== undefined ? readSecretFile(file, io) : io.env.MAR_SIGNING_KEY?.trim();
  if (k === undefined || k === '') return undefined;
  if (!HEXKEY.test(k)) throw new UsageError('clé de signature invalide (DER PKCS#8 en hexadécimal attendu : mar keygen)');
  return k;
}
function publicKeyOf(v: string | undefined, io: MARCliIO): string | undefined {
  if (v === undefined) return undefined;
  const direct = v.trim();
  const k = HEXKEY.test(direct) ? direct : (() => { try { return fs.readFileSync(path.resolve(io.cwd, v), 'utf8').trim(); } catch { throw new UsageError('--trusted-key : ni une clé hexadécimale ni un fichier lisible'); } })();
  if (!HEXKEY.test(k)) throw new UsageError('--trusted-key : clé publique invalide (hexadécimal attendu)');
  return k;
}
function hmacKeyOf(flag: boolean | undefined, io: MARCliIO): string | undefined {
  if (!flag) return undefined;
  const k = io.env.MAR_HMAC_KEY;
  if (!k) throw new UsageError('--hmac demande la clé secrète dans la variable MAR_HMAC_KEY (32 octets minimum)');
  return k;
}
function trustOf(values: { 'trusted-key'?: string; 'require-signature'?: boolean; hmac?: boolean; anchor?: string; 'strict-anchor'?: boolean }, io: MARCliIO): MARTrustOptions {
  const t: MARTrustOptions = {};
  const pk = publicKeyOf(values['trusted-key'], io);
  if (pk) t.trustedPublicKey = pk;
  if (values['require-signature']) t.requireSignature = true;
  const h = hmacKeyOf(values.hmac, io);
  if (h) t.hmacKey = h;
  if (values.anchor) t.anchor = loadAnchor(values.anchor, pk, io);
  if (values['strict-anchor']) { if (!t.anchor) throw new UsageError('--strict-anchor demande --anchor'); t.strictAnchor = true; }
  return t;
}
function loadAnchor(file: string, trustedKey: string | undefined, io: MARCliIO): MARAnchorFile {
  try { return marParseAnchor(fs.readFileSync(path.resolve(io.cwd, file)), trustedKey); } catch (e) { throw new MARFileError(`Ancre refusée : ${(e as Error).message}`); }
}
const sidecar = (marFile: string, ext: string): string => marFile.replace(/\.mar$/i, '') + ext;

// --- chat ------------------------------------------------------------------------------------------------------------
async function chat(args: string[], io: MARCliIO): Promise<number> {
  const { values, positionals } = parse(args, {
    model: { type: 'string' }, 'ollama-url': { type: 'string' }, session: { type: 'string' }, 'window-size': { type: 'string' },
    library: { type: 'string', multiple: true }, 'no-rag': { type: 'boolean' }, dir: { type: 'string' }
  }, true);
  const model = values.model ?? io.env.MAR_MODEL ?? io.env.OLLAMA_MODEL;
  if (!model) throw new UsageError('indiquez le modèle : --model <nom> (par exemple llama3.2) ou la variable MAR_MODEL');
  const store = openStore(values.dir, io);
  const rag = defaultRag(io, values['no-rag']);
  const mar = new MAROllama({
    model, store, rag, baseUrl: values['ollama-url'] ?? io.env.OLLAMA_URL, fetch: io.fetch, onWarning: (m) => io.err(`⚠ ${m}\n`),
    windowSize: values['window-size'] === undefined ? undefined : intOpt(values['window-size'], '--window-size', 4000),
    libraries: values.library ?? [MAR_DEFAULT_LIBRARY]
  });
  const session = values.session ?? 'default';
  const turn = async (text: string): Promise<void> => { const t = await mar.chat(session, text); io.out(t.text + '\n'); };
  if (positionals.length > 0) { for (const p of positionals) await turn(p); return 0; }
  if (!io.lines) throw new UsageError('conversation interactive impossible ici : passez les messages en arguments');
  io.out(`Session « ${session} » (ligne vide pour quitter)\n`);
  for await (const line of io.lines()) { if (line.trim() === '') break; await turn(line); }
  return 0;
}

// --- proxy -----------------------------------------------------------------------------------------------------------
async function proxy(args: string[], io: MARCliIO): Promise<number> {
  const { values } = parse(args, {
    port: { type: 'string' }, host: { type: 'string' }, 'window-size': { type: 'string' }, upstream: { type: 'string' }, ollama: { type: 'boolean' },
    library: { type: 'string', multiple: true }, 'no-rag': { type: 'boolean' }, 'no-prompt-cache': { type: 'boolean' }, 'cache-control': { type: 'boolean' },
    'allow-origin': { type: 'string', multiple: true }, dir: { type: 'string' },
    anthropic: { type: 'boolean' }, 'anthropic-upstream': { type: 'string' }, gemini: { type: 'boolean' }, 'gemini-upstream': { type: 'string' },
    'no-openai': { type: 'boolean' }, 'no-audit-log': { type: 'boolean' }
  });
  const upstream = values.upstream ?? (values.ollama ? 'http://localhost:11434/v1' : io.env.MAR_UPSTREAM ?? 'https://api.openai.com/v1');
  const anthropicOn = values.anthropic === true || values['anthropic-upstream'] !== undefined;
  const geminiOn = values.gemini === true || values['gemini-upstream'] !== undefined;
  if (values['no-openai'] && !anthropicOn && !geminiOn) throw new UsageError('--no-openai demande --anthropic ou --gemini');
  const anthropicKey = io.env.MAR_ANTHROPIC_API_KEY ?? io.env.ANTHROPIC_API_KEY;
  const geminiKey = io.env.MAR_GEMINI_API_KEY ?? io.env.GEMINI_API_KEY ?? io.env.GOOGLE_API_KEY;
  const apiKey = io.env.MAR_UPSTREAM_API_KEY ?? io.env.OPENAI_API_KEY;
  const accessToken = io.env.MAR_ACCESS_TOKEN;
  const store = openStore(values.dir, io);
  const p = new MAROpenAIProxy({
    store, upstreamUrl: values['no-openai'] ? undefined : upstream.replace(/\/+$/, ''),
    upstreams: {
      ...(anthropicOn ? { anthropic: { url: values['anthropic-upstream']?.replace(/\/+$/, ''), apiKey: anthropicKey } } : {}),
      ...(geminiOn ? { gemini: { url: values['gemini-upstream']?.replace(/\/+$/, ''), apiKey: geminiKey } } : {})
    },
    turnLog: values['no-audit-log'] ? undefined : new MARTurnLog(path.join(path.resolve(io.cwd, values.dir ?? '.mar'), 'turns')),
    apiKey: values.ollama ? undefined : apiKey, accessToken: values.ollama ? undefined : accessToken,
    windowSize: intOpt(values['window-size'], '--window-size', 4000), rag: defaultRag(io, values['no-rag']), libraries: values.library ?? [MAR_DEFAULT_LIBRARY],
    promptCache: values['no-prompt-cache'] ? false : true, cacheControl: values['cache-control'], allowedOrigins: values['allow-origin'],
    fetch: io.fetch, onWarning: (m) => io.err(`⚠ ${m}\n`)
  });
  const { url } = await p.listen(intOpt(values.port, '--port', 8080), values.host ?? '127.0.0.1');
  io.out(`MAR proxy actif : ${url}\n${values['no-openai'] ? '' : `  API cible (OpenAI) : ${upstream}\n`}${anthropicOn ? `  Anthropic natif : ${url.replace(/\/v1$/, '')}/v1/messages -> ${values['anthropic-upstream'] ?? 'https://api.anthropic.com'}\n` : ''}${geminiOn ? `  Gemini natif : ${url.replace(/\/v1$/, '')}/v1beta/models/<modèle>:generateContent -> ${values['gemini-upstream'] ?? 'https://generativelanguage.googleapis.com'}\n` : ''}  Clé de l'API : ${values.ollama ? 'inutile (Ollama)' : apiKey ? 'lue dans l\'environnement' : 'absente (la clé envoyée par le client sera transmise)'}\n`);
  if (apiKey && !accessToken && !values.ollama) io.err('⚠ Une clé est configurée sans MAR_ACCESS_TOKEN : tout programme de cet ordinateur peut l\'utiliser via le proxy.\n');
  await new Promise<void>((resolve) => { if (io.signal?.aborted) return resolve(); io.signal?.addEventListener('abort', () => resolve(), { once: true }); });
  await p.close();
  io.out('Proxy arrêté.\n');
  return 0;
}

// --- ingest ----------------------------------------------------------------------------------------------------------
async function ingest(args: string[], io: MARCliIO): Promise<number> {
  const { values, positionals } = parse(args, { library: { type: 'string' }, 'chunk-tokens': { type: 'string' }, force: { type: 'boolean' }, dir: { type: 'string' } }, true);
  if (positionals.length === 0) throw new UsageError('indiquez au moins un fichier à sceller');
  const store = openStore(values.dir, io);
  const ing = new MARDocumentIngester({ store, library: values.library, chunkTokens: values['chunk-tokens'] === undefined ? undefined : intOpt(values['chunk-tokens'], '--chunk-tokens', 300) });
  let failed = 0;
  for (const f of positionals) {
    try {
      const r = await ing.ingestFile(path.resolve(io.cwd, f), { force: values.force });
      io.out(r.skipped ? `= ${r.name} : déjà scellé, rien à faire\n` : `✓ ${r.name} : ${plural(r.chunks, 'passage')} dans ${plural(r.checkpoints, 'checkpoint')} (bibliothèque ${r.library}, tête ${r.headHash?.slice(0, 12)}…)\n`);
    } catch (err) { failed++; io.err(`✗ ${f} : ${(err as Error).message}\n`); }
  }
  return failed === 0 ? 0 : 1;
}

// --- export ----------------------------------------------------------------------------------------------------------
async function exportCmd(args: string[], io: MARCliIO): Promise<number> {
  const { values } = parse(args, {
    output: { type: 'string', short: 'o' }, all: { type: 'boolean' }, session: { type: 'string' }, agent: { type: 'string' },
    media: { type: 'boolean' }, 'no-media': { type: 'boolean' }, yes: { type: 'boolean', short: 'y' }, dir: { type: 'string' },
    'sign-key': { type: 'string' }, hmac: { type: 'boolean' }, anchor: { type: 'boolean' }, 'with-audit': { type: 'boolean' }, turns: { type: 'string' }
  });
  if (values.media && values['no-media']) throw new UsageError('--media et --no-media s\'excluent');
  const store = openStore(values.dir, io);
  const sessions = values.all ? 'all' as const : [values.session ?? 'default'];
  const scan = marScanStore(store, sessions);
  if (values.all && io.ask && !values.yes) {
    const a = (await io.ask(`J'ai trouvé ${plural(scan.sessions.length, 'session')} (${plural(scan.messages, 'message')} au total). Veux-tu tout inclure dans le fichier .mar ? [O/n] `))?.trim().toLowerCase();
    if (a === 'n' || a === 'non') { io.err('Export annulé.\n'); return 1; }
  }
  let includeMedia = values.media === true;
  if (scan.media.length > 0 && values.media === undefined && values['no-media'] === undefined) {
    const what = scan.images === scan.media.length ? plural(scan.media.length, 'image') : plural(scan.media.length, 'média');
    if (io.ask && !values.yes) {
      const a = (await io.ask(`J'ai trouvé ${what}. Les inclure dans le fichier (plus lourd) ou ne garder que leurs empreintes (plus léger) ? [i]nclure / [e]mpreintes (défaut) `))?.trim().toLowerCase();
      includeMedia = a === 'i' || a === 'inclure' || a === 'o' || a === 'oui';
    } else io.err(`J'ai trouvé ${what} : seules leurs empreintes sont gardées (utilisez --media pour les inclure).\n`);
  }
  const signingKey = signingKeyOf(values['sign-key'], io);
  const res = await marExportFile(store, { sessions, agent: values.agent, media: mediaOf(values.dir, io), includeMedia, signingKey, hmacKey: hmacKeyOf(values.hmac, io) });
  const out = path.resolve(io.cwd, values.output ?? res.defaultName);
  marWriteFile(out, res.bytes);
  io.out(`✓ ${out}\n  ${plural(res.manifest.sessions.length, 'session')}, ${plural(res.manifest.sessions.reduce((n, s) => n + s.messages, 0), 'message')}, ${mb(res.bytes.length)}\n`);
  if (res.manifest.media.length > 0) io.out(`  médias : ${res.mediaIncluded} inclus, ${res.manifest.media.length - res.mediaIncluded} en empreinte seulement\n`);
  for (const m of res.mediaUnavailable) io.err(`⚠ média absent de cet appareil, seule son empreinte est écrite : ${m.name ?? m.sha256}\n`);
  if (signingKey) io.out(`  signé (clé ${res.manifest.seal!.keyId.slice(0, 16)}…)\n`);
  if (res.manifest.hmac) io.out('  HMAC ajouté\n');
  let auditManifestSha: string | undefined;
  if (values['with-audit']) {
    const content = marReadFile(res.bytes);
    const turnsDir = path.resolve(io.cwd, values.turns ?? path.join(values.dir ?? '.mar', 'turns'));
    const audit = marBuildAudit(content, res.bytes, marReadTurnDir(turnsDir), { signingKey, fileName: path.basename(out) });
    const dir = sidecar(out, '.audit');
    marWriteAudit(dir, audit);
    auditManifestSha = crypto.createHash('sha256').update(audit.manifestText).digest('hex');
    io.out(`  audit : ${dir} (${plural(audit.summary.turns, 'tour')}, dont ${audit.summary.journaled} avec entrée journalisée)\n`);
  }
  if (values.anchor) {
    const { text } = marCreateAnchor(res.bytes, marReadFile(res.bytes), { signingKey, auditManifestSha256: auditManifestSha });
    fs.writeFileSync(sidecar(out, '.anchor'), text, 'utf8');
    io.out(`  ancre : ${sidecar(out, '.anchor')} — confiez-la à un tiers (e-mail, horodatage) : elle permet de détecter un retour en arrière\n`);
  }
  return 0;
}

// --- import ----------------------------------------------------------------------------------------------------------
async function importCmd(args: string[], io: MARCliIO): Promise<number> {
  const { values, positionals } = parse(args, { 'on-conflict': { type: 'string' }, 'media-dir': { type: 'string', multiple: true }, 'dry-run': { type: 'boolean' }, dir: { type: 'string' }, 'trusted-key': { type: 'string' }, 'require-signature': { type: 'boolean' }, hmac: { type: 'boolean' }, anchor: { type: 'string' }, 'strict-anchor': { type: 'boolean' } }, true);
  if (positionals.length !== 1) throw new UsageError('indiquez le fichier .mar à importer');
  const choice = values['on-conflict'] ?? (io.ask ? 'ask' : 'abort');
  if (!['keep', 'abort', 'ask'].includes(choice)) throw new UsageError('--on-conflict : keep, abort ou ask');
  const store = openStore(values.dir, io);
  const bytes = fs.readFileSync(path.resolve(io.cwd, positionals[0]));
  const r = await marImportFile(bytes, {
    store, trust: trustOf(values, io), media: mediaOf(values.dir, io), mediaSearchDirs: (values['media-dir'] ?? []).map((d) => path.resolve(io.cwd, d)), dryRun: values['dry-run'],
    onConflict: async (c): Promise<MARConflictChoice> => {
      if (choice !== 'ask') return choice as MARConflictChoice;
      const a = (await io.ask!(`La session « ${c.session} » existe déjà ici avec un historique différent. Garder ma version locale et ignorer celle du fichier ? [o/N] `))?.trim().toLowerCase();
      return a === 'o' || a === 'oui' ? 'keep' : 'abort';
    }
  });
  io.out(`${r.dryRun ? '(simulation) ' : ''}✓ ${plural(r.imported, 'session importée', 'sessions importées')} (${plural(r.messagesAdded, 'message')} ajouté${r.messagesAdded > 1 ? 's' : ''})\n`);
  for (const s of r.sessions) io.out(`  ${s.id} : ${({ added: 'ajoutée', extended: 'prolongée', unchanged: 'déjà à jour', 'local-ahead': 'votre version est plus récente, conservée', 'conflict-kept': 'conflit : votre version locale conservée', 'linked-added': 'ajoutée (session parente)' })[s.status]}\n`);
  if (r.media.missing.length > 0) io.out(`  ${plural(r.media.missing.length, 'média manquant', 'médias manquants')} (l'IA sait qu'ils existaient, mais ils ne peuvent pas être affichés)\n`);
  return 0;
}

// --- verify ----------------------------------------------------------------------------------------------------------
async function verify(args: string[], io: MARCliIO): Promise<number> {
  const { values, positionals } = parse(args, { head: { type: 'string', multiple: true }, dir: { type: 'string' }, 'trusted-key': { type: 'string' }, 'require-signature': { type: 'boolean' }, hmac: { type: 'boolean' }, anchor: { type: 'string' }, 'strict-anchor': { type: 'boolean' } }, true);
  if (positionals.length === 0) { // pas de fichier : le store local
    const store = openStore(values.dir, io) as MARStore;
    const reports = marVerifyAll(store, { deep: true });
    for (const r of reports) io.out(`${r.ok ? '✓' : '✗'} ${r.tab}${r.ok ? ` (${r.messages} messages)` : ` : ${r.error}`}\n`);
    if (reports.length === 0) io.out('Le store est vide.\n');
    return reports.every((r) => r.ok) ? 0 : 1;
  }
  const expected: Record<string, string> = {};
  for (const h of values.head ?? []) { const [s, hash] = h.split('='); if (!s || !/^[0-9a-f]{64}$/.test(hash ?? '')) throw new UsageError('--head attend session=<hash sur 64 hexadécimaux>'); expected[s] = hash; }
  const bytes = fs.readFileSync(path.resolve(io.cwd, positionals[0]));
  if (bytes.subarray(0, 1).toString() === '{') { // ancien format JSON (MAR-EXPORT/1)
    const v = marVerifyArchive(bytes);
    io.out(v.ok ? `✓ intact (ancien format) : session ${v.session}, ${plural(v.messages, 'message')}\n` : `✗ ${v.error}\n`);
    return v.ok ? 0 : 1;
  }
  const v = marVerifyFile(bytes, expected, trustOf(values, io));
  if (!v.ok) { io.err(`✗ ${v.error}\n`); return 1; }
  io.out(`✓ Fichier intact : ${plural(v.sessions.length, 'session')}, ${plural(v.messages, 'message')}${v.media.total ? `, ${v.media.included}/${v.media.total} médias inclus` : ''}\n`);
  for (const s of v.sessions) io.out(`  ${s.id} : ${plural(s.messages, 'message')}, tête ${s.head.slice(0, 16)}…${s.linked ? ' (session parente)' : ''}\n`);
  if (v.trust.signature === 'trusted') io.out(`  ✓ signature valide, clé de confiance (${v.trust.keyId!.slice(0, 16)}…)\n`);
  else if (v.trust.signature === 'valid-untrusted') io.out(`  ✓ signature valide de la clé ${v.trust.keyId!.slice(0, 16)}… — mais cette clé n'est pas confrontée à une clé de confiance (--trusted-key) : elle prouve la cohérence, pas l'auteur\n`);
  else io.out('  (fichier non signé)\n');
  if (v.trust.hmac === 'valid') io.out('  ✓ HMAC valide\n'); else if (v.trust.hmac === 'unchecked') io.out('  (HMAC présent, non vérifié : utilisez --hmac avec MAR_HMAC_KEY)\n');
  for (const a of v.trust.anchor ?? []) io.out(`  ✓ ancre : ${a.session} ${a.status}\n`);
  if (!v.trust.anchor && v.trust.signature !== 'trusted') io.out(`  Cohérence interne vérifiée. Comparez la tête avec celle que vous avez notée (--head session=hash), ou utilisez --trusted-key et --anchor, pour être sûr que c'est bien VOTRE historique.\n`);
  return 0;
}

// --- keygen, anchor, audit ---------------------------------------------------------------------------------------------
async function keygen(args: string[], io: MARCliIO): Promise<number> {
  const { values } = parse(args, { out: { type: 'string' } });
  const base = path.resolve(io.cwd, values.out ?? 'mar-signing');
  for (const f of [base + '.key', base + '.pub']) if (fs.existsSync(f)) throw new UsageError(`${f} existe déjà : je n'écrase jamais une clé`);
  const k = marGenerateSigningKeys();
  fs.writeFileSync(base + '.key', k.privateKey + '\n', { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(base + '.pub', k.publicKey + '\n', { flag: 'wx' });
  io.out(`✓ ${base}.key  (clé PRIVÉE : ne la partagez pas, sauvegardez-la ; perdue, elle ne se récupère pas)\n✓ ${base}.pub  (clé publique : à donner à ceux qui doivent vérifier vos fichiers)\n  empreinte : ${marKeyFingerprint(k.publicKey)}\n`);
  return 0;
}

async function anchorCmd(args: string[], io: MARCliIO): Promise<number> {
  const { values, positionals } = parse(args, { output: { type: 'string', short: 'o' }, 'sign-key': { type: 'string' } }, true);
  if (positionals.length !== 1) throw new UsageError('indiquez le fichier .mar à ancrer');
  const file = path.resolve(io.cwd, positionals[0]);
  const bytes = fs.readFileSync(file);
  const { text, anchor } = marCreateAnchor(bytes, marReadFile(bytes), { signingKey: signingKeyOf(values['sign-key'], io) });
  const out = path.resolve(io.cwd, values.output ?? sidecar(file, '.anchor'));
  fs.writeFileSync(out, text, 'utf8');
  io.out(`✓ ${out}\n  ${plural(anchor.sessions.length, 'session')} ancrée(s)${anchor.signature ? ', signée' : ', non signée'}\n  Étape suivante : confiez ce fichier à un tiers (voir le README : horodatage RFC 3161 avec openssl ts, e-mail, dépôt).\n`);
  return 0;
}

async function auditCmd(args: string[], io: MARCliIO): Promise<number> {
  const { values, positionals } = parse(args, { out: { type: 'string' }, turns: { type: 'string' }, 'sign-key': { type: 'string' }, verify: { type: 'string' }, dir: { type: 'string' }, 'trusted-key': { type: 'string' }, 'require-signature': { type: 'boolean' } }, true);
  if (positionals.length !== 1) throw new UsageError('indiquez le fichier .mar');
  const file = path.resolve(io.cwd, positionals[0]);
  const bytes = fs.readFileSync(file);
  const trust = trustOf({ 'trusted-key': values['trusted-key'], 'require-signature': values['require-signature'] }, io);
  if (values.verify) { // la clé de confiance porte ici sur la signature de l'audit ; pour le .mar : mar verify --trusted-key
    const v = marVerifyAudit(path.resolve(io.cwd, values.verify), bytes, trust);
    if (!v.ok) { io.err(`✗ ${v.error}\n`); return 1; }
    io.out(`✓ Audit conforme : ${plural(v.summary.turns, 'tour')}, dont ${v.summary.journaled} journalisé(s), ${v.summary.rejected} rejeté(s). Signature : ${v.signature === 'none' ? 'aucune' : v.signature === 'trusted' ? 'clé de confiance' : 'valide (clé non confrontée)'}\n`);
    return v.summary.rejected === 0 ? 0 : 1;
  }
  const content = marReadFile(bytes, {}, trust);
  const turnsDir = path.resolve(io.cwd, values.turns ?? path.join(values.dir ?? '.mar', 'turns'));
  const audit = marBuildAudit(content, bytes, marReadTurnDir(turnsDir), { signingKey: signingKeyOf(values['sign-key'], io), fileName: path.basename(file) });
  const dir = path.resolve(io.cwd, values.out ?? sidecar(file, '.audit'));
  marWriteAudit(dir, audit);
  io.out(`✓ ${dir}\n  ${plural(audit.summary.sessions, 'session')}, ${plural(audit.summary.turns, 'tour')} (${audit.summary.journaled} avec entrée journalisée), ${audit.summary.rejected} rejeté(s)\n  Ouvrez index.md.\n`);
  return audit.summary.rejected === 0 ? 0 : 1;
}

/** Entrée réelle (utilisée par `bin.ts`). */
export async function runCli(argv: string[]): Promise<number> {
  const ac = new AbortController();
  process.once('SIGINT', () => ac.abort());
  process.once('SIGTERM', () => ac.abort());
  const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
  const rl = tty ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const io: MARCliIO = {
    out: (t) => void process.stdout.write(t), err: (t) => void process.stderr.write(t), env: process.env, cwd: process.cwd(), signal: ac.signal,
    ask: rl ? (q) => rl.question(q).catch(() => undefined) : undefined,
    lines: tty ? async function* () { for await (const l of rl!) yield l; } : async function* () { const r = readline.createInterface({ input: process.stdin }); for await (const l of r) yield l; }
  };
  try { return await main(argv, io); } finally { rl?.close(); }
}
