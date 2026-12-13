import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import path from 'path'
import dnsPromises from 'node:dns/promises'
import { spawn } from 'child_process'
import { pathToFileURL } from 'url'
import { ALGO_OUTPUTS_ROOTS, DATA_DIRS, DATA_FILES, DEFAULT_DATA_DIRS, REPO_ROOT } from './dataPaths'
import {
  annotatorIdFromReq, initAuth, isLocalRequest, makeSession, sessionFromReq, setSessionCookie,
  verifyGoogleIdToken,
} from './server/auth.mjs'
import {
  HEARTBEAT_MS, STALE_AFTER_MS, IDLE_AFTER_MS,
  sharedDocPath, isSharedSong, listSharedSlugs,
  initSharedRepo, commitSharedDoc, historyFor, readVersion, hasGit,
  readLock, writeLock, removeLock, listLocks, newLock, canAcquire, isStale,
  viewLock, touchLockEdit, removeSharedSong, writeJsonAtomic,
  archiveSharedSong, clearUnshareRecord, readUnshareRecord, listUnsharedSlugs,
  applyUnshareDefault, switchUnshareChoice, dismissUnshareNotice,
  listSongArchives, restoreSongArchive,
  type LockRecord, type CommitMeta,
} from './server/sharedAnnotations'

// Resolve the deployed commit SHA for the landing-page footer. In a deployed
// build the container's env already carries VITE_COMMIT_SHA. For local dev —
// both bare `npm run dev` and `docker compose up` — fall back to reading the
// .git tree directly so the footer shows the working tree's commit. The
// docker-compose dev web service bind-mounts the repo's .git into /app/.git so
// this lookup works there too.
// We parse .git/HEAD manually rather than shell out. The web image does now
// install git (for shared-song annotation history), but this lookup predates
// it and must keep working on any install where the binary is absent.
// Deploy / build timestamp shown alongside the commit SHA in the landing
// footer. Set once at vite startup → in production this matches container
// start (≈ deploy time); in local dev it refreshes on each `npm run dev`.
if (!process.env.VITE_BUILD_TIME) {
  process.env.VITE_BUILD_TIME = new Date().toISOString()
}

if (!process.env.VITE_COMMIT_SHA) {
  try {
    const gitDir = path.join(REPO_ROOT, '.git')
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    let sha = ''
    if (head.startsWith('ref: ')) {
      const ref = head.slice(5).trim()
      const refPath = path.join(gitDir, ref)
      if (fs.existsSync(refPath)) {
        sha = fs.readFileSync(refPath, 'utf8').trim()
      } else {
        // Packed ref: scan .git/packed-refs for "<sha> <ref>".
        const packed = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8')
        for (const line of packed.split('\n')) {
          if (line.startsWith('#') || line.startsWith('^')) continue
          const [s, r] = line.split(' ')
          if (r === ref) { sha = s; break }
        }
      }
    } else if (/^[0-9a-f]{40}$/.test(head)) {
      sha = head  // detached HEAD
    }
    if (sha) process.env.VITE_COMMIT_SHA = sha
  } catch {
    // Not a git checkout (e.g. tarball install) — landing page hides the footer.
  }
}

// Hosts for the Python sidecar services. Default to localhost for plain
// `npm run dev` setups; in docker-compose these are set to service names
// (`bpm`, `mir`, `mir-eval`, `ruptures`, `custom`, `stems`) so the web
// container reaches them via the internal compose network.
const BPM_HOST = process.env.BPM_HOST ?? '127.0.0.1'
const MIR_EVAL_HOST = process.env.MIR_EVAL_HOST ?? 'localhost'
// The consolidated DSP server (dsp_server.py, :8003) hosts ruptures and mir
// behind one port. msaf stays its own sidecar — incompatible numpy/librosa pins.
const DSP_HOST = process.env.DSP_HOST ?? '127.0.0.1'
const MSAF_HOST = process.env.MSAF_HOST ?? '127.0.0.1'
const CUSTOM_HOST = process.env.CUSTOM_HOST ?? '127.0.0.1'
const STEMS_HOST = process.env.STEMS_HOST ?? '127.0.0.1'
const STEMS_PORT = 8006
// Experimental-models sidecars (SPAN family / BeatNet). Default to localhost
// so `npm run dev` can talk to a manually-launched python server; in
// docker-compose these get set to the service names by the `experimental-models`
// profile. When the profile isn't running, the proxy returns 503.
const SPAN_HOST = process.env.SPAN_HOST ?? '127.0.0.1'
const BEATNET_HOST = process.env.BEATNET_HOST ?? '127.0.0.1'
const BEAT_THIS_HOST = process.env.BEAT_THIS_HOST ?? '127.0.0.1'
const BEAT_TRANSFORMER_HOST = process.env.BEAT_TRANSFORMER_HOST ?? '127.0.0.1'
const PANNS_HOST = process.env.PANNS_HOST ?? '127.0.0.1'
const PITCH_HOST = process.env.PITCH_HOST ?? '127.0.0.1'
const CUE_EXTRAS_HOST = process.env.CUE_EXTRAS_HOST ?? '127.0.0.1'
const PERCUSSIVE_HOST = process.env.PERCUSSIVE_HOST ?? '127.0.0.1'
const LYRICS_HOST     = process.env.LYRICS_HOST     ?? '127.0.0.1'
const PATTERN_HOST    = process.env.PATTERN_HOST    ?? '127.0.0.1'

// ─── URL-derived path-segment validators ─────────────────────────────────────
// Every handler that takes a slug / filename from the URL and joins it into
// a filesystem path must run the decoded value through one of these. The
// regex on the *route* (`[^/]+`) blocks literal `/`, but the request URL can
// carry `%2F` which decodes to `/` and escapes the target directory; the
// validators below catch that, plus `..`, NUL, and oversized inputs.

const SLUG_RE = /^[a-z0-9._\-]+$/

/** Strict slug: lowercase alphanumerics, dot, underscore, hyphen. Matches the
 *  slug generator that uploadSong() uses, plus every existing on-disk slug
 *  audited in data/songs/ and data-default/songs/. Use everywhere the slug
 *  identifies a song (annotations, song-info, algo-clusters, run-* jobs). */
function safeSlug(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const v = String(raw)
  if (v.length === 0 || v.length > 128) return null
  if (v === '.' || v === '..') return null
  if (v.includes('/') || v.includes('\\') || v.includes('\0')) return null
  if (!SLUG_RE.test(v)) return null
  return v
}

/** Looser: the audio handler accepts human-friendly filenames with spaces,
 *  parens, accents (e.g. "Tahüm - Broken Whole (Einki Remix).mp3"). No
 *  character whitelist — relies on the traversal-token block plus the
 *  realpath containment check in findInDir(). */
function safeFilename(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const v = String(raw)
  if (v.length === 0 || v.length > 256) return null
  if (v === '.' || v === '..') return null
  if (v.includes('/') || v.includes('\\') || v.includes('\0')) return null
  // Block `..` anywhere — even inside a longer token. Existing real
  // filenames don't contain `..`; rejecting it kills the traversal vector
  // without affecting legitimate names.
  if (v.includes('..')) return null
  return v
}

/** Internally-generated job ids. Two producers flow through here:
 *   • /api/run-algorithms uses "<counter>-<timestamp>" (digits + dash)
 *   • /api/run-demucs (stems_server.py) uses uuid.uuid4().hex[:12] (hex)
 *  Accept either shape. Strict allowlist still blocks `/`, `\`, `..`, `\0`. */
function safeJobId(raw: string | null | undefined): string | null {
  if (raw == null) return null
  const v = String(raw)
  if (v.length === 0 || v.length > 64) return null
  if (!/^[A-Za-z0-9_-]+$/.test(v)) return null
  return v
}

/** Decode + validate in one step. Returns null on URIError (malformed `%`)
 *  or on validation failure. Replaces the bare `decodeURIComponent(...)`
 *  pattern that historically 500-ed on a stray `%` and traversed on `%2F`. */
function decodeSegment(raw: string, kind: 'slug' | 'filename' | 'jobId' = 'slug'): string | null {
  let decoded: string
  try { decoded = decodeURIComponent(raw) } catch { return null }
  if (kind === 'filename') return safeFilename(decoded)
  if (kind === 'jobId') return safeJobId(decoded)
  return safeSlug(decoded)
}

function send400BadSegment(res: http.ServerResponse, what: string): void {
  res.statusCode = 400
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.end(JSON.stringify({ error: `invalid ${what}` }))
}

/** Upfront Content-Length cap. Use at the entry of POST handlers that
 *  buffer the whole body into memory. Trusts the client-declared header,
 *  which is fine for the "stop accidental / malicious huge JSON" use case
 *  — a deliberate attacker can lie, but they still pay the bandwidth cost
 *  and the route's downstream parsers will reject malformed bodies. For
 *  routes that stream to disk (audio upload), do their own per-chunk
 *  accounting instead.
 *
 *  Returns true if the response has been sent (caller should return). */
function rejectIfBodyTooLarge(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  maxBytes: number,
): boolean {
  const declared = parseInt(req.headers['content-length'] ?? '', 10)
  if (Number.isFinite(declared) && declared > maxBytes) {
    res.statusCode = 413
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.end(JSON.stringify({ error: 'request body too large', maxBytes }))
    return true
  }
  return false
}

// Default body caps. Annotations / song-info / layers / algo-clusters are
// small JSON docs — 4 MB is generous (the Python side caps at the same).
// Algorithm-run option bodies are tiny (a list of algorithm ids) — 64 KB
// is plenty.
const MAX_JSON_BODY = 4 * 1024 * 1024
const MAX_OPTIONS_BODY = 64 * 1024

// ─── Multi-annotator storage helpers ────────────────────────────────────────
// Annotations are scoped per annotator: `<baseDir>/<annotator_id>/<slug>.json`.

const ANNOTATOR_ID_RE = /^[a-z0-9._@+\-]+$/

function sanitizeAnnotatorId(raw: string | string[] | undefined | null): string | null {
  if (raw == null) return null
  const v = (Array.isArray(raw) ? raw[0] : raw).trim().toLowerCase()
  if (!v || v === '.' || v === '..') return null
  if (v.includes('/') || v.includes('\\') || v.includes('..')) return null
  if (!ANNOTATOR_ID_RE.test(v)) return null
  return v
}

// Who a request is from: its signed session (server/auth.mjs), or the demo id
// when the page says it is in the demo. The X-Annotator-Id header and the
// annotator_id cookie no longer name anybody else — see auth.mjs for why.
function readAnnotatorIdFromReq(req: http.IncomingMessage): string | null {
  return annotatorIdFromReq(req)
}

// Resolve an annotation file within a single corpus base dir. The caller picks
// the base dir based on whether the request is team-corpus (data/) or
// demo-corpus (data-default/) — there is no cross-corpus fallback. See
// corpusBaseFor() / the team-vs-demo split in this file.
function resolveAnnotationFile(baseDir: string, annotatorId: string, slug: string): {
  filePath: string;
  exists: boolean;
} {
  // Support shared-corpus mode: annotations live at <baseDir>/<slug>.json
  const cfg = readDatasetConfigSafe()
  const shared = !!cfg?.sharedCorpus
  if (shared) {
    const sharedPath = path.join(baseDir, `${slug}.json`)
    return { filePath: sharedPath, exists: fs.existsSync(sharedPath) }
  }

  const own = path.join(baseDir, annotatorId, `${slug}.json`)
  return { filePath: own, exists: fs.existsSync(own) }
}

function ownAnnotationPath(baseDir: string, annotatorId: string, slug: string): string {
  const cfg = readDatasetConfigSafe()
  if (cfg?.sharedCorpus) return path.join(baseDir, `${slug}.json`)
  return path.join(baseDir, annotatorId, `${slug}.json`)
}

/** List subdirectories under baseDir that look like annotator buckets. */
function listAnnotatorDirs(baseDir: string): string[] {
  if (!fs.existsSync(baseDir)) return []
  return fs.readdirSync(baseDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .filter((n) => ANNOTATOR_ID_RE.test(n))
}

/** Read every annotation file owned by `annotatorId` within a single corpus
 * base dir. Returns slug → file path. Caller picks the base dir based on
 * team/demo corpus selection — there is no cross-corpus merge.
 */
function listOwnAnnotationFiles(baseDir: string, annotatorId: string): Record<string, string> {
  const out: Record<string, string> = {}
  const cfg = readDatasetConfigSafe()
  const shared = !!cfg?.sharedCorpus
  const ownDir = shared ? baseDir : path.join(baseDir, annotatorId)
  if (fs.existsSync(ownDir)) {
    for (const f of fs.readdirSync(ownDir)) {
      if (!f.endsWith('.json')) continue
      out[f.slice(0, -5)] = path.join(ownDir, f)
    }
  }
  return out
}

function send401MissingAnnotator(res: http.ServerResponse): void {
  res.statusCode = 401
  res.setHeader('Content-Type', 'application/json')
  res.end('{"error":"missing or invalid X-Annotator-Id header"}')
}

function send403NotAdmin(res: http.ServerResponse): void {
  res.statusCode = 403
  res.setHeader('Content-Type', 'application/json')
  res.end('{"error":"admin required"}')
}

function send403NotOnTeam(res: http.ServerResponse): void {
  res.statusCode = 403
  res.setHeader('Content-Type', 'application/json')
  res.end('{"error":"team membership required for this song"}')
}

// Read dataset-config.json on every check. The file is tiny and edits are
// rare, so re-reading avoids a stale-cache class of bugs when an admin
// promotes/demotes someone mid-session.
type AccessTier = 'admin' | 'researcher' | 'team'
interface PersonEntry { tier: AccessTier; invitedAt?: string; invitedBy?: string }
interface DatasetCfg {
  adminEmails?: string[];
  teamEmails?: string[];
  peopleByEmail?: Record<string, PersonEntry>;
  [k: string]: unknown;
}
function readDatasetConfigSafe(): DatasetCfg | null {
  try {
    if (!fs.existsSync(DATA_FILES.datasetConfig)) return null
    return JSON.parse(fs.readFileSync(DATA_FILES.datasetConfig, 'utf-8')) as DatasetCfg
  } catch { return null }
}

/** Resolve the effective tier for an annotator id. Mirrors
 *  tierForAnnotator() in types/datasetConfig.ts — see there for the full
 *  resolution order. Returns null for public users. */
function tierForId(annotatorId: string | null, cfg: DatasetCfg | null): AccessTier | null {
  if (!annotatorId) return null
  // The synthetic demo id is always public, regardless of bootstrap state —
  // otherwise on a fresh clone (no dataset-config.json) the bootstrap branch
  // below would promote demo-anonymous to admin and route demo visitors at
  // data/ instead of data-default/, hiding the shipped CC0 seed songs.
  // Mirrors DEMO_ANNOTATOR_ID in web-app/src/state/demoFlag.ts.
  if (annotatorId === 'demo-anonymous') return null
  if (cfg?.peopleByEmail) {
    const entry = cfg.peopleByEmail[annotatorId]
    if (entry) return entry.tier
    if (Object.keys(cfg.peopleByEmail).length > 0) return null
  }
  if (cfg?.adminEmails && cfg.adminEmails.length > 0) {
    if (cfg.adminEmails.includes(annotatorId)) return 'admin'
  }
  if (cfg?.teamEmails && cfg.teamEmails.includes(annotatorId)) return 'team'
  const hasAdmin = !!cfg?.adminEmails && cfg.adminEmails.length > 0
  const hasTeam = !!cfg?.teamEmails && cfg.teamEmails.length > 0
  const hasPeople = !!cfg?.peopleByEmail && Object.keys(cfg.peopleByEmail).length > 0
  if (!hasAdmin && !hasTeam && !hasPeople) return 'admin' // bootstrap
  return null
}

/** Does this annotator have *member-management* privileges? Admin only. */
function isAdminForReq(req: http.IncomingMessage): { isAdmin: boolean; annotatorId: string | null } {
  const annotatorId = readAnnotatorIdFromReq(req)
  if (!annotatorId) return { isAdmin: false, annotatorId: null }
  return { isAdmin: tierForId(annotatorId, readDatasetConfigSafe()) === 'admin', annotatorId }
}

/** Does this annotator have researcher-or-higher privileges? Used by gates
 *  that grant cross-annotator read access, full-corpus export, and song
 *  upload/delete — i.e. everything that's *not* member management. */
function isResearcherOrAdminForReq(req: http.IncomingMessage): { ok: boolean; tier: AccessTier | null; annotatorId: string | null } {
  const annotatorId = readAnnotatorIdFromReq(req)
  if (!annotatorId) return { ok: false, tier: null, annotatorId: null }
  const tier = tierForId(annotatorId, readDatasetConfigSafe())
  return { ok: tier === 'admin' || tier === 'researcher', tier, annotatorId }
}

/** Mirror of isAnnotatorOnTeam. Admins / researchers / team members are all
 *  on-team. Only public users are limited to the data-default/ corpus. */
function isOnTeamForReq(req: http.IncomingMessage): {
  isOnTeam: boolean; isAdmin: boolean; annotatorId: string | null
} {
  const annotatorId = readAnnotatorIdFromReq(req)
  if (!annotatorId) return { isOnTeam: false, isAdmin: false, annotatorId: null }
  const tier = tierForId(annotatorId, readDatasetConfigSafe())
  return { isOnTeam: tier !== null, isAdmin: tier === 'admin', annotatorId }
}

/** Pulls legacy adminEmails/teamEmails into a fresh peopleByEmail map.
 *  Idempotent — entries already in peopleByEmail win. Used the first time
 *  an admin mutates the people list so we don't silently demote anyone who
 *  was on the legacy lists. */
function seedPeopleByEmail(cfg: DatasetCfg): Record<string, PersonEntry> {
  const out: Record<string, PersonEntry> = { ...(cfg.peopleByEmail ?? {}) }
  for (const email of cfg.adminEmails ?? []) {
    if (!out[email]) out[email] = { tier: 'admin' }
  }
  for (const email of cfg.teamEmails ?? []) {
    if (!out[email]) out[email] = { tier: 'team' }
  }
  return out
}

/** Write `peopleByEmail` and the derived legacy `adminEmails`/`teamEmails`
 *  arrays in one shot. Researchers are intentionally NOT folded into
 *  adminEmails — any code path still gating on the legacy array should
 *  reject them (member-management surfaces). */
function writePeopleByEmail(cfg: DatasetCfg, people: Record<string, PersonEntry>): DatasetCfg {
  const next: DatasetCfg = { ...cfg, peopleByEmail: people }
  const adminEmails: string[] = []
  const teamEmails: string[] = []
  for (const [email, entry] of Object.entries(people)) {
    if (entry.tier === 'admin') adminEmails.push(email)
    else if (entry.tier === 'team') teamEmails.push(email)
  }
  next.adminEmails = adminEmails.length > 0 ? adminEmails : undefined
  next.teamEmails  = teamEmails.length  > 0 ? teamEmails  : undefined
  return next
}

// ─── Shared on-disk helpers ───────────────────────────────────────────────────
// Used by both the storage-stats plugin (for scoped /api/storage DELETE) and the
// songs-admin plugin (for the EVERYTHING scope of /api/songs DELETE).

const STEMS_DIR    = path.resolve(__dirname, 'public/stems')
const ANALYSIS_DIR = DATA_DIRS.analysis

/** Which corpus (team's real data/ tree or the shipped demo data-default/
 *  tree) does this request belong to? Returns the set of base dirs that any
 *  read should be limited to — there is no cross-corpus fallback. Team /
 *  researcher / admin tiers see the real corpus; everyone else (public,
 *  unauthenticated, and the in-browser demo identity) sees data-default/. */
type CorpusBase = {
  songs: string;
  songInfo: string;
  autoGuessAnnotations: string;
  stems: string;
}
const TEAM_CORPUS: CorpusBase = {
  songs: DATA_DIRS.songs,
  songInfo: DATA_DIRS.songInfo,
  autoGuessAnnotations: DATA_DIRS.autoGuessAnnotations,
  stems: STEMS_DIR,
}
const DEMO_CORPUS: CorpusBase = {
  songs: DEFAULT_DATA_DIRS.songs,
  songInfo: DEFAULT_DATA_DIRS.songInfo,
  autoGuessAnnotations: DEFAULT_DATA_DIRS.autoGuessAnnotations,
  stems: DEFAULT_DATA_DIRS.stems,
}
function corpusForReq(req: http.IncomingMessage): CorpusBase {
  return isOnTeamForReq(req).isOnTeam ? TEAM_CORPUS : DEMO_CORPUS
}

function rmIfExists(p: string) {
  try {
    if (!fs.existsSync(p)) return
    if (fs.statSync(p).isDirectory()) fs.rmSync(p, { recursive: true, force: true })
    else fs.rmSync(p, { force: true })
  } catch { /* swallow — best-effort */ }
}

// Demucs stems live under public/stems/<fileStem>/ — outside the algo-output tree.
function clearStemsForSong(file: string) {
  const fileStem = file.replace(/\.[^.]+$/, '')
  rmIfExists(path.join(STEMS_DIR, fileStem))
}

// Wipe regenerable caches for one song. Includes stems. Annotations + audio
// are untouched. Used by the ALGOS scope (and the EVERYTHING scope, which
// additionally clears audio + annotations).
/** Remove one song from a tree by walking it, not by naming its families.
 *  Every output family stores a song as `<slug>.json`, `<slug>.txt` or a
 *  `<slug>/` folder, either directly in the family or `depth` levels below it
 *  (`custom/<script>/<slug>.json`, `annotations/<kind>/<annotator>/<slug>.json`).
 *  The hand-kept list this replaces knew 6 of 18 detector families and 2 of
 *  the annotation kinds, so deleting a song left the rest on disk — every
 *  family added after the list was written, which is how it always goes. */
function removeSongEverywhere(dir: string, slug: string, depth: number) {
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return }
  for (const name of names) {
    const p = path.join(dir, name)
    if (name === slug || name === `${slug}.json` || name === `${slug}.txt`) { rmIfExists(p); continue }
    if (depth <= 0) continue
    try { if (fs.statSync(p).isDirectory()) removeSongEverywhere(p, slug, depth - 1) } catch { /* gone */ }
  }
}

/** Empty a folder but keep it: on the VM and in Docker these are bind mounts
 *  (data/stems is), and removing a mounted folder strands the container on a
 *  deleted directory where the next mkdir hangs. */
function emptyDir(dir: string) {
  let names: string[]
  try { names = fs.readdirSync(dir) } catch { return }
  for (const name of names) rmIfExists(path.join(dir, name))
}

const ANNOTATIONS_ROOT_DIR = path.dirname(DATA_DIRS.annotationLayers)

function clearCacheForSong(slug: string, file: string) {
  clearStemsForSong(file)
  // <family>/<slug>[.json] and <family>/<group>/<slug>.json, every family.
  removeSongEverywhere(ALGO_OUTPUTS_ROOTS.data, slug, 2)
}

// Remove every annotator's annotation files for a slug across layers/auto-guess
// and per-script custom annotations, plus the shared song-info file. Only the
// user-writable tree under data/ is touched — data-default/ seeds stay intact.
function clearAnnotationsForSong(slug: string) {
  // Every annotation kind — layers, auto-guess, eye, gold, custom scripts,
  // locks — down to annotations/custom/<script>/<annotator>/<slug>.json.
  removeSongEverywhere(ANNOTATIONS_ROOT_DIR, slug, 3)
  rmIfExists(path.join(DATA_DIRS.lyricsText, `${slug}.txt`))
  // A shared song keeps its document, its whole version history and its edit
  // lease in one folder of its own. "Delete everything" has to mean that too —
  // leaving the team's annotations behind after the dialog promised they were
  // gone is worse than the disk it saves.
  removeSharedSong(slug)
  // song-info is a single shared file per slug, no annotator subdir.
  rmIfExists(path.join(DATA_DIRS.songInfo, `${slug}.json`))
}

// Serve audio files at /audio/<filename>. Team requests resolve under
// data/songs/*/; demo / public requests resolve under data-default/songs/*/.
// Strict separation — no cross-corpus fallback in either direction.
function serveSongAudio(): Plugin {
  const mimeMap: Record<string, string> = {
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.flac': 'audio/flac',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
  }

  // Containment check: the resolved candidate must live under baseDir even
  // after path.resolve normalises any `..` tokens the filename might have
  // smuggled in. Belt-and-braces — safeFilename() already rejects `..` and
  // separators, but realpath-based confinement is the standard defense for
  // static file servers.
  function findInDir(baseDir: string, filename: string): string | null {
    if (!fs.existsSync(baseDir)) return null
    let baseReal: string
    try { baseReal = fs.realpathSync(baseDir) } catch { return null }
    for (const slug of fs.readdirSync(baseDir)) {
      const candidate = path.resolve(baseDir, slug, filename)
      if (!candidate.startsWith(baseReal + path.sep)) continue
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    }
    return null
  }

  return {
    name: 'serve-song-audio',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/audio/')) return next()
        // Strip any query string ("/audio/foo.mp3?t=123" → "foo.mp3").
        const rawPath = req.url.slice('/audio/'.length).split('?')[0]
        const filename = decodeSegment(rawPath, 'filename')
        if (!filename) return send400BadSegment(res, 'filename')

        // Strict per-request corpus: team identities resolve under data/songs/,
        // demo / public identities resolve under data-default/songs/. No
        // cross-corpus fallback — hand-crafted /audio/<file> URLs for the
        // other corpus return 404 rather than leaking bytes.
        const corpus = corpusForReq(req)
        const resolvedFile = findInDir(corpus.songs, filename)
        if (!resolvedFile) return next()

        const ext  = path.extname(resolvedFile).toLowerCase()
        const mime = mimeMap[ext] ?? 'application/octet-stream'
        const stat = fs.statSync(resolvedFile)
        const total = stat.size
        const range = req.headers.range

        res.setHeader('Content-Type', mime)
        res.setHeader('Accept-Ranges', 'bytes')

        // Range requests: WaveSurfer / browser audio elements often issue
        // these for seek-without-redownload. Honour them so playback works
        // for users with strict media-session policies.
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range)
          if (match) {
            const start = match[1] ? parseInt(match[1], 10) : 0
            const end   = match[2] ? parseInt(match[2], 10) : total - 1
            if (start <= end && end < total) {
              res.statusCode = 206
              res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
              res.setHeader('Content-Length', String(end - start + 1))
              fs.createReadStream(resolvedFile, { start, end }).pipe(res)
              return
            }
          }
          // Malformed / unsatisfiable range → 416.
          res.statusCode = 416
          res.setHeader('Content-Range', `bytes */${total}`)
          res.end()
          return
        }

        // Plain GET: declare full size so progressive decoders know when the
        // download is complete (avoids chunked-without-length ambiguity).
        res.setHeader('Content-Length', String(total))
        fs.createReadStream(resolvedFile).pipe(res)
      })
    },
  }
}

// Serve Demucs stems at /stems/<slug>/<file>. Strict per-request corpus:
//   - team identities: web-app/public/stems/<slug>/<file>  — locally-generated
//                                                            stems (full-res
//                                                            WAVs written by
//                                                            the Demucs
//                                                            separator).
//   - demo / public:   data-default/stems/<slug>/<file>    — shipped seed
//                                                            stems for the CC0
//                                                            demo tracks
//                                                            (192 kbps MP3,
//                                                            baked into the
//                                                            docker image).
// No cross-corpus fallback — the URL prefix is taken over from Vite's default
// public/ serving so even hand-crafted /stems/ URLs for the other corpus
// return 404.
function serveStems(): Plugin {
  const mimeMap: Record<string, string> = {
    '.mp3':  'audio/mpeg',
    '.wav':  'audio/wav',
    '.flac': 'audio/flac',
    '.ogg':  'audio/ogg',
    '.m4a':  'audio/mp4',
    '.json': 'application/json',
  }

  // Multi-segment paths can't use safeFilename directly (the second
  // segment is the stem file, the first is the song folder). Defense is
  // realpath containment: resolve the requested path and only accept it if
  // it still lives under baseDir after `..` normalisation and symlink
  // following.
  function resolveStem(baseDir: string, subPath: string): string | null {
    let baseReal: string
    try { baseReal = fs.realpathSync(baseDir) } catch { return null }
    const candidate = path.resolve(baseDir, subPath)
    if (!candidate.startsWith(baseReal + path.sep)) return null
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    return null
  }

  return {
    name: 'serve-stems',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/stems/')) return next()
        const rawPath = req.url.slice('/stems/'.length).split('?')[0]
        let subPath: string
        try { subPath = decodeURIComponent(rawPath) } catch { res.statusCode = 400; res.end(); return }
        if (subPath.includes('\0')) { res.statusCode = 400; res.end(); return }
        const corpus = corpusForReq(req)
        const resolved = resolveStem(corpus.stems, subPath)
        if (!resolved) return next()

        const ext  = path.extname(resolved).toLowerCase()
        const mime = mimeMap[ext] ?? 'application/octet-stream'
        const stat = fs.statSync(resolved)
        const total = stat.size

        res.setHeader('Content-Type', mime)
        res.setHeader('Accept-Ranges', 'bytes')

        // Honour range requests so WaveSurfer / browser audio elements can
        // seek without re-downloading the full stem.
        const range = req.headers.range
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range)
          if (match) {
            const start = match[1] ? parseInt(match[1], 10) : 0
            const end   = match[2] ? parseInt(match[2], 10) : total - 1
            if (start <= end && end < total) {
              res.statusCode = 206
              res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
              res.setHeader('Content-Length', String(end - start + 1))
              fs.createReadStream(resolved, { start, end }).pipe(res)
              return
            }
          }
          res.statusCode = 416
          res.setHeader('Content-Range', `bytes */${total}`)
          res.end()
          return
        }

        res.setHeader('Content-Length', String(total))
        fs.createReadStream(resolved).pipe(res)
      })
    },
  }
}

// Serve and persist auto-guess annotations at /api/auto-guess-annotations
// GET    /api/auto-guess-annotations           → [{ slug, auto_guess_status, points_count }]
// GET    /api/auto-guess-annotations/:slug     → read one (200 + null if absent)
// POST   /api/auto-guess-annotations/:slug     → write one
// DELETE /api/auto-guess-annotations/:slug     → delete
function serveAutoGuessAnnotations(): Plugin {
  if (!fs.existsSync(DATA_DIRS.autoGuessAnnotations)) fs.mkdirSync(DATA_DIRS.autoGuessAnnotations, { recursive: true })

  return {
    name: 'auto-guess-annotations',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/auto-guess-annotations')) return next()

        const suffix = req.url.slice('/api/auto-guess-annotations'.length)
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        const annotatorId = readAnnotatorIdFromReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)

        const dir = corpusForReq(req).autoGuessAnnotations

        // LIST  GET /api/auto-guess-annotations  or  /api/auto-guess-annotations/
        // Feeds the song-list status popover. Boundary / layer counts come from
        // /api/annotation-layers; this endpoint only knows about auto-guess.
        if (req.method === 'GET' && (suffix === '' || suffix === '/')) {
          const visible = listOwnAnnotationFiles(dir, annotatorId)
          const statuses = Object.entries(visible).map(([slug, filePath]) => {
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
              return {
                slug,
                auto_guess_status: data.auto_guess_status ?? null,
                points_count: Array.isArray(data.points) ? data.points.length : 0,
              }
            } catch {
              return { slug, auto_guess_status: null, points_count: 0 }
            }
          })
          res.end(JSON.stringify(statuses))
          return
        }

        const match = suffix.match(/^\/([^/]+)$/)
        if (!match) return next()
        const slug = decodeSegment(match[1])
        if (!slug) return send400BadSegment(res, 'slug')

        if (req.method === 'GET') {
          const resolved = resolveAnnotationFile(dir, annotatorId, slug)
          if (resolved.exists) {
            res.end(fs.readFileSync(resolved.filePath, 'utf-8'))
          } else {
            // 200 + null body, not 404: "no annotation yet for this song" is
            // a normal lookup result, not an error.
            res.end('null')
          }
          return
        }

        if (req.method === 'POST' || req.method === 'DELETE') {
          const { isOnTeam } = isOnTeamForReq(req)
          if (!isOnTeam) return send403NotOnTeam(res)
        }

        if (req.method === 'POST') {
          if (rejectIfBodyTooLarge(req, res, MAX_JSON_BODY)) return
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            try {
              const data = JSON.parse(body)
              const ownPath = ownAnnotationPath(dir, annotatorId, slug)
              const ownDir = path.dirname(ownPath)
              if (!fs.existsSync(ownDir)) fs.mkdirSync(ownDir, { recursive: true })
              if (data.time_spent_seconds === undefined && fs.existsSync(ownPath)) {
                try {
                  const prev = JSON.parse(fs.readFileSync(ownPath, 'utf-8'))
                  if (typeof prev?.time_spent_seconds === 'number') {
                    data.time_spent_seconds = prev.time_spent_seconds
                  }
                } catch { /* ignore */ }
              }
              fs.writeFileSync(ownPath, JSON.stringify(data, null, 2), 'utf-8')
              res.end('{"ok":true}')
            } catch {
              res.statusCode = 400
              res.end('{"error":"invalid json"}')
            }
          })
          return
        }

        if (req.method === 'DELETE') {
          const ownPath = ownAnnotationPath(dir, annotatorId, slug)
          if (fs.existsSync(ownPath)) fs.unlinkSync(ownPath)
          res.end('{"ok":true}')
          return
        }

        next()
      })
    },
  }
}

// ─── Manifest (dynamic) ──────────────────────────────────────────────────────
// /analysis/manifest.json is generated on demand by scanning exactly one of
// data/songs/ (team requests) or data-default/songs/ (demo / public requests).
// Strict per-corpus separation — the two trees are never merged.

type ManifestEntry = {
  id: string
  name: string
  /** Curated title / artist from <corpus>/song-info/<slug>.json, when set.
   *  Carried alongside `name` so clients can lay the two parts out themselves
   *  (the sidebar reads title-first) instead of re-splitting the joined
   *  "Artist — Title" string. Absent when the song has no curated metadata. */
  title?: string
  artist?: string
  file: string
  url: string
  hasAnalysis: boolean
  /** Demucs stems on disk for this song (public/stems/<file-stem>/), in
   *  canonical order — 4 for htdemucs, 6 for htdemucs_6s, empty when the song
   *  has not been stemmed yet. Lets the song list say so without a request
   *  per row. */
  stems: string[]
}

const STEM_ORDER = ['vocals', 'drums', 'bass', 'other', 'guitar', 'piano']

// Which stems a finished Demucs run left for this song. Reads the run's
// manifest.json (only written once every stem is on disk), so a half-written
// or cancelled run reads as not stemmed.
function readStemNames(fileStem: string): string[] {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(STEMS_DIR, fileStem, 'manifest.json'), 'utf-8')) as
      { stems?: Record<string, string> }
    return STEM_ORDER.filter((s) => !!m.stems?.[s])
  } catch {
    return []
  }
}

function readSongInfoName(
  songInfoDir: string,
  slug: string,
): { title?: string; artist?: string } {
  try {
    const sip = path.join(songInfoDir, `${slug}.json`)
    if (fs.existsSync(sip)) {
      const meta = JSON.parse(fs.readFileSync(sip, 'utf-8')) as { artist?: string; title?: string }
      const title = meta.title?.trim()
      if (title) return { title, artist: meta.artist?.trim() || undefined }
    }
  } catch { /* fall through to filename heuristic */ }
  return {}
}

function deriveDisplayName(
  meta: { title?: string; artist?: string },
  slug: string,
  filenameStem: string,
): string {
  // Prefer "Artist — Title" from <corpus>/song-info/<slug>.json when present
  // (so shipped tracks display human names instead of the dash-split filename).
  if (meta.title) return meta.artist ? `${meta.artist} — ${meta.title}` : meta.title
  if (filenameStem) return filenameStem.replace(/\s*-\s*/g, ' — ')
  return slug
}

function buildManifest(corpus: CorpusBase): ManifestEntry[] {
  const audioExt = /\.(mp3|wav|flac|ogg|m4a)$/i
  const bySlug: Record<string, ManifestEntry> = {}

  const base = corpus.songs
  if (fs.existsSync(base)) {
    for (const slug of fs.readdirSync(base)) {
      const slugDir = path.join(base, slug)
      try { if (!fs.statSync(slugDir).isDirectory()) continue } catch { continue }
      const audioFile = fs.readdirSync(slugDir).find((f) => audioExt.test(f))
      if (!audioFile) continue
      const stem = audioFile.slice(0, audioFile.length - path.extname(audioFile).length)
      const meta = readSongInfoName(corpus.songInfo, slug)
      bySlug[slug] = {
        id: slug,
        name: deriveDisplayName(meta, slug, stem),
        title: meta.title,
        artist: meta.artist,
        file: audioFile,
        url: `/audio/${audioFile}`,
        hasAnalysis: fs.existsSync(path.join(ANALYSIS_DIR, slug)),
        stems: readStemNames(stem),
      }
    }
  }
  // Sort by what the sidebar actually shows (title first, artist after) so the
  // list reads alphabetically instead of being ordered by a hidden key. Songs
  // with no curated title get the same treatment by splitting the
  // "Artist — Title" name the filename heuristic produced.
  const sortKey = (e: ManifestEntry) => {
    if (e.title) return `${e.title} ${e.artist ?? ''}`
    const i = e.name.indexOf(' — ')
    return i > 0 ? `${e.name.slice(i + 3)} ${e.name.slice(0, i)}` : e.name
  }
  return Object.values(bySlug).sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
}

function serveManifest(): Plugin {
  return {
    name: 'manifest',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/analysis/manifest.json')) return next()
        if (req.method !== 'GET') return next()
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        const entries = buildManifest(corpusForReq(req))
        res.end(JSON.stringify(entries))
      })
    },
  }
}

// Serve per-song analysis JSONs at /analysis/<slug>/<file>.json. The files are
// written by the algorithm runner into data/algorithm-outputs/analysis/<slug>/
// (= ANALYSIS_DIR), which sits outside web-app/public/ so Vite's default static
// serving can't reach them — without this middleware every cached MSAF / allin1
// / Ruptures JSON falls through to the SPA index.html and the inspector's
// algoOptions stays empty after a successful run.
function serveAnalysis(): Plugin {
  return {
    name: 'analysis-files',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/analysis/')) return next()
        if (req.method !== 'GET') return next()
        // /analysis/manifest.json has its own handler.
        if (req.url.startsWith('/analysis/manifest.json')) return next()
        const rawPath = req.url.slice('/analysis/'.length).split('?')[0]
        let subPath: string
        try { subPath = decodeURIComponent(rawPath) } catch { res.statusCode = 400; res.end(); return }
        if (subPath.includes('\0')) { res.statusCode = 400; res.end(); return }
        // Realpath containment — defends against `..`, weird encodings, and
        // symlinks pointing outside ANALYSIS_DIR.
        let baseReal: string
        try { baseReal = fs.realpathSync(ANALYSIS_DIR) } catch { return next() }
        const resolved = path.resolve(ANALYSIS_DIR, subPath)
        if (!resolved.startsWith(baseReal + path.sep)) { res.statusCode = 400; res.end(); return }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return next()
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        fs.createReadStream(resolved).pipe(res)
      })
    },
  }
}

// ─── Experimental detector cache — read path decoupled from the sidecars ──────
// The experimental MIR families (span, cue-extras, lyrics, …) each write their
// results to data/algorithm-outputs/<family>/<slug>/<algo>.json (or, for the
// flat-layout families like beatnet, <family>/<slug>.json). Normally a GET
// /api/<family>/detect/... is PROXIED to the sidecar container, so stopping the
// container to reclaim disk hides the already-computed results entirely.
//
// This middleware serves the READ path in-process (exactly like serveAnalysis),
// so cached results stay viewable even with every experimental container down.
// It is registered BEFORE the family proxies and only handles GET; POST (a
// re-run, the COMPUTE path) and a cache MISS fall through to the proxy, which
// answers from the live container or 503s when it's offline. Net effect: with
// the experimental stack down you can still view every cached result; only
// re-running needs the container back up.
// Composite detector id ↔ (algo, stem). The unit of work is the composite id:
// the bare algo for the full mix, "<algo>__<stem>" for a per-stem run (stem ∈
// vocals/drums/bass/other/guitar/piano). This mirrors cache_name() in tools/python/paths.py
// — the same string keys the on-disk JSON, the /api/<fam>/detect/<slug>/<id>
// URL, and the UI overlay set. Splitting on the FIRST "__" keeps algo ids that
// themselves contain a single underscore (none today) unambiguous.
function splitStemId(id: string): { algo: string; stem: string } {
  const i = id.indexOf('__')
  return i === -1 ? { algo: id, stem: 'mix' } : { algo: id.slice(0, i), stem: id.slice(i + 2) }
}

const EXPERIMENTAL_FAMILY_DIRS: Record<string, string> = {
  'span':       DATA_DIRS.span,
  'cue-extras': DATA_DIRS.cueExtras,
  'lyrics':     DATA_DIRS.lyrics,
  'panns':      DATA_DIRS.panns,
  'beatnet':    DATA_DIRS.beatnet,
  'beat-this':  DATA_DIRS.beatThis,
  'beat-transformer': DATA_DIRS.beatTransformer,
  'pitch':      DATA_DIRS.pitch,
  'percussive': DATA_DIRS.percussive,
  'pattern':    DATA_DIRS.pattern,
}

/** The data-default twin of an algorithm-output directory, or null when the
 *  directory isn't under the algorithm-outputs root at all. Derived by swapping
 *  the root, so a family's subdirectory name is never written down twice. */
function shippedTwin(dir: string): string | null {
  const rel = path.relative(ALGO_OUTPUTS_ROOTS.data, dir)
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  return path.join(ALGO_OUTPUTS_ROOTS.shipped, rel)
}

/** DELETE /api/algo-result/<family>/<slug>/<id> — delete one algorithm's
 *  result for one song: the file a GET of /analysis/<slug>/<id>.json (family
 *  "analysis") or /api/<family>/detect/<slug>/<id> reads. Team only. A result
 *  that also ships in data-default/ is refused, since the shipped copy would
 *  take its place on the next read and the lane would come straight back. */
function deleteAlgoResult(req: http.IncomingMessage, res: http.ServerResponse): void {
  const send = (status: number, body: object) => {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(body))
  }
  if (!isOnTeamForReq(req).isOnTeam) return send(403, { error: 'Only the team can delete algorithm results.' })
  const parts = (req.url ?? '').slice('/api/algo-result/'.length).split('?')[0].split('/')
  if (parts.length !== 3) return send(400, { error: 'expected /api/algo-result/<family>/<slug>/<id>' })
  let fam: string, slug: string, id: string
  try { [fam, slug, id] = parts.map(decodeURIComponent) } catch { return send(400, { error: 'bad encoding' }) }
  const dir = fam === 'analysis' ? ANALYSIS_DIR : EXPERIMENTAL_FAMILY_DIRS[fam]
  if (!dir) return send(400, { error: `unknown family: ${fam}` })
  if ([slug, id].some((s) => !s || s.includes('/') || s.includes('\\') || s.includes('\0') || s.startsWith('.'))) {
    return send(400, { error: 'invalid slug or id' })
  }
  const file = path.join(dir, slug, `${id}.json`)
  const twin = shippedTwin(dir)
  if (twin && fs.existsSync(path.join(twin, slug, `${id}.json`))) {
    return send(409, { error: 'This result ships with the demo corpus, so it cannot be deleted here.' })
  }
  if (!fs.existsSync(file)) return send(404, { error: 'No saved result to delete.' })
  fs.rmSync(file)
  send(200, { ok: true })
}

function serveExperimentalCache(): Plugin {
  return {
    name: 'experimental-detector-cache',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method === 'DELETE' && req.url?.startsWith('/api/algo-result/')) return deleteAlgoResult(req, res)
        if (req.method !== 'GET' || !req.url) return next()
        const m = req.url.match(/^\/api\/([a-z-]+)\/(detect|cached)\b/)
        if (!m) return next()
        const fam = m[1]
        const baseDir = EXPERIMENTAL_FAMILY_DIRS[fam]
        if (!baseDir) return next()   // not an experimental family → other handlers / proxy

        // GET /api/<fam>/cached → which slugs have cached results on disk. Powers
        // the UI's "show this family because data exists" gate without the server.
        if (m[2] === 'cached') {
          const set = new Set<string>()
          // Both trees: the deployment's own results, plus the shipped demo
          // results. A host that runs no sidecars has only the latter, and the
          // UI hides a family whose slug list comes back empty.
          for (const dir of [baseDir, shippedTwin(baseDir)]) {
            if (!dir) continue
            try {
              for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                if (e.isDirectory()) set.add(e.name)                                   // <fam>/<slug>/...
                else if (e.isFile() && e.name.endsWith('.json')) set.add(e.name.slice(0, -5)) // <fam>/<slug>.json
              }
            } catch { /* dir absent → contributes nothing */ }
          }
          const slugs = [...set].sort()
          res.setHeader('Content-Type', 'application/json')
          res.setHeader('Cache-Control', 'no-store')
          res.end(JSON.stringify({ family: fam, slugs, count: slugs.length }))
          return
        }

        // GET /api/<fam>/detect/<rest> → <baseDir>/<rest>.json. <rest> is
        // "<slug>/<algo>" (subdir families) or "<slug>" (flat, e.g. beatnet).
        const rest = req.url.slice(`/api/${fam}/detect/`.length).split('?')[0]
        if (!rest) return next()
        let subPath: string
        try { subPath = decodeURIComponent(rest) } catch { res.statusCode = 400; res.end(); return }
        if (subPath.includes('\0')) { res.statusCode = 400; res.end(); return }
        // The deployment's own results win; the shipped demo results are the
        // fallback, so a host running no sidecars still serves the lanes that
        // ship in the image instead of answering 503. A real result for the
        // same slug always shadows the shipped one, and a team song simply has
        // no shipped twin, so this cannot show demo data in place of real data.
        let hit: string | null = null
        for (const dir of [baseDir, shippedTwin(baseDir)]) {
          if (!dir) continue
          // Realpath containment — same defense as serveAnalysis. Done per
          // tree: a traversing subPath must escape neither of them.
          let dirReal: string
          try { dirReal = fs.realpathSync(dir) } catch { continue }  // dir absent → try the next
          const resolved = path.resolve(dir, subPath + '.json')
          if (!resolved.startsWith(dirReal + path.sep)) { res.statusCode = 400; res.end(); return }
          if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) { hit = resolved; break }
        }
        if (!hit) return next()  // miss in both → proxy (compute / 503)
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        fs.createReadStream(hit).pipe(res)
      })
    },
  }
}

// Upload a song to data/songs/<slug>/. Manifest is derived from disk so the
// next GET /analysis/manifest.json automatically reflects the new entry.
/** True when an mp3 carries a VBR header (Xing / VBRI).
 *
 *  VBR mp3s cannot be seeked accurately in a browser. There is no byte-to-time
 *  arithmetic to do, so the media element interpolates inside the Xing table of
 *  contents — 256 entries for the entire file, ~1.4 s per entry on a six-minute
 *  track. A seek lands somewhere inside the right entry rather than on the time
 *  that was asked for, and `currentTime` goes on reporting the requested value.
 *  The waveform is drawn from decodeAudioData (a whole-file decode, so exact),
 *  so the picture and the clock agree with each other while the audio plays
 *  from somewhere else — measured at up to ±1.8 s on a real corpus track, and
 *  a different amount on every seek. CBR files seek by arithmetic and land
 *  within a few ms, so the corpus stays CBR-only.
 *
 *  An mp3 carrying neither header passes: that is what several CBR encoders
 *  emit, and byte arithmetic seeks those correctly.
 */
function isVbrMp3(file: string): boolean {
  let fd: number | null = null
  try {
    fd = fs.openSync(file, 'r')
    // Skip an ID3v2 tag if present: 10-byte header, then a syncsafe size (7
    // significant bits per byte). Album art routinely makes this large, so seek
    // past it rather than scanning through it.
    const head = Buffer.alloc(10)
    if (fs.readSync(fd, head, 0, 10, 0) < 10) return false
    let pos = 0
    if (head.toString('latin1', 0, 3) === 'ID3') {
      pos = 10 + ((head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9])
    }
    // The VBR tag lives inside the first frame — one frame's worth is plenty.
    const frame = Buffer.alloc(2048)
    const got = fs.readSync(fd, frame, 0, 2048, pos)
    const win = frame.subarray(0, Math.max(0, got))
    return win.includes('Xing') || win.includes('VBRI')
  } catch {
    return false  // unreadable → let it through rather than block on a guess
  } finally {
    if (fd !== null) { try { fs.closeSync(fd) } catch { /* already closed */ } }
  }
}

/** What an upload's response says when its VBR mp3 was re-encoded on arrival. */
const VBR_CONVERTED_NOTE = 'Converted from variable bitrate (VBR) to constant-bitrate 256 kbps mp3, '
  + 'so playback lands where you click.'

/** The ffmpeg binary, or null when this machine has none. `FFMPEG_PATH` wins;
 *  then PATH; then ~/.local/bin, where the Mac's static build lives and which a
 *  GUI-launched dev server's PATH often leaves out. */
let ffmpegBinCache: string | null | undefined
function ffmpegBin(): string | null {
  if (ffmpegBinCache !== undefined) return ffmpegBinCache
  const candidates = [
    process.env.FFMPEG_PATH,
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'ffmpeg')),
    process.env.HOME ? path.join(process.env.HOME, '.local', 'bin', 'ffmpeg') : undefined,
  ]
  ffmpegBinCache = candidates.find((c): c is string => {
    if (!c) return false
    try { fs.accessSync(c, fs.constants.X_OK); return true } catch { return false }
  }) ?? null
  return ffmpegBinCache
}

/** Re-encode a VBR mp3 in place to CBR 256 kbps — see isVbrMp3() for why the
 *  corpus can hold nothing else. The new file is written beside the old one
 *  and renamed over it, so a failed encode leaves the upload as it arrived. */
function convertVbrToCbr(file: string): Promise<void> {
  const bin = ffmpegBin()
  if (!bin) return Promise.reject(new Error('ffmpeg is not installed on the server'))
  const tmp = `${file}.cbr-${process.pid}.mp3`
  return new Promise((resolve, reject) => {
    let stderr = ''
    const proc = spawn(bin, [
      '-v', 'error', '-y', '-i', file,
      '-map', '0:a:0', '-map_metadata', '0',
      '-c:a', 'libmp3lame', '-b:a', '256k',
      tmp,
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    proc.on('error', (err) => { try { fs.unlinkSync(tmp) } catch { /* never written */ } reject(err) })
    proc.on('close', (code) => {
      if (code !== 0) {
        try { fs.unlinkSync(tmp) } catch { /* never written */ }
        reject(new Error(stderr.trim().split('\n').pop() || `ffmpeg exited with ${code}`))
        return
      }
      try { fs.renameSync(tmp, file); resolve() } catch (err) { reject(err as Error) }
    })
  })
}

/** Body for an upload whose VBR mp3 could not be converted. */
function vbrFailureJson(filename: string, reason: string): string {
  return JSON.stringify({
    error: `"${filename}" is a variable-bitrate (VBR) mp3, which browsers cannot play in sync with `
         + `its waveform, and converting it to constant bitrate failed (${reason}). `
         + `Export it from your audio software as a constant-bitrate mp3 or a wav and upload that.`,
  })
}

// POST /api/upload-song?name=<filename>  body: raw audio bytes
function serveUploadSong(): Plugin {
  const songsDir = DATA_DIRS.songs

  // URL-safe slug: lowercase a-z0-9, underscore as the only separator.
  // Everything else (spaces, parens, ampersands, em-dashes, apostrophes,
  // accented chars) collapses to an underscore. Existing hyphen-slugged
  // songs on disk are unaffected — this only governs new uploads.
  function slugify(stem: string): string {
    return stem
      .toLowerCase()
      .replace(/'/g, '')
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
  }

  return {
    name: 'upload-song',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'POST' || !req.url?.startsWith('/api/upload-song')) return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        // Admins and researchers can grow the corpus. Team members get full
        // read access but uploading stays gated so the public-facing dataset
        // remains curated. (Researcher is the "trusted collaborator" tier.)
        const { ok, annotatorId } = isResearcherOrAdminForReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)
        if (!ok) return send403NotAdmin(res)

        const urlObj   = new URL(req.url!, `http://localhost`)
        const filename = decodeSegment(urlObj.searchParams.get('name') ?? '', 'filename')
        if (!filename) {
          res.statusCode = 400; res.end('{"error":"invalid or missing ?name= param"}'); return
        }

        const ext = path.extname(filename).toLowerCase()
        if (!['.mp3', '.wav', '.flac', '.ogg', '.m4a'].includes(ext)) {
          res.statusCode = 400; res.end('{"error":"unsupported audio format"}'); return
        }

        const stem = filename.slice(0, filename.length - ext.length)
        const slug = slugify(stem)
        const songDir = path.join(songsDir, slug)
        fs.mkdirSync(songDir, { recursive: true })

        // Store as <slug><ext> rather than the raw uploaded filename. Raw names
        // can contain spaces, parens, ampersands, and em-dashes (e.g. "Alex
        // Adair \u2014 Make Me Feel Better (Don Diablo & CID Radio Edit).mp3") which
        // turn into malformed /audio/<name> URLs and silently hang WaveSurfer.
        const safeFile = `${slug}${ext}`
        const destPath = path.join(songDir, safeFile)

        // Codespaces' public-port nginx proxy caps request bodies near 100 MB,
        // so larger files arrive as ?chunk=<i>&total=<n> and we append. Chunks
        // must be sent sequentially (the client awaits each response). Single-
        // shot callers (no chunk/total params) take the legacy path: one POST,
        // one write, behaves identically to before.
        const chunkStr = urlObj.searchParams.get('chunk')
        const totalStr = urlObj.searchParams.get('total')
        const chunked  = chunkStr !== null && totalStr !== null
        const chunkIdx = chunked ? parseInt(chunkStr!, 10) : 0
        const total    = chunked ? parseInt(totalStr!, 10) : 1
        if (chunked && (
          !Number.isFinite(chunkIdx) || !Number.isFinite(total) ||
          chunkIdx < 0 || total < 1 || chunkIdx >= total
        )) {
          res.statusCode = 400; res.end('{"error":"invalid chunk/total"}'); return
        }
        const isFirst = chunkIdx === 0
        const isLast  = chunkIdx === total - 1
        const writeStream = fs.createWriteStream(destPath, { flags: isFirst ? 'w' : 'a' })
        req.pipe(writeStream)

        const discard = () => {
          try { fs.unlinkSync(destPath) } catch { /* nothing landed on disk */ }
          try { fs.rmdirSync(songDir) } catch { /* dir holds other files — keep it */ }
        }
        writeStream.on('finish', () => {
          // A VBR mp3 can never play in sync with its own waveform (see
          // isVbrMp3), so it is re-encoded to CBR once the last chunk lands.
          // Without ffmpeg there is no way to do that, and the first chunk
          // already says so (the VBR tag lives in the first frame) — fail
          // then, in seconds, rather than after the whole transfer.
          if (isFirst && ext === '.mp3' && !ffmpegBin() && isVbrMp3(destPath)) {
            discard()
            res.statusCode = 400
            res.end(vbrFailureJson(filename, 'ffmpeg is not installed on the server'))
            return
          }
          if (!isLast) {
            res.end(JSON.stringify({ ok: true, received: chunkIdx + 1, total }))
            return
          }
          const displayName = stem.replace(/\s*-\s*/g, ' \u2014 ')
          const done = (converted?: string) => res.end(JSON.stringify({
            id: slug, name: displayName, url: `/audio/${safeFile}`, hasAnalysis: false,
            ...(converted ? { converted } : {}),
          }))
          if (ext !== '.mp3' || !isVbrMp3(destPath)) { done(); return }
          convertVbrToCbr(destPath).then(
            () => done(VBR_CONVERTED_NOTE),
            (err: Error) => {
              discard()
              res.statusCode = 500
              res.end(vbrFailureJson(filename, err.message))
            },
          )
        })

        writeStream.on('error', (err: Error) => {
          res.statusCode = 500
          res.end(JSON.stringify({ error: err.message }))
        })
      })
    },
  }
}

// Upload pre-computed stems for a slug. Mirrors the layout that
// /api/run-demucs/:slug writes — public/stems/<slug>/<stem>.<ext> — so an
// imported dataset's stems are picked up by the existing /stems/* server
// without re-running Demucs.
//
// POST /api/upload-stem/:slug?stem=<name>&ext=<ext>[&chunk=<i>&total=<n>]
//   body: raw audio bytes (chunked or single-shot, same wire shape as upload-song)
// POST /api/upload-stem-manifest/:slug   body: { stems: { name: filename } }
//   finalises the dir by writing manifest.json referencing the uploaded files
function serveUploadStems(): Plugin {
  // Known Demucs stem names. Sticking to this set keeps the manifest schema
  // identical to what the Demucs daemon writes (model: htdemucs).
  const STEM_NAMES = new Set(['drums', 'bass', 'other', 'vocals'])
  const STEM_EXTS = new Set(['.wav', '.mp3', '.flac', '.ogg', '.m4a'])

  return {
    name: 'upload-stems',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'POST') return next()
        const url = req.url ?? ''
        if (!url.startsWith('/api/upload-stem/') && !url.startsWith('/api/upload-stem-manifest/')) return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        // Same gate as upload-song — researcher or admin can grow the corpus.
        const { ok, annotatorId } = isResearcherOrAdminForReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)
        if (!ok) return send403NotAdmin(res)

        const urlObj = new URL(url, 'http://localhost')

        // Manifest finaliser branch
        if (url.startsWith('/api/upload-stem-manifest/')) {
          const slug = decodeSegment(url.slice('/api/upload-stem-manifest/'.length).split('?')[0])
          if (!slug) {
            res.statusCode = 400; res.end('{"error":"invalid slug"}'); return
          }
          const stemDir = path.join(STEMS_DIR, slug)
          if (!fs.existsSync(stemDir)) {
            res.statusCode = 400; res.end('{"error":"no stems uploaded for slug"}'); return
          }
          if (rejectIfBodyTooLarge(req, res, MAX_JSON_BODY)) return
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            let payload: { stems?: Record<string, string>, audioFile?: string } = {}
            try { payload = body ? JSON.parse(body) : {} } catch { /* tolerate empty/invalid */ }
            // Derive the audio filename — the import flow may not know it
            // because audio uploads happen in parallel; fall back to scanning
            // data/songs/<slug>/ for the canonical <slug>.<ext>.
            let audioFile = payload.audioFile
            if (!audioFile) {
              const songDir = path.join(DATA_DIRS.songs, slug)
              try {
                const found = fs.readdirSync(songDir).find((f) => /\.(mp3|wav|flac|ogg|m4a)$/i.test(f))
                if (found) audioFile = found
              } catch { /* leave undefined */ }
            }
            // If no explicit stem map was supplied, build one from what's on
            // disk now — the import flow can call this after the per-stem
            // uploads without re-listing.
            let stems = payload.stems
            if (!stems || typeof stems !== 'object') {
              stems = {}
              for (const f of fs.readdirSync(stemDir)) {
                const ext = path.extname(f).toLowerCase()
                const name = f.slice(0, f.length - ext.length)
                if (STEM_NAMES.has(name) && STEM_EXTS.has(ext)) {
                  stems[name] = `/stems/${encodeURIComponent(slug)}/${encodeURIComponent(f)}`
                }
              }
            }
            const manifest = {
              model: 'user-uploaded',
              audioFile: audioFile ?? '',
              slug,
              computedAt: Math.floor(Date.now() / 1000),
              elapsedSec: 0,
              stems,
            }
            fs.writeFileSync(path.join(stemDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8')
            res.end(JSON.stringify({ ok: true, stemCount: Object.keys(stems).length }))
          })
          return
        }

        // Per-stem upload branch
        const slug = decodeSegment(url.slice('/api/upload-stem/'.length).split('?')[0])
        if (!slug) {
          res.statusCode = 400; res.end('{"error":"invalid slug"}'); return
        }
        const stem = (urlObj.searchParams.get('stem') ?? '').toLowerCase()
        if (!STEM_NAMES.has(stem)) {
          res.statusCode = 400; res.end(`{"error":"unknown stem name (expected one of ${[...STEM_NAMES].join(', ')})"}`); return
        }
        const rawExt = (urlObj.searchParams.get('ext') ?? '.wav').toLowerCase()
        const ext = rawExt.startsWith('.') ? rawExt : `.${rawExt}`
        if (!STEM_EXTS.has(ext)) {
          res.statusCode = 400; res.end('{"error":"unsupported stem format"}'); return
        }

        const stemDir = path.join(STEMS_DIR, slug)
        fs.mkdirSync(stemDir, { recursive: true })
        const destPath = path.join(stemDir, `${stem}${ext}`)

        const chunkStr = urlObj.searchParams.get('chunk')
        const totalStr = urlObj.searchParams.get('total')
        const chunked  = chunkStr !== null && totalStr !== null
        const chunkIdx = chunked ? parseInt(chunkStr!, 10) : 0
        const total    = chunked ? parseInt(totalStr!, 10) : 1
        if (chunked && (
          !Number.isFinite(chunkIdx) || !Number.isFinite(total) ||
          chunkIdx < 0 || total < 1 || chunkIdx >= total
        )) {
          res.statusCode = 400; res.end('{"error":"invalid chunk/total"}'); return
        }
        const isFirst = chunkIdx === 0
        const isLast  = chunkIdx === total - 1
        const writeStream = fs.createWriteStream(destPath, { flags: isFirst ? 'w' : 'a' })
        req.pipe(writeStream)
        writeStream.on('finish', () => {
          // Stems play through the same transport as the mix, so a VBR stem
          // desyncs exactly like a VBR song would — same conversion, same
          // early failure when there is no ffmpeg to do it.
          if (isFirst && ext === '.mp3' && !ffmpegBin() && isVbrMp3(destPath)) {
            try { fs.unlinkSync(destPath) } catch { /* nothing landed on disk */ }
            res.statusCode = 400
            res.end(vbrFailureJson(`${stem}${ext}`, 'ffmpeg is not installed on the server'))
            return
          }
          if (!isLast) {
            res.end(JSON.stringify({ ok: true, received: chunkIdx + 1, total }))
            return
          }
          const done = (converted?: string) => res.end(JSON.stringify({
            ok: true, stem, file: `${stem}${ext}`, ...(converted ? { converted } : {}),
          }))
          if (ext !== '.mp3' || !isVbrMp3(destPath)) { done(); return }
          convertVbrToCbr(destPath).then(
            () => done(VBR_CONVERTED_NOTE),
            (err: Error) => {
              try { fs.unlinkSync(destPath) } catch { /* already gone */ }
              res.statusCode = 500
              res.end(vbrFailureJson(`${stem}${ext}`, err.message))
            },
          )
        })
        writeStream.on('error', (err: Error) => {
          res.statusCode = 500
          res.end(JSON.stringify({ error: err.message }))
        })
      })
    },
  }
}

// DELETE /api/songs/:slug                   → remove data/songs/<slug>/ (audio only)
// DELETE /api/songs/:slug?scope=everything   → also wipe caches + annotations
//                                              from every annotator subdir
// DELETE /api/songs                          → remove every user-owned slug under data/songs/
// DELETE /api/songs?scope=everything         → also wipe caches + every annotator's
//                                              annotations for every slug
// data-default slugs are read-only and unaffected.
// Used by the Dataset Prep workspace and the Settings danger zone. The client
// gates with a typed confirmation (DELETE_SONG / DELETE_ALL / DELETE_ALL_SONGS /
// EVERYTHING) so an accidental fetch can't wipe data.
function serveSongsAdmin(): Plugin {
  const songsDir = DATA_DIRS.songs

  return {
    name: 'songs-admin',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'DELETE' || !req.url?.startsWith('/api/songs')) return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        // Admins and researchers can prune the corpus. Same tier model as
        // upload — researcher is "trusted collaborator" with full curation.
        const { ok, annotatorId } = isResearcherOrAdminForReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)
        if (!ok) return send403NotAdmin(res)

        const [pathPart, queryStr = ''] = req.url.slice('/api/songs'.length).split('?')
        const query = new URLSearchParams(queryStr)
        const scope = query.get('scope') ?? 'audio'
        if (scope !== 'audio' && scope !== 'everything') {
          res.statusCode = 400
          res.end(JSON.stringify({ error: `invalid scope: ${scope}` }))
          return
        }

        if (pathPart === '' || pathPart === '/') {
          if (!fs.existsSync(songsDir)) { res.end(JSON.stringify({ deleted: 0 })); return }
          const slugs = fs.readdirSync(songsDir).filter((s) => {
            try { return fs.statSync(path.join(songsDir, s)).isDirectory() } catch { return false }
          })
          for (const slug of slugs) {
            const dir = path.join(songsDir, slug)
            // Resolve the audio filename BEFORE removing the dir so the stems
            // helper (keyed by file stem) has something to work with.
            let audioFile: string | null = null
            if (scope === 'everything') {
              try {
                const entries = fs.readdirSync(dir).filter((f) => /\.(mp3|wav|flac|ogg|m4a)$/i.test(f))
                if (entries.length > 0) audioFile = entries[0]
              } catch { /* ignore */ }
            }
            try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ok */ }
            if (scope === 'everything') {
              clearCacheForSong(slug, audioFile ?? `${slug}.mp3`)
              clearAnnotationsForSong(slug)
            }
          }
          res.end(JSON.stringify({ deleted: slugs.length, scope }))
          return
        }

        const slug = decodeSegment(pathPart.replace(/^\//, ''))
        if (!slug) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'invalid slug' }))
          return
        }
        // Resolve the audio filename BEFORE removing the dir — stems are keyed
        // by the file stem (no extension), and we need it to clean them up.
        const dir = path.join(songsDir, slug)
        let audioFile: string | null = null
        try {
          if (fs.existsSync(dir)) {
            const entries = fs.readdirSync(dir).filter((f) => /\.(mp3|wav|flac|ogg|m4a)$/i.test(f))
            if (entries.length > 0) audioFile = entries[0]
          }
        } catch { /* ignore */ }

        try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ok */ }

        if (scope === 'everything') {
          if (audioFile) clearStemsForSong(audioFile)
          // clearCacheForSong handles stems + other caches; call without an audio
          // file if we couldn't resolve one (stems pass becomes a no-op).
          clearCacheForSong(slug, audioFile ?? `${slug}.mp3`)
          clearAnnotationsForSong(slug)
        }

        res.end(JSON.stringify({ deleted: 1, slug, scope }))
      })
    },
  }
}

// ── Dataset-wide destructive endpoints ────────────────────────────────────
// Three levels, all admin-only, all wired to typed-confirmation dialogs in
// Settings → Danger Zone → Corpus-wide:
//
//   DELETE /api/songs?scope=everything → "Delete all songs"
//        Wipes every song under data/songs/ plus their caches and every
//        annotator's annotations. Dataset-config and the people/profiles
//        list stay intact. (Handled by serveSongsAdmin above.)
//
//   DELETE /api/dataset                → "Delete workspace"
//        Same as above PLUS dataset-config.json (members, admin list, lock
//        state) and every annotator's saved sign-up profile. The next person
//        to sign in re-bootstraps the dataset and becomes admin.
//
//   DELETE /api/factory-reset          → "Factory reset"
//        Routed through a distinct endpoint so the multi-dataset future can
//        differentiate "wipe this dataset" from "wipe everything". Today
//        (single dataset) the scope matches /api/dataset.
//
// Helper that does the actual wiping for the current dataset. Returns counts
// for the response body. Best-effort throughout — a missing dir is not an
// error, it just means that scope already has nothing to delete.
function wipeCurrentDataset(): {
  songsDeleted: number
  annotationDirsDeleted: number
  annotatorProfilesDeleted: number
  datasetConfigDeleted: boolean
} {
  let songsDeleted = 0
  const songsDir = DATA_DIRS.songs
  if (fs.existsSync(songsDir)) {
    const slugs = fs.readdirSync(songsDir).filter((s) => {
      try { return fs.statSync(path.join(songsDir, s)).isDirectory() } catch { return false }
    })
    for (const slug of slugs) {
      const dir = path.join(songsDir, slug)
      let audioFile: string | null = null
      try {
        const entries = fs.readdirSync(dir).filter((f) => /\.(mp3|wav|flac|ogg|m4a)$/i.test(f))
        if (entries.length > 0) audioFile = entries[0]
      } catch { /* ignore */ }
      rmIfExists(dir)
      clearCacheForSong(slug, audioFile ?? `${slug}.mp3`)
      clearAnnotationsForSong(slug)
      songsDeleted += 1
    }
  }
  // Then every whole tree, so annotations and outputs for slugs that were
  // never (or no longer) in data/songs/ go too — a workspace delete means
  // nothing of the corpus is left on disk.
  let annotationDirsDeleted = 0
  try { annotationDirsDeleted = fs.readdirSync(ANNOTATIONS_ROOT_DIR).length } catch { /* none */ }
  emptyDir(ANNOTATIONS_ROOT_DIR)
  // Annotator sign-up profiles — wiped so re-signing rebuilds them.
  let annotatorProfilesDeleted = 0
  if (fs.existsSync(DATA_DIRS.annotatorProfiles)) {
    try {
      annotatorProfilesDeleted = fs.readdirSync(DATA_DIRS.annotatorProfiles).filter((f) => f.endsWith('.json')).length
    } catch { /* ignore */ }
    rmIfExists(DATA_DIRS.annotatorProfiles)
  }
  // Dataset-config last — removing it drops the admin list, so any further
  // admin checks against this request would fail. The current request has
  // already passed its auth check above.
  let datasetConfigDeleted = false
  if (fs.existsSync(DATA_FILES.datasetConfig)) {
    rmIfExists(DATA_FILES.datasetConfig)
    datasetConfigDeleted = true
  }
  for (const dir of [ALGO_OUTPUTS_ROOTS.data, DATA_DIRS.songInfo, DATA_DIRS.lyricsText, STEMS_DIR]) {
    emptyDir(dir)
  }
  return { songsDeleted, annotationDirsDeleted, annotatorProfilesDeleted, datasetConfigDeleted }
}

function serveDatasetAdmin(): Plugin {
  return {
    name: 'dataset-admin',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'DELETE') return next()
        if (req.url !== '/api/dataset' && req.url !== '/api/factory-reset') return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        // Admin-only — these endpoints wipe the entire dataset including
        // the membership list. Researcher tier is not enough.
        const { isAdmin, annotatorId } = isAdminForReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)
        if (!isAdmin) return send403NotAdmin(res)

        const summary = wipeCurrentDataset()
        res.end(JSON.stringify({ ok: true, endpoint: req.url, ...summary }))
      })
    },
  }
}

// Serve and persist per-song info (BPM, time signature, grid offset) at
// /api/song-info. Song-level — not tied to a specific annotation type.
// Sole source of truth for these fields; annotation files no longer carry them
// (one-time migration: tools/migrate-bpm-to-song-info.mjs).
// GET    /api/song-info/:slug → read one (200 + null if absent)
// POST   /api/song-info/:slug → write one
// DELETE /api/song-info/:slug → delete
function serveSongInfo(): Plugin {
  if (!fs.existsSync(DATA_DIRS.songInfo)) fs.mkdirSync(DATA_DIRS.songInfo, { recursive: true })

  return {
    name: 'song-info',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/song-info')) return next()

        const suffix = req.url.slice('/api/song-info'.length)
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        const match = suffix.match(/^\/([^/]+)$/)
        if (!match) return next()
        const slug = decodeSegment(match[1])
        if (!slug) return send400BadSegment(res, 'slug')
        const dir = corpusForReq(req).songInfo
        const filePath = path.join(dir, `${slug}.json`)

        if (req.method === 'GET') {
          if (fs.existsSync(filePath)) {
            res.end(fs.readFileSync(filePath, 'utf-8'))
            return
          }
          // No file on disk → return JSON null, matching the manual/
          // auto-guess endpoints. Callers (songInfo.loadSongInfo) already
          // coalesce null into makeEmptySongInfo(slug). Returning a synthesized
          // default object made the Import-Dataset dialog's "does this exist?"
          // probe think every song already had song-info on the server, so
          // every row's SONG INFO chip rendered as OVERWRITE instead of UPLOAD.
          res.end('null')
          return
        }

        // Song-info is canonical, dataset-wide metadata (BPM, time-sig, grid
        // offset). Only admins may set or clear it — annotators consume it
        // read-only so the team agrees on one truth per song. Writes always
        // target data/ (team corpus); the demo corpus is read-only.
        if (req.method === 'POST' || req.method === 'DELETE') {
          const { isAdmin, annotatorId } = isAdminForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!isAdmin) return send403NotAdmin(res)
        }
        // After the admin check the write path always operates on the team
        // corpus (admins are always on-team by definition); demo files stay
        // baked-in.
        const writePath = path.join(DATA_DIRS.songInfo, `${slug}.json`)

        if (req.method === 'POST') {
          if (rejectIfBodyTooLarge(req, res, MAX_JSON_BODY)) return
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            let data: unknown
            try {
              data = JSON.parse(body)
            } catch {
              res.statusCode = 400
              res.end('{"error":"invalid json"}')
              return
            }
            try {
              // The team song-info/ dir is created lazily — it may not exist
              // yet on a fresh corpus (only songs/ is made on audio upload), so
              // ensure it before writing or the write throws ENOENT.
              fs.mkdirSync(path.dirname(writePath), { recursive: true })
              fs.writeFileSync(writePath, JSON.stringify(data, null, 2), 'utf-8')
              res.end('{"ok":true}')
            } catch (err) {
              res.statusCode = 500
              res.end(JSON.stringify({ error: 'write failed', detail: String(err) }))
            }
          })
          return
        }

        if (req.method === 'DELETE') {
          if (fs.existsSync(writePath)) fs.unlinkSync(writePath)
          res.end('{"ok":true}')
          return
        }

        next()
      })
    },
  }
}

// Serve and persist per-song reference lyrics text at /api/lyrics-text/:slug.
// One .txt per slug under DATA_DIRS.lyricsText, shared across annotators
// (objective truth, not opinion), written by the LyricsTextPanel. Plain text, not JSON, so
// downstream aligners (SOFA / ctc-forced-aligner) can read it as-is.
//
// GET    /api/lyrics-text/:slug  → text body, or empty string if absent
// POST   /api/lyrics-text/:slug  → write text body (any annotator)
// DELETE /api/lyrics-text/:slug  → wipe text body (admin only)
function serveLyricsText(): Plugin {
  if (!fs.existsSync(DATA_DIRS.lyricsText)) fs.mkdirSync(DATA_DIRS.lyricsText, { recursive: true })

  // 256 KB cap — covers the entire lyrics text for any plausible song with
  // huge margin (a 5-minute rap track tops out near 8 KB of UTF-8).
  const MAX_LYRICS_BODY = 256 * 1024

  return {
    name: 'lyrics-text',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/lyrics-text')) return next()

        const suffix = req.url.slice('/api/lyrics-text'.length)
        res.setHeader('Access-Control-Allow-Origin', '*')

        const match = suffix.match(/^\/([^/]+)$/)
        if (!match) return next()
        const slug = decodeSegment(match[1])
        if (!slug) return send400BadSegment(res, 'slug')
        const filePath = path.join(DATA_DIRS.lyricsText, `${slug}.txt`)

        if (req.method === 'GET') {
          res.setHeader('Content-Type', 'text/plain; charset=utf-8')
          if (fs.existsSync(filePath)) {
            res.end(fs.readFileSync(filePath, 'utf-8'))
            return
          }
          res.end('')
          return
        }

        if (req.method === 'POST') {
          if (rejectIfBodyTooLarge(req, res, MAX_LYRICS_BODY)) return
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString('utf-8') })
          req.on('end', () => {
            fs.writeFileSync(filePath, body, 'utf-8')
            res.setHeader('Content-Type', 'application/json')
            res.end('{"ok":true}')
          })
          return
        }

        if (req.method === 'DELETE') {
          const { isAdmin, annotatorId } = isAdminForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!isAdmin) return send403NotAdmin(res)
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
          res.setHeader('Content-Type', 'application/json')
          res.end('{"ok":true}')
          return
        }

        next()
      })
    },
  }
}

// Serve and persist dataset-wide config at /api/dataset-config (single file).
// Holds access-tier assignments and any corpus-wide defaults.
// GET  /api/dataset-config → read current config (returns defaults if absent)
// POST /api/dataset-config → write config
//
// The GET response is filtered by caller tier: admins and researchers get the
// full file (including peopleByEmail / adminEmails / teamEmails so the Team
// and Settings pages can render member lists). Everyone else gets the public
// subset only — corpusName, sharedCorpus, taxonomy defaults, plus a top-level
// `callerTier` field with the *server-resolved* tier for the calling annotator.
// This prevents the whitelist from leaking via the JS bundle / network panel,
// which would otherwise let any visitor enumerate every admin/researcher/team
// email address.
function serveDatasetConfig(): Plugin {
  const filePath = DATA_FILES.datasetConfig
  const dir = path.dirname(filePath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })

  // Keys that should only ever be returned to admin/researcher callers. Any
  // field listed here is stripped from the GET response for everyone else.
  const SENSITIVE_KEYS = new Set(['peopleByEmail', 'adminEmails', 'teamEmails'])

  return {
    name: 'dataset-config',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        // /api/check-access?id=<annotator-id> — server-side resolution of an
        // arbitrary candidate id to a tier (or null = denied). Used by the
        // sign-in flow before the annotator cookie is set, so the denial
        // decision lives entirely on the server and the candidate id never
        // has to be checked against a client-visible whitelist. Returns ONLY
        // `{tier}` — never any peer addresses, even when denied.
        if (req.url?.startsWith('/api/check-access') && req.method === 'GET') {
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Content-Type', 'application/json')
          const qIdx = req.url.indexOf('?')
          const params = new URLSearchParams(qIdx >= 0 ? req.url.slice(qIdx + 1) : '')
          const id = (params.get('id') ?? '').trim().toLowerCase()
          if (!id) {
            res.statusCode = 400
            res.end('{"error":"missing id"}')
            return
          }
          // Only your own id: answering for any id would tell a stranger who
          // is on the team.
          const tier = id === readAnnotatorIdFromReq(req) ? tierForId(id, readDatasetConfigSafe()) : null
          res.end(JSON.stringify({ tier }))
          return
        }

        // /api/admin-status — lightweight check for the current signed-in
        // annotator. Always reachable (no admin requirement) so the UI can
        // gate itself before attempting admin-only actions.
        if (req.url === '/api/admin-status' && req.method === 'GET') {
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Content-Type', 'application/json')
          const cfg = readDatasetConfigSafe()
          const annotatorId = readAnnotatorIdFromReq(req)
          const tier = tierForId(annotatorId, cfg)
          const isAdmin = tier === 'admin'
          const isResearcher = tier === 'researcher' || tier === 'admin'
          const isOnTeam = tier !== null
          // Counts: prefer peopleByEmail when present, fall back to legacy.
          const peopleCount = cfg?.peopleByEmail ? Object.keys(cfg.peopleByEmail).length : 0
          const adminCount = peopleCount > 0
            ? Object.values(cfg!.peopleByEmail!).filter((p) => p.tier === 'admin').length
            : (cfg?.adminEmails?.length ?? 0)
          const teamCount = peopleCount > 0
            ? Object.values(cfg!.peopleByEmail!).filter((p) => p.tier === 'team').length
            : (cfg?.teamEmails?.length ?? 0)
          const researcherCount = peopleCount > 0
            ? Object.values(cfg!.peopleByEmail!).filter((p) => p.tier === 'researcher').length
            : 0
          // Reveal the people list only to admin or researcher; everyone
          // else just gets the aggregate counts.
          res.end(JSON.stringify({
            annotatorId,
            tier,
            isAdmin,
            isResearcher,
            isOnTeam,
            adminCount,
            teamCount,
            researcherCount,
            mode: peopleCount > 0 ? 'people-by-email'
                : (cfg?.adminEmails && cfg.adminEmails.length > 0) ? 'allowlist'
                : 'bootstrap',
            peopleByEmail: isResearcher ? (cfg?.peopleByEmail ?? null) : undefined,
            adminEmails: isResearcher ? (cfg?.adminEmails ?? []) : undefined,
            teamEmails: isResearcher ? (cfg?.teamEmails ?? []) : undefined,
          }))
          return
        }

        // DELETE /api/people/<email-or-id> — admin-only destructive purge.
        // Removes the person from peopleByEmail AND deletes every annotation
        // file they own (manual/auto-guess + per-script custom) plus their
        // annotator profile from disk. The Team → Members `Remove` button
        // triggers this after a typed DELETE_USER confirmation. The key is
        // usually a real email, but can also be a username-style key like
        // `local-foo` when the row was added via the Username sign-in path.
        const peopleDelMatch = req.url?.match(/^\/api\/people\/([^/?]+)(?:\?.*)?$/)
        if (req.method === 'DELETE' && peopleDelMatch) {
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Content-Type', 'application/json')
          const { isAdmin, annotatorId } = isAdminForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!isAdmin) return send403NotAdmin(res)

          const emailKey = decodeURIComponent(peopleDelMatch[1]).trim().toLowerCase()
          if (!emailKey) {
            res.statusCode = 400
            res.end('{"error":"missing email"}')
            return
          }

          // Mirror the UI's last-admin guard server-side so the API can't be
          // misused to lock the dataset.
          const cfg = readDatasetConfigSafe() ?? {}
          const seeded = seedPeopleByEmail(cfg as DatasetCfg)
          const entry = seeded[emailKey]
          if (entry?.tier === 'admin') {
            const adminCount = Object.values(seeded).filter((p) => p.tier === 'admin').length
            if (adminCount <= 1) {
              res.statusCode = 409
              res.end('{"error":"cannot remove the last admin"}')
              return
            }
          }

          // Collect every annotator-id that belongs to this person. The
          // email key itself is one (Google sign-in uses the email as the
          // id; Username uses `local-foo` as both key and id). Email-tab
          // sign-in derives `email-<sanitized-email>` — probe that variant
          // too, because saveProfile is fire-and-forget so the profile-scan
          // fallback below can miss annotations made without a saved profile.
          const idsToPurge = new Set<string>()
          const emailAsId = sanitizeAnnotatorId(emailKey)
          if (emailAsId) {
            idsToPurge.add(emailAsId)
            if (!emailAsId.startsWith('email-') && !emailAsId.startsWith('local-')) {
              const prefixed = sanitizeAnnotatorId(`email-${emailAsId}`)
              if (prefixed) idsToPurge.add(prefixed)
            }
          }
          const profileDir = DATA_DIRS.annotatorProfiles
          if (fs.existsSync(profileDir)) {
            for (const f of fs.readdirSync(profileDir)) {
              if (!f.endsWith('.json')) continue
              try {
                const prof = JSON.parse(fs.readFileSync(path.join(profileDir, f), 'utf-8')) as Record<string, unknown>
                const profEmail = typeof prof.email === 'string' ? prof.email.trim().toLowerCase() : ''
                const profId = typeof prof.id === 'string' ? sanitizeAnnotatorId(prof.id) : null
                if (profEmail && profEmail === emailKey && profId) idsToPurge.add(profId)
              } catch { /* skip unreadable */ }
            }
          }

          const summary = { deletedIds: [] as string[], removedDirs: 0, removedFiles: 0, removedProfiles: 0 }
          const standardDirs = [
            DATA_DIRS.annotationLayers,
            DATA_DIRS.autoGuessAnnotations,
          ]
          for (const id of idsToPurge) {
            let touched = false
            for (const base of standardDirs) {
              const annDir = path.join(base, id)
              if (!fs.existsSync(annDir)) continue
              try {
                summary.removedFiles += fs.readdirSync(annDir).filter((f) => f.endsWith('.json')).length
              } catch { /* ignore */ }
              rmIfExists(annDir)
              summary.removedDirs += 1
              touched = true
            }
            const customRoot = DATA_DIRS.customAnnotations
            if (fs.existsSync(customRoot)) {
              try {
                for (const script of fs.readdirSync(customRoot)) {
                  const scriptDir = path.join(customRoot, script)
                  try { if (!fs.statSync(scriptDir).isDirectory()) continue } catch { continue }
                  const annDir = path.join(scriptDir, id)
                  if (!fs.existsSync(annDir)) continue
                  try {
                    summary.removedFiles += fs.readdirSync(annDir).filter((f) => f.endsWith('.json')).length
                  } catch { /* ignore */ }
                  rmIfExists(annDir)
                  summary.removedDirs += 1
                  touched = true
                }
              } catch { /* ignore */ }
            }
            const profPath = path.join(profileDir, `${id}.json`)
            if (fs.existsSync(profPath)) {
              rmIfExists(profPath)
              summary.removedProfiles += 1
              touched = true
            }
            if (touched) summary.deletedIds.push(id)
          }

          delete seeded[emailKey]
          const next = writePeopleByEmail(cfg as DatasetCfg, seeded)
          // Drop the key entirely when empty so the mode detector falls back
          // to bootstrap/allowlist semantics correctly.
          if (Object.keys(seeded).length === 0) delete next.peopleByEmail
          fs.writeFileSync(filePath, JSON.stringify(next, null, 2), 'utf-8')

          res.end(JSON.stringify({ ok: true, ...summary }))
          return
        }

        if (req.url !== '/api/dataset-config') return next()
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        if (req.method === 'GET') {
          // Resolve caller tier server-side, then filter sensitive whitelist
          // fields out for everyone below researcher. The caller still gets
          // their own resolved tier via `callerTier` so the UI can render
          // tier-dependent labels without ever seeing peer identities.
          const cfg = readDatasetConfigSafe() ?? {}
          const annotatorId = readAnnotatorIdFromReq(req)
          const callerTier = tierForId(annotatorId, cfg as DatasetCfg)
          const isPrivileged = callerTier === 'admin' || callerTier === 'researcher'
          const out: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(cfg)) {
            if (!isPrivileged && SENSITIVE_KEYS.has(k)) continue
            out[k] = v
          }
          out.callerTier = callerTier
          res.end(JSON.stringify(out, null, 2))
          return
        }

        if (req.method === 'POST') {
          // Writes change lock state and the admin allowlist. Both are admin
          // actions. Bootstrap mode (no admin set) lets the first user write,
          // which is how an initial admin gets attached.
          const { isAdmin, annotatorId } = isAdminForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!isAdmin) return send403NotAdmin(res)
          if (rejectIfBodyTooLarge(req, res, MAX_JSON_BODY)) return
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            try {
              const data = JSON.parse(body)
              fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8')
              res.end('{"ok":true}')
            } catch {
              res.statusCode = 400
              res.end('{"error":"invalid json"}')
            }
          })
          return
        }

        next()
      })
    },
  }
}

// Aggregate corpus stats — public, no auth, no names.
// Lets public users see the SIZE of the real corpus (so the 3-song demo
// doesn't look like the whole project) without exposing any song slug,
// audio, annotator email, or annotation.
//
// GET /api/corpus/stats → { songs, admins, researchers, team }
function serveCorpusStats(): Plugin {
  return {
    name: 'corpus-stats',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' || req.url !== '/api/corpus/stats') return next()
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'public, max-age=300')
        try {
          const songsDir = TEAM_CORPUS.songs
          const songs = fs.existsSync(songsDir)
            ? fs.readdirSync(songsDir).filter(name => {
                if (name.startsWith('.')) return false
                try { return fs.statSync(path.join(songsDir, name)).isDirectory() } catch { return false }
              }).length
            : 0
          const cfg = readDatasetConfigSafe() as DatasetCfg | null
          const people = cfg?.peopleByEmail ?? {}
          const counts = { admin: 0, researcher: 0, team: 0 }
          for (const entry of Object.values(people)) {
            if (entry.tier === 'admin' || entry.tier === 'researcher' || entry.tier === 'team') {
              counts[entry.tier]++
            }
          }
          res.end(JSON.stringify({
            songs,
            admins: counts.admin,
            researchers: counts.researcher,
            team: counts.team,
          }))
        } catch {
          res.statusCode = 500
          res.end('{"error":"internal"}')
        }
      })
    },
  }
}

// Serve and persist algorithm cluster cache at /api/algo-clusters
// GET  /api/algo-clusters/:slug  → read cached data (or null)
// POST /api/algo-clusters/:slug  → write cached data
function serveAlgoClusters(): Plugin {
  const dir = DATA_DIRS.algoClusters
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })

  return {
    name: 'algo-clusters',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/algo-clusters')) return next()

        const suffix = req.url.slice('/api/algo-clusters'.length)
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        const match = suffix.match(/^\/([^/]+)$/)
        if (!match) return next()
        const slug = decodeSegment(match[1])
        if (!slug) return send400BadSegment(res, 'slug')
        const filePath = path.join(dir, `${slug}.json`)

        if (req.method === 'GET') {
          res.end(fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : 'null')
        } else if (req.method === 'POST') {
          // Cluster cache is corpus-mutating — gate writes on team membership.
          // Public visitors can still read the cache (GET stays open) so demo
          // tracks render their bundled clusters.
          const { isOnTeam } = isOnTeamForReq(req)
          if (!isOnTeam) return send403NotOnTeam(res)
          const chunks: Buffer[] = []
          req.on('data', (c: Buffer) => chunks.push(c))
          req.on('end', () => {
            fs.writeFileSync(filePath, Buffer.concat(chunks).toString('utf-8'))
            res.end('{"ok":true}')
          })
        } else {
          next()
        }
      })
    },
  }
}

// Persist one cached-algorithm output on import.
// POST /api/upload-algo/:slug?name=<file.json>
//   body: raw JSON bytes for a single algorithm-cache file. Routes by `name`,
//   mirroring the three on-disk locations serveSongCacheListing reads from:
//     bpm-detections.json → data/algorithm-outputs/bpm-detections/<slug>.json
//     algo-clusters.json  → data/algorithm-outputs/algo-clusters/<slug>.json
//     <anything>.json     → data/algorithm-outputs/analysis/<slug>/<name>
//   This lets an exported `<slug>/algos/*.json` bundle round-trip back onto the
//   server through the dataset importer.
function serveUploadAlgo(): Plugin {
  return {
    name: 'upload-algo',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'POST') return next()
        if (!req.url?.startsWith('/api/upload-algo/')) return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        // Corpus-mutating — same team gate as the algo-clusters write.
        const { isOnTeam } = isOnTeamForReq(req)
        if (!isOnTeam) return send403NotOnTeam(res)

        const urlObj = new URL(req.url, 'http://localhost')
        const slug = decodeSegment(req.url.slice('/api/upload-algo/'.length).split('?')[0])
        if (!slug) return send400BadSegment(res, 'slug')

        // `name` is the in-bundle filename. Lock it to a bare JSON basename so a
        // crafted value can't escape the per-song analysis dir.
        const name = urlObj.searchParams.get('name') ?? ''
        if (!/^[A-Za-z0-9._-]+\.json$/.test(name) || name.includes('..')) {
          res.statusCode = 400; res.end('{"error":"invalid algo file name"}'); return
        }

        let destPath: string
        if (name === 'bpm-detections.json') {
          destPath = path.join(DATA_DIRS.bpmDetections, `${slug}.json`)
        } else if (name === 'algo-clusters.json') {
          destPath = path.join(DATA_DIRS.algoClusters, `${slug}.json`)
        } else {
          destPath = path.join(ANALYSIS_DIR, slug, name)
        }

        if (rejectIfBodyTooLarge(req, res, MAX_JSON_BODY)) return
        let body = ''
        req.on('data', (chunk: Buffer) => { body += chunk.toString() })
        req.on('end', () => {
          // Validate it parses as JSON before persisting — a corrupt upload
          // shouldn't poison the analysis cache the inspector reads back.
          try { JSON.parse(body) } catch {
            res.statusCode = 400; res.end('{"error":"body is not valid JSON"}'); return
          }
          fs.mkdirSync(path.dirname(destPath), { recursive: true })
          fs.writeFileSync(destPath, body, 'utf-8')
          res.end('{"ok":true}')
        })
      })
    },
  }
}

// Restore a full server backup, one file at a time, to the exact path it was
// taken from.
// POST /api/restore-backup?path=<data-relative path>&chunk=<i>&total=<n>
//   body: raw bytes of chunk i (≤ RESTORE_CHUNK_MAX). Chunks arrive in order;
//   chunk 0 starts a fresh `.restore-part` file, the last one renames it into
//   place and answers {ok, bytes, sha256} so the client can prove the copy.
//
// A backup is a tar of the server's data/ tree, and the per-feature import
// endpoints can't carry it: they know three of the eighteen detector-output
// families, re-file every annotator's layers under whoever is importing, and
// have nowhere to put eye/gold annotations, annotator profiles or the people
// list. A byte copy has none of those gaps — so this writes bytes, and only
// under the top-level folders a data/ tree actually has.
//
// Admin only: it can replace dataset-config.json, i.e. the people list itself.
// `stems/` goes to STEMS_DIR, which is where the server reads stems from (on
// the VM that mount *is* data/stems, which is why the backup has it there).
const RESTORE_TOP_LEVEL = new Set([
  'songs', 'song-info', 'annotations', 'algorithm-outputs', 'stems',
  'annotators', 'lyrics-text', 'dataset-config.json',
])
const RESTORE_CHUNK_MAX = 9 * 1024 * 1024
const DATA_ROOT_DIR = path.dirname(DATA_FILES.datasetConfig)

/** The on-disk destination for a backup-relative path, or null if the path
 *  could land anywhere other than inside a data/ folder. */
function restoreDestination(rel: string): string | null {
  const parts = rel.split('/')
  if (parts.length === 0 || !RESTORE_TOP_LEVEL.has(parts[0])) return null
  if (parts[0] === 'dataset-config.json' && parts.length !== 1) return null
  for (const seg of parts) {
    // Shared songs carry a real .git folder; nothing else is dot-named.
    if (!/^[A-Za-z0-9@+_.,()' -]+$/.test(seg) || seg === '.' || seg === '..') return null
    if (seg.startsWith('.') && seg !== '.git') return null
  }
  if (parts[0] === 'stems') return path.join(STEMS_DIR, ...parts.slice(1))
  return path.join(DATA_ROOT_DIR, ...parts)
}

function serveRestoreBackup(): Plugin {
  return {
    name: 'restore-backup',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'POST' || !req.url?.startsWith('/api/restore-backup')) return next()
        res.setHeader('Content-Type', 'application/json')

        const { isAdmin } = isAdminForReq(req)
        if (!isAdmin) return send403NotAdmin(res)

        const urlObj = new URL(req.url, 'http://localhost')
        const rel = urlObj.searchParams.get('path') ?? ''
        const chunk = Number(urlObj.searchParams.get('chunk') ?? '0')
        const total = Number(urlObj.searchParams.get('total') ?? '1')
        const dest = restoreDestination(rel)
        if (!dest) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: `not a path inside a data/ backup: ${rel}` }))
          return
        }
        if (!Number.isInteger(chunk) || !Number.isInteger(total) || total < 1 || chunk < 0 || chunk >= total) {
          res.statusCode = 400; res.end('{"error":"bad chunk/total"}'); return
        }
        if (rejectIfBodyTooLarge(req, res, RESTORE_CHUNK_MAX)) return

        const part = `${dest}.restore-part`
        const bufs: Buffer[] = []
        let size = 0
        req.on('data', (b: Buffer) => {
          size += b.length
          if (size <= RESTORE_CHUNK_MAX) bufs.push(b)
        })
        // Async on purpose: a restore is thousands of writes, and one that
        // stalls (a Docker bind mount whose host folder was replaced hangs
        // mkdir forever) must not freeze every other request with it.
        req.on('end', async () => {
          if (size > RESTORE_CHUNK_MAX) {
            res.statusCode = 413; res.end('{"error":"chunk too large"}'); return
          }
          try {
            await fs.promises.mkdir(path.dirname(dest), { recursive: true })
            const body = Buffer.concat(bufs)
            if (chunk === 0) await fs.promises.writeFile(part, body)
            else await fs.promises.appendFile(part, body)
            if (chunk < total - 1) { res.end('{"ok":true}'); return }
            await fs.promises.rename(part, dest)
            const bytes = await fs.promises.readFile(dest)
            const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
            res.end(JSON.stringify({ ok: true, bytes: bytes.length, sha256 }))
          } catch (err) {
            res.statusCode = 500
            res.end(JSON.stringify({ error: (err as Error).message }))
          }
        })
      })
    },
  }
}

// Proxy /api/mir-eval → Python mir_eval server on localhost:8001
// The Python server must be started separately:
//   python tools/python/mir_eval_server.py
function proxyMirEval(): Plugin {
  return {
    name: 'proxy-mir-eval',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/mir-eval')) return next()

        // Buffer the request body, then forward to the Python server
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          const options: http.RequestOptions = {
            hostname: MIR_EVAL_HOST,
            port: 8001,
            path: req.url,
            method: req.method,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': body.length,
            },
          }

          const proxy = http.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            })
            proxyRes.pipe(res)
          })

          proxy.on('error', () => {
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({
              error: 'Python MIR eval server is not running.',
              hint: 'python tools/python/mir_eval_server.py',
            }))
          })

          if (body.length) proxy.write(body)
          proxy.end()
        })
      })
    },
  }
}

// Proxy the consolidated DSP server families → localhost:8003 (dsp_server.py).
// One reverse proxy for the single process that hosts ruptures and mir. Auth is
// preserved: expensive analysis runs (non-GET) on ruptures require team
// membership; mir extraction and all GETs are open. (msaf is a separate sidecar
// with its own proxy path — incompatible deps keep it out of this process.)
//   python tools/python/dsp_server.py
function proxyDsp(): Plugin {
  return {
    name: 'proxy-dsp',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? ''
        const isRuptures = url.startsWith('/api/ruptures')
        const isMir = url.startsWith('/api/mir/')
        if (!isRuptures && !isMir) return next()

        // Expensive analysis runs (non-GET) on ruptures require team
        // membership; mir extraction and all GETs are open.
        if (isRuptures && (req.method ?? 'GET').toUpperCase() !== 'GET') {
          const { isOnTeam, annotatorId } = isOnTeamForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!isOnTeam) return send403NotOnTeam(res)
        }

        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          const options: http.RequestOptions = {
            hostname: DSP_HOST,
            port: 8003,
            path: req.url,
            method: req.method,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': body.length,
            },
          }

          const proxy = http.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            })
            proxyRes.pipe(res)
          })

          proxy.on('error', () => {
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({
              error: 'DSP server is not running.',
              hint: 'python tools/python/dsp_server.py',
            }))
          })

          if (body.length) proxy.write(body)
          proxy.end()
        })
      })
    },
  }
}

// Proxy /api/bpm → Python BPM detection server on localhost:8004.
// Runs every available BPM/tempo estimator (librosa, madmom)
// and returns each detector's estimate. The server is auto-started the first
// time Vite boots in dev; it can also be started manually via:
//   python tools/python/bpm_server.py
function proxyBpm(): Plugin {
  const repoRoot = path.resolve(__dirname, '..')
  const serverScript = path.join(repoRoot, 'tools', 'python', 'bpm_server.py')
  let bpmProc: ReturnType<typeof spawn> | null = null

  function spawnServerIfNeeded(): void {
    if (bpmProc && bpmProc.exitCode === null) return  // already alive
    if (!fs.existsSync(serverScript)) {
      console.warn('[bpm] tools/python/bpm_server.py not found — auto-start skipped')
      return
    }
    try {
      const proc = spawn('python3', [serverScript], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
      bpmProc = proc
      let sawAddressInUse = false
      const log = (data: Buffer) => {
        const text = data.toString()
        if (/Address already in use|Errno 98/i.test(text)) sawAddressInUse = true
        if (!sawAddressInUse) process.stderr.write(`[bpm] ${text}`)
      }
      proc.stdout?.on('data', log)
      proc.stderr?.on('data', log)
      proc.on('exit', (code) => {
        if (sawAddressInUse) {
          // Another process already owns :8004 (e.g. run.sh launched it).
          // Re-probe — if it's healthy, reuse it silently instead of warning.
          const probe = http.request({ hostname: BPM_HOST, port: 8004, path: '/api/bpm/health', method: 'GET', timeout: 1500 }, (resp) => {
            resp.resume()
            if (resp.statusCode === 200) {
              process.stderr.write('[bpm] port 8004 already serving — reusing external BPM server.\n')
            } else {
              console.warn(`[bpm] port 8004 held by an unhealthy process (status ${resp.statusCode}); kill it and restart vite.`)
            }
          })
          probe.on('error', () => console.warn('[bpm] port 8004 held but health probe failed; kill the stale process and restart vite.'))
          probe.on('timeout', () => { probe.destroy(); console.warn('[bpm] port 8004 held; health probe timed out.') })
          probe.end()
        } else if (code !== 0 && code !== null) {
          console.warn(`[bpm] server exited with code ${code}`)
        }
        bpmProc = null
      })
      const stop = () => { try { if (bpmProc?.exitCode === null) bpmProc.kill('SIGTERM') } catch { /* ignore */ } }
      process.once('exit', stop)
      process.once('SIGINT', () => { stop(); process.exit(130) })
      process.once('SIGTERM', stop)
    } catch (err) {
      console.warn('[bpm] failed to spawn server:', (err as Error).message)
    }
  }

  // Auto-spawn only makes sense when the server is meant to live on this
  // machine. Inside docker-compose BPM_HOST points at the `bpm` service,
  // which is already running in its own container — never spawn there.
  const autoSpawnEnabled = BPM_HOST === '127.0.0.1' || BPM_HOST === 'localhost'

  return {
    name: 'proxy-bpm',
    configureServer(server) {
      // Probe the port first — if a server is already running (manual launch
      // or a previous Vite session), reuse it instead of double-spawning.
      // Retry a few times because a concurrent launcher (run.sh) may still be
      // booting bpm_server.py when Vite starts.
      if (autoSpawnEnabled) {
        const tryProbe = (attemptsLeft: number) => {
          const probe = http.request({ hostname: BPM_HOST, port: 8004, path: '/api/bpm/health', method: 'GET', timeout: 1500 }, (resp) => {
            resp.resume()
            if (resp.statusCode === 200) return
            if (attemptsLeft > 0) setTimeout(() => tryProbe(attemptsLeft - 1), 500)
            else spawnServerIfNeeded()
          })
          const retry = () => {
            probe.destroy()
            if (attemptsLeft > 0) setTimeout(() => tryProbe(attemptsLeft - 1), 500)
            else spawnServerIfNeeded()
          }
          probe.on('error', retry)
          probe.on('timeout', retry)
          probe.end()
        }
        tryProbe(3)
      }

      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/bpm')) return next()

        // /api/bpm/health is the only GET (used by the dev-server probe);
        // analysis POSTs are expensive — gate on team membership.
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          const { isOnTeam, annotatorId } = isOnTeamForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!isOnTeam) return send403NotOnTeam(res)
        }

        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          const options: http.RequestOptions = {
            hostname: BPM_HOST,
            port: 8004,
            path: req.url,
            method: req.method,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': body.length,
            },
          }

          const proxy = http.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            })
            proxyRes.pipe(res)
          })

          proxy.on('error', () => {
            // Server may still be booting — re-arm the auto-start in case the
            // earlier attempt failed silently (e.g. the user installed deps
            // while Vite was running).
            if (autoSpawnEnabled) spawnServerIfNeeded()
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({
              error: 'BPM detection server unavailable (still starting up?).',
              hint: 'Retry in a few seconds, or start manually: python tools/python/bpm_server.py',
            }))
          })

          if (body.length) proxy.write(body)
          proxy.end()
        })
      })
    },
  }
}


// Proxy /api/span → Python SPAN-family server on localhost:8009.
// Experimental: no auto-spawn here. The server needs torch + torchaudio which
// most local dev installs lack; the supported way to run it is inside docker
// via `docker compose --profile experimental-models up`. If it isn't reachable
// we return 503 with a hint, and the UI hides the family because the user
// setting `experimentalSpanFamily` is off by default.
function proxySpan(): Plugin {
  return {
    name: 'proxy-span',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/span')) return next()

        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          const options: http.RequestOptions = {
            hostname: SPAN_HOST,
            port: 8009,
            path: req.url,
            method: req.method,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': body.length,
            },
          }

          const proxy = http.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            })
            proxyRes.pipe(res)
          })

          proxy.on('error', () => {
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({
              error: 'SPAN family server is not running.',
              hint: 'docker compose --profile experimental-models up --build span',
            }))
          })

          if (body.length) proxy.write(body)
          proxy.end()
        })
      })
    },
  }
}

// Proxy /api/beatnet → Python BeatNet server on localhost:8010.
// Same gating story as proxySpan: experimental, no auto-spawn, surface a 503
// with a docker-compose hint if it can't be reached.
function proxyBeatnet(): Plugin {
  return {
    name: 'proxy-beatnet',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/beatnet')) return next()

        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          const options: http.RequestOptions = {
            hostname: BEATNET_HOST,
            port: 8010,
            path: req.url,
            method: req.method,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': body.length,
            },
          }

          const proxy = http.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            })
            proxyRes.pipe(res)
          })

          proxy.on('error', () => {
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({
              error: 'BeatNet server is not running.',
              hint: 'docker compose --profile experimental-models up --build beatnet',
            }))
          })

          if (body.length) proxy.write(body)
          proxy.end()
        })
      })
    },
  }
}

// Generic factory for the new family proxies. Each (path-prefix, host, port,
// service-name) tuple gets a plugin that forwards the request and 503s with
// a docker-compose hint when the sidecar can't be reached. Mirrors
// proxySpan / proxyBeatnet bodies — extracted because we're now standing up
// three identical-shape proxies for loop / panns / pitch.
function makeFamilyProxy(
  name: string,
  prefix: string,
  host: string,
  port: number,
  serviceName: string,
): Plugin {
  return {
    name: `proxy-${name}`,
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith(prefix)) return next()
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          const options: http.RequestOptions = {
            hostname: host, port, path: req.url, method: req.method,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': body.length,
            },
          }
          const proxy = http.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            })
            proxyRes.pipe(res)
          })
          proxy.on('error', () => {
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({
              error: `${name} server is not running.`,
              hint: `docker compose --profile experimental-models up --build ${serviceName}`,
            }))
          })
          if (body.length) proxy.write(body)
          proxy.end()
        })
      })
    },
  }
}

const proxyPanns      = (): Plugin => makeFamilyProxy('panns',      '/api/panns',      PANNS_HOST,      8013, 'panns')
const proxyPitch      = (): Plugin => makeFamilyProxy('pitch',      '/api/pitch',      PITCH_HOST,      8011, 'pitch')
const proxyCueExtras  = (): Plugin => makeFamilyProxy('cue-extras', '/api/cue-extras', CUE_EXTRAS_HOST, 8014, 'cue-extras')
const proxyPercussive = (): Plugin => makeFamilyProxy('percussive', '/api/percussive', PERCUSSIVE_HOST, 8015, 'percussive')
const proxyLyrics     = (): Plugin => makeFamilyProxy('lyrics',     '/api/lyrics',     LYRICS_HOST,     8016, 'lyrics')
const proxyPattern    = (): Plugin => makeFamilyProxy('pattern',    '/api/pattern',    PATTERN_HOST,    8017, 'pattern')
const proxyBeatThis   = (): Plugin => makeFamilyProxy('beat-this',  '/api/beat-this',  BEAT_THIS_HOST,  8008, 'beat-this')
const proxyBeatTransformer = (): Plugin => makeFamilyProxy('beat-transformer', '/api/beat-transformer', BEAT_TRANSFORMER_HOST, 8018, 'beat-transformer')

// Proxy /api/custom-scripts and /api/custom-annotations → Python custom-detector
// server on localhost:8005. Auto-starts the server the first time Vite boots.
// Forwards the X-Annotator-Id header (the annotation endpoints require it).
function proxyCustomScripts(): Plugin {
  const repoRoot = path.resolve(__dirname, '..')
  const serverScript = path.join(repoRoot, 'tools', 'python', 'custom_server.py')
  let proc: ReturnType<typeof spawn> | null = null

  function spawnServerIfNeeded(): void {
    if (proc && proc.exitCode === null) return
    if (!fs.existsSync(serverScript)) {
      console.warn('[custom] tools/python/custom_server.py not found — auto-start skipped')
      return
    }
    try {
      const child = spawn('python3', [serverScript], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
      proc = child
      const log = (data: Buffer) => process.stderr.write(`[custom] ${data.toString()}`)
      child.stdout?.on('data', log)
      child.stderr?.on('data', log)
      child.on('exit', (code) => {
        if (code !== 0 && code !== null) console.warn(`[custom] server exited with code ${code}`)
        proc = null
      })
      const stop = () => { try { if (proc?.exitCode === null) proc.kill('SIGTERM') } catch { /* ignore */ } }
      process.once('exit', stop)
      process.once('SIGINT', () => { stop(); process.exit(130) })
      process.once('SIGTERM', stop)
    } catch (err) {
      console.warn('[custom] failed to spawn server:', (err as Error).message)
    }
  }

  // When CUSTOM_HOST points at a sibling container (docker-compose) we
  // shouldn't try to spawn the server in-process — it doesn't live in this
  // container, and `python3` may not even be installed here.
  const isLocalHost = CUSTOM_HOST === '127.0.0.1' || CUSTOM_HOST === 'localhost'

  return {
    name: 'proxy-custom-scripts',
    configureServer(server) {
      if (isLocalHost) {
        // Probe before spawn — 3 s is generous enough that a still-importing
        // Python instance isn't mistaken for "down" and re-spawned. The
        // server is also idempotent on EADDRINUSE, so a duplicate spawn now
        // exits cleanly instead of crash-looping.
        const probe = http.request(
          { hostname: CUSTOM_HOST, port: 8005, path: '/api/custom-scripts', method: 'GET', timeout: 3000 },
          (resp) => { resp.resume(); if (resp.statusCode == null) spawnServerIfNeeded() },
        )
        probe.on('error',   () => spawnServerIfNeeded())
        probe.on('timeout', () => { probe.destroy(); spawnServerIfNeeded() })
        probe.end()
      }

      server.middlewares.use((req, res, next) => {
        const url = req.url ?? ''
        if (
          !url.startsWith('/api/custom-scripts') &&
          !url.startsWith('/api/custom-annotations') &&
          !url.startsWith('/api/detector-outputs')
        ) {
          return next()
        }

        // Demo-mode lockdown for the Playground attack surface. /api/custom-
        // scripts/{upload,run/*,/*/flags,/*/copy,/*/move,/*/archive,packages,/* DELETE} write or execute Python
        // on the server, so they must be unreachable for the synthetic
        // demo-anonymous identity. The UI route guard hides /custom in demo;
        // this is the matching server-side block so a hand-crafted client
        // that bypasses the UI still hits a 403. GET endpoints (registry
        // list, cached results, source view) stay open — Algorithm Inspect
        // needs them to render the shipped sample corpus. See App.tsx
        // DEMO_FORBIDDEN for the UI side. Mirrored in custom_server.py.
        const annotatorId = readAnnotatorIdFromReq(req)
        if (annotatorId === 'demo-anonymous') {
          const method = (req.method ?? 'GET').toUpperCase()
          const isPlaygroundMutation =
            url.startsWith('/api/custom-scripts/upload') ||
            url.startsWith('/api/custom-scripts/packages/install') ||
            (method === 'POST' && url.startsWith('/api/custom-scripts/packages')) ||
            (method === 'DELETE' && url.startsWith('/api/custom-scripts/packages/')) ||
            url.startsWith('/api/custom-scripts/run/') ||
            url.startsWith('/api/custom-scripts/reload') ||
            (method === 'POST' && /^\/api\/custom-scripts\/[^/]+\/(flags|copy|move|archive)(\?|$)/.test(url)) ||
            (method === 'DELETE' && /^\/api\/custom-scripts\/[^/]+(\/outputs)?(\?|$)/.test(url))
          if (isPlaygroundMutation) {
            res.statusCode = 403
            res.setHeader('Content-Type', 'application/json')
            res.setHeader('Access-Control-Allow-Origin', '*')
            res.end(JSON.stringify({
              error: 'playground_disabled_in_demo',
              message: 'Demo Mode cannot upload, modify, delete, or run custom detectors.',
            }))
            return
          }
        }

        // Authorship gate. Uploading, modifying, or deleting detector source
        // executes/replaces Python on the host — restrict to researcher+.
        // Running an *existing* detector stays open to team annotators
        // (running pre-vetted code is no riskier than the researcher who
        // authored it). GET endpoints (registry, cached results, source view)
        // and annotation/layer/output writes remain open per existing tier
        // gates inside the sidecar. Mirrored in custom_server.py.
        const method = (req.method ?? 'GET').toUpperCase()
        const isAuthorshipMutation =
          url.startsWith('/api/custom-scripts/upload') ||
          // Installing a package writes Python onto the host; removing one deletes it.
          url.startsWith('/api/custom-scripts/packages/install') ||
          // Making a package or editing its package.json writes into custom/.
          (method === 'POST' && url.startsWith('/api/custom-scripts/packages')) ||
          (method === 'DELETE' && url.startsWith('/api/custom-scripts/packages/')) ||
          url.startsWith('/api/custom-scripts/reload') ||
          // Moving a detector between packages, archiving or restoring one.
          (method === 'POST' && /^\/api\/custom-scripts\/[^/]+\/(flags|copy|move|archive)(\?|$)/.test(url)) ||
          (method === 'DELETE' && /^\/api\/custom-scripts\/[^/]+(\/outputs)?(\?|$)/.test(url))
        if (isAuthorshipMutation) {
          const { ok, annotatorId: authedId } = isResearcherOrAdminForReq(req)
          if (!authedId) {
            res.statusCode = 401
            res.setHeader('Content-Type', 'application/json')
            res.setHeader('Access-Control-Allow-Origin', '*')
            res.end('{"error":"missing or invalid X-Annotator-Id header"}')
            return
          }
          if (!ok) {
            res.statusCode = 403
            res.setHeader('Content-Type', 'application/json')
            res.setHeader('Access-Control-Allow-Origin', '*')
            res.end(JSON.stringify({
              error: 'researcher_or_admin_required',
              message: 'Uploading, modifying, or deleting custom detectors requires researcher access.',
            }))
            return
          }
        }
        // Running an existing detector is a team-level action.
        const isDetectorRun = url.startsWith('/api/custom-scripts/run/')
        if (isDetectorRun) {
          const { isOnTeam, annotatorId: authedId } = isOnTeamForReq(req)
          if (!authedId) {
            res.statusCode = 401
            res.setHeader('Content-Type', 'application/json')
            res.setHeader('Access-Control-Allow-Origin', '*')
            res.end('{"error":"missing or invalid X-Annotator-Id header"}')
            return
          }
          if (!isOnTeam) {
            res.statusCode = 403
            res.setHeader('Content-Type', 'application/json')
            res.setHeader('Access-Control-Allow-Origin', '*')
            res.end(JSON.stringify({
              error: 'team_required',
              message: 'Running custom detectors requires team membership.',
            }))
            return
          }
        }

        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks)
          const headers: Record<string, string | number> = {
            'Content-Length': body.length,
          }
          // Pass through Content-Type and the annotator — from the header, or
          // the cookie when a plain GET (registry, cached results) sent none:
          // the sidecar hides private packages from a caller it cannot place
          // on the team, so a member who did not send the header would lose them.
          if (req.headers['content-type']) headers['Content-Type'] = String(req.headers['content-type'])
          if (annotatorId) headers['X-Annotator-Id'] = annotatorId

          const options: http.RequestOptions = {
            hostname: CUSTOM_HOST,
            port: 8005,
            path: url,
            method: req.method,
            headers,
          }
          const fwd = http.request(options, (proxyRes) => {
            res.writeHead(proxyRes.statusCode ?? 502, {
              'Content-Type': proxyRes.headers['content-type'] ?? 'application/json',
              'Access-Control-Allow-Origin': '*',
            })
            proxyRes.pipe(res)
          })
          fwd.on('error', () => {
            if (isLocalHost) spawnServerIfNeeded()
            res.statusCode = 503
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({
              error: 'Custom-detector server unavailable (still starting up?).',
              hint: 'Retry in a few seconds, or start manually: python tools/python/custom_server.py',
            }))
          })
          if (body.length) fwd.write(body)
          fwd.end()
        })
      })
    },
  }
}


// ─── Storage stats / cache deletion ───────────────────────────────────────────
//
// GET    /api/storage-stats     → per-song breakdown + aggregate totals
// DELETE /api/storage/:slug     → remove all regenerable caches for one song
// DELETE /api/storage           → remove all regenerable caches across all songs
//
// What counts as "cache" (= deletable): stems, analysis JSONs (allin1/ruptures/
// MSAF), MSAF raw outputs, BPM cache, algo-clusters.
// What is NEVER deleted: audio files in songs/, annotations under data/annotations/,
// per-song metadata in data/song-info/. Those are user data.
// ─── Song cache listing ──────────────────────────────────────────────────────
// GET /api/song-cache-listing/:slug
//
// Returns the list of server-relative URLs for everything a "Full annotation
// export" might want to bundle for one song:
//   {
//     analysis: ["/analysis/<slug>/allin1.json", "/analysis/<slug>/foote.json", …],
//     stems:    ["/stems/<filestem>/drums.wav", "/stems/<filestem>/bass.wav", …],
//   }
//
// The client (ExportManagerModal) then fetches each URL on its own and adds
// the blob to the zip — keeping the bundling logic in the browser so the
// dev server doesn't have to stream large WAVs through itself.
//
// The response contains two arrays of {url} entries — one for analysis files,
// one for stems. The client fetches each URL and adds the blob to the zip.
//
// We cover three on-disk locations under "analysis":
//   1. data/algorithm-outputs/analysis/<slug>/*.json   — allin1, MSAF outputs,
//      ruptures, foote, …
//   2. data/algorithm-outputs/bpm-detections/<slug>.json  → emitted inline as
//      {url:null, inline:<content>, name:"bpm-detections.json"}
//   3. data/algorithm-outputs/algo-clusters/<slug>.json   → same as bpm
//
// (#2 and #3 have no static URL — they live under data/, not public/ — so we
// inline their contents in the listing rather than spinning up a fourth Vite
// endpoint just to serve two small JSON files.)
//
// We intentionally exclude MSAF raw outputs (data/algorithm-outputs/msaf/<slug>/)
// since they are intermediate working files — the consumable JSON lives in
// data/algorithm-outputs/analysis/<slug>/.
interface CacheEntry { url: string | null; inline: string | null; name: string }
function serveSongCacheListing(): Plugin {
  function listAnalysis(slug: string): CacheEntry[] {
    const out: CacheEntry[] = []
    const dir = path.join(ANALYSIS_DIR, slug)
    if (fs.existsSync(dir)) {
      try {
        for (const f of fs.readdirSync(dir)) {
          const stat = fs.statSync(path.join(dir, f))
          if (stat.isFile()) {
            out.push({
              url: `/analysis/${encodeURIComponent(slug)}/${encodeURIComponent(f)}`,
              inline: null,
              name: f,
            })
          }
        }
      } catch { /* ignore */ }
    }
    const bpmPath = path.join(DATA_DIRS.bpmDetections, `${slug}.json`)
    if (fs.existsSync(bpmPath)) {
      try {
        out.push({
          url: null,
          inline: fs.readFileSync(bpmPath, 'utf-8'),
          name: 'bpm-detections.json',
        })
      } catch { /* ignore */ }
    }
    const clustersPath = path.join(DATA_DIRS.algoClusters, `${slug}.json`)
    if (fs.existsSync(clustersPath)) {
      try {
        out.push({
          url: null,
          inline: fs.readFileSync(clustersPath, 'utf-8'),
          name: 'algo-clusters.json',
        })
      } catch { /* ignore */ }
    }
    return out
  }

  function listStems(fileStem: string): CacheEntry[] {
    const out: CacheEntry[] = []
    const dir = path.join(STEMS_DIR, fileStem)
    if (!fs.existsSync(dir)) return out
    try {
      for (const f of fs.readdirSync(dir)) {
        const stat = fs.statSync(path.join(dir, f))
        if (stat.isFile()) {
          out.push({
            url: `/stems/${encodeURIComponent(fileStem)}/${encodeURIComponent(f)}`,
            inline: null,
            name: f,
          })
        }
      }
    } catch { /* ignore */ }
    return out
  }

  return {
    name: 'serve-song-cache-listing',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/song-cache-listing/')) return next()
        if (req.method !== 'GET') return next()

        const slugPart = req.url.slice('/api/song-cache-listing/'.length).split('?')[0]
        const slug = decodeSegment(slugPart)
        if (!slug) return send400BadSegment(res, 'slug')
        const manifest = buildManifest(corpusForReq(req))
        const entry = manifest.find((e) => e.id === slug)
        if (!entry) {
          res.statusCode = 404
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ error: 'song not found in manifest' }))
          return
        }
        const fileStem = entry.file.replace(/\.[^.]+$/, '')
        const body = {
          slug,
          fileStem,
          analysis: listAnalysis(slug),
          stems:    listStems(fileStem),
        }
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        res.end(JSON.stringify(body))
      })
    },
  }
}

function serveStorageStats(): Plugin {
  const stemsDir    = STEMS_DIR
  const analysisDir = ANALYSIS_DIR

  // Recursive directory size, in bytes. Returns 0 for missing paths.
  function dirSize(p: string): number {
    if (!fs.existsSync(p)) return 0
    let total = 0
    try {
      const stat = fs.statSync(p)
      if (stat.isFile()) return stat.size
      if (!stat.isDirectory()) return 0
      for (const name of fs.readdirSync(p)) {
        total += dirSize(path.join(p, name))
      }
    } catch { /* permission errors etc — skip */ }
    return total
  }

  function fileSize(p: string): number {
    try { return fs.existsSync(p) ? fs.statSync(p).size : 0 } catch { return 0 }
  }

  // Sum a per-slug JSON file across every annotator subdir under baseDir.
  function annotationSizeForSlug(baseDir: string, slug: string): number {
    if (!fs.existsSync(baseDir)) return 0
    let total = 0
    try {
      for (const annotator of fs.readdirSync(baseDir)) {
        const p = path.join(baseDir, annotator, `${slug}.json`)
        total += fileSize(p)
      }
    } catch { /* ignore */ }
    return total
  }

  // Compute per-song breakdown. The cache subset is what DELETE will erase.
  // Storage-stats is an admin/researcher surface and operates exclusively on
  // the team corpus (data/) — the demo corpus is read-only and baked into the
  // image, so it never contributes to storage accounting.
  // Sum a per-slug JSON file across every script subdir under a per-script root
  // (used for custom-script algorithm-mode results).
  function customResultsSizeForSlug(slug: string): number {
    const root = DATA_DIRS.customResults
    if (!fs.existsSync(root)) return 0
    let total = 0
    try {
      for (const script of fs.readdirSync(root)) {
        const scriptDir = path.join(root, script)
        try { if (!fs.statSync(scriptDir).isDirectory()) continue } catch { continue }
        total += fileSize(path.join(scriptDir, `${slug}.json`))
      }
    } catch { /* ignore */ }
    return total
  }

  function computeForSong(slug: string, file: string) {
    const fileStem = file.replace(/\.[^.]+$/, '')
    const audioPath = path.join(DATA_DIRS.songs, slug, file)

    const caches = {
      stems:         dirSize(path.join(stemsDir, fileStem)),
      analysis:      dirSize(path.join(analysisDir, slug)),
      msafRaw:       dirSize(path.join(DATA_DIRS.msaf, slug)),
      bpm:           fileSize(path.join(DATA_DIRS.bpmDetections, `${slug}.json`)),
      algoClusters:  fileSize(path.join(DATA_DIRS.algoClusters, `${slug}.json`)),
      mirFeatures:   fileSize(path.join(DATA_DIRS.mirFeatures, `${slug}.json`)),
      customResults: customResultsSizeForSlug(slug),
    }
    const cacheBytes = Object.values(caches).reduce((a, b) => a + b, 0)

    const annotations =
        annotationSizeForSlug(DATA_DIRS.annotationLayers, slug)
      + annotationSizeForSlug(DATA_DIRS.autoGuessAnnotations, slug)
      + annotationSizeForSlug(DATA_DIRS.songInfo, slug)

    const audio = fileSize(audioPath)
    return { slug, fileStem, caches, cacheBytes, annotations, audio, totalBytes: cacheBytes + annotations + audio }
  }

  return {
    name: 'serve-storage-stats',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/storage')) return next()
        res.setHeader('Access-Control-Allow-Origin', '*')

        // Storage stats reveal corpus shape; deletes wipe regenerable caches
        // across all annotators. Both are admin-only — the Settings page
        // already hides them from everyone else, this is the server-side
        // enforcement so a hand-crafted client can't bypass the UI.
        const { isAdmin, annotatorId } = isAdminForReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)
        if (!isAdmin) return send403NotAdmin(res)

        // GET /api/storage-stats
        if (req.method === 'GET' && (req.url === '/api/storage-stats' || req.url.startsWith('/api/storage-stats?'))) {
          const manifest = buildManifest(TEAM_CORPUS)
          const perSong = manifest.map((e) => computeForSong(e.id, e.file))

          const sum = (key: keyof typeof perSong[number]['caches']) =>
            perSong.reduce((a, s) => a + s.caches[key], 0)

          const totals = {
            stems:         sum('stems'),
            analysis:      sum('analysis'),
            msafRaw:       sum('msafRaw'),
            bpm:           sum('bpm'),
            algoClusters:  sum('algoClusters'),
            mirFeatures:   sum('mirFeatures'),
            customResults: sum('customResults'),
            cacheBytes:    perSong.reduce((a, s) => a + s.cacheBytes, 0),
            annotations:   perSong.reduce((a, s) => a + s.annotations, 0),
            audio:         perSong.reduce((a, s) => a + s.audio, 0),
            totalBytes:    perSong.reduce((a, s) => a + s.totalBytes, 0),
          }

          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ perSong, totals }))
          return
        }

        // DELETE /api/storage/:slug?scope=stems|caches — clear regenerable storage
        // for one song. Default scope is "caches" (preserves the old contract:
        // stems + analysis JSONs + MSAF + BPM + algo-clusters).
        if (req.method === 'DELETE' && req.url.startsWith('/api/storage/')) {
          const rest = req.url.slice('/api/storage/'.length)
          const [slugPart, query = ''] = rest.split('?')
          const slug = decodeSegment(slugPart)
          if (!slug) return send400BadSegment(res, 'slug')
          const scope = new URLSearchParams(query).get('scope') ?? 'caches'
          if (scope !== 'stems' && scope !== 'caches') {
            res.statusCode = 400
            res.end(JSON.stringify({ error: `invalid scope: ${scope}` }))
            return
          }
          const manifest = buildManifest(TEAM_CORPUS)
          const entry = manifest.find((e) => e.id === slug)
          if (!entry) {
            res.statusCode = 404
            res.end(JSON.stringify({ error: 'song not found in manifest' }))
            return
          }
          if (scope === 'stems') clearStemsForSong(entry.file)
          else clearCacheForSong(entry.id, entry.file)
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(computeForSong(entry.id, entry.file)))
          return
        }

        // DELETE /api/storage — clear caches across all songs
        if (req.method === 'DELETE' && (req.url === '/api/storage' || req.url.startsWith('/api/storage?'))) {
          const manifest = buildManifest(TEAM_CORPUS)
          for (const e of manifest) clearCacheForSong(e.id, e.file)
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({ cleared: manifest.length }))
          return
        }

        next()
      })
    },
  }
}

/** Whose beats a grid-cut algorithm (MSAF / ruptures / LoCoMotif) runs on. */
type AlgoGrid = 'user' | 'auto'

// Run Python analysis algorithms for a song in the background and stream logs.
// POST /api/run-algorithms/:slug  → { jobId }
// GET  /api/run-algorithms/status/:jobId → { status, logs, startedAt, finishedAt? }
function serveRunAlgorithms(): Plugin {
  const songsDir = DATA_DIRS.songs
  const repoRoot = path.resolve(__dirname, '..')

  type JobStatus = 'running' | 'done' | 'partial' | 'error' | 'cancelled'
  // Per-section accounting so the UI can show what actually happened
  // (per-algo ✓/✗ in the log isn't enough — the pill bar needs structured
  // counts to decide the section's color, and the summary line needs to
  // honestly report how many ran vs failed vs were already cached).
  // `errors` carries one entry per failed algorithm in this section, keyed
  // by the canonical UI ID (e.g. "msaf-sf", "ruptures-dynp-rbf", "allin1-fold3"),
  // so the sidebar can render a red "failed" pill with the reason as a tooltip
  // next to the matching row. Transient — overwritten by the next job; the
  // user reads the full log pane below the song title for more context.
  interface AlgoError { id: string; message: string }
  interface RunResult { ok: boolean; error?: string; detail?: string }
  // Per-family knobs for the one shared sidecar dispatch (runSidecarOne).
  // Everything that differs between MSAF / ruptures / span / experimental /
  // custom lives here; the transport, error mapping, and logging do not.
  interface SidecarCfg {
    host: string
    port: number
    apiPath: string
    body?: Record<string, unknown>
    headers?: Record<string, string>
    downHint: string
    isFailure?: (parsed: unknown) => string | undefined
  }
  interface SectionResult { label: string; total: number; ok: number; failed: number; cached: number; errors?: AlgoError[] }
  interface Job { status: JobStatus; logs: string; sections: SectionResult[]; startedAt: number; finishedAt?: number; killed?: boolean; currentProc?: ReturnType<typeof spawn> }
  const recordFailure = (section: SectionResult, id: string, error: string | undefined) => {
    section.failed++
    if (!section.errors) section.errors = []
    section.errors.push({ id, message: (error ?? 'unknown error').slice(0, 400) })
  }
  const jobs = new Map<string, Job>()
  let jobCounter = 0

  // Build a Job whose `logs` mirrors every freshly-appended chunk to the Vite
  // process stdout. The run report was previously only reachable by polling the
  // job-status JSON from the browser; a maintainer watching `./run.sh` in the
  // terminal saw nothing while 20+ detectors ran. The setter prints only the
  // newly-added tail (every write here is a `job.logs += …` append), so each
  // line — section headers, per-algo ✓/✗, subprocess stdout — echoes to the
  // console exactly once. `logs` stays an enumerable string property, so
  // JSON.stringify(job) in the status endpoint still serializes it for the UI.
  function makeJob(): Job {
    let buffer = ''
    const job = { status: 'running', sections: [], startedAt: Date.now() } as unknown as Job
    Object.defineProperty(job, 'logs', {
      enumerable: true,
      get() { return buffer },
      set(next: string) {
        if (typeof next === 'string') {
          const delta = next.startsWith(buffer) ? next.slice(buffer.length) : next
          if (delta) process.stdout.write(delta)
          buffer = next
        }
      },
    })
    job.logs = ''
    return job
  }

  // Uniform report line for every algorithm in every family: ✓ with an
  // optional "— <detail>" summary on success, ✗ with the reason on failure.
  // One formatter ⇒ one report look across MSAF / All-In-One / sidecars /
  // custom, in both the browser log pane and the mirrored terminal.
  const logResult = (job: Job, id: string, r: RunResult): void => {
    job.logs += r.ok
      ? `  ✓ ${id}${r.detail ? ` — ${r.detail}` : ''}\n`
      : `  ✗ ${id} [${r.error ?? 'failed'}]\n`
  }

  // Condense a sidecar's JSON response into "<n> <field>, <t>s" (or just
  // "<t>s" when nothing countable came back), preferring the server's own
  // elapsedSec over the orchestrator's wall-clock. Keeps the detail uniform
  // no matter which array a given family returns.
  const COUNT_FIELDS = ['sections', 'segments', 'items', 'cues', 'boundaries', 'lines', 'events', 'loops']
  const summarizeResult = (parsed: unknown, wallSecs: string): string => {
    let secs = wallSecs
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>
      if (typeof obj.elapsedSec === 'number') secs = obj.elapsedSec.toFixed(1)
      for (const f of COUNT_FIELDS) {
        if (Array.isArray(obj[f])) return `${(obj[f] as unknown[]).length} ${f}, ${secs}s`
      }
    }
    return `${secs}s`
  }

  // The single HTTP dispatch shared by every warm sidecar family — msaf,
  // ruptures, span, the experimental servers, and custom detectors. POST,
  // map transport + logical (ok=false / fatal) failures to a RunResult, emit
  // the uniform report line, and return the result for section accounting.
  // One implementation is the whole point: families differ only by (host,
  // port, path, body); they run and log identically. All-In-One is the lone
  // exception (subprocess — see runStep) and still funnels through logResult.
  function runSidecarOne(job: Job, id: string, cfg: SidecarCfg): Promise<RunResult> {
    if (job.killed) return Promise.resolve({ ok: false, error: 'cancelled' })
    const started = Date.now()
    return new Promise((resolve) => {
      const finish = (r: RunResult) => { logResult(job, id, r); resolve(r) }
      const payload = cfg.body !== undefined ? JSON.stringify(cfg.body) : ''
      const headers: Record<string, string> = { ...(cfg.headers ?? {}) }
      if (payload) {
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = String(Buffer.byteLength(payload))
      }
      const req = http.request(
        { hostname: cfg.host, port: cfg.port, path: cfg.apiPath, method: 'POST', headers },
        (resp) => {
          let chunks = ''
          resp.on('data', (d: Buffer) => { chunks += d.toString() })
          resp.on('end', () => {
            const wallSecs = ((Date.now() - started) / 1000).toFixed(1)
            if (resp.statusCode === 200) {
              let parsed: unknown = null
              try { parsed = JSON.parse(chunks) } catch { /* non-JSON 200 still counts as success */ }
              const logicalError = cfg.isFailure
                ? cfg.isFailure(parsed)
                : (parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).ok === false
                    ? String((parsed as Record<string, unknown>).error ?? 'detector reported ok=false')
                    : undefined)
              if (logicalError) { finish({ ok: false, error: logicalError }); return }
              finish({ ok: true, detail: summarizeResult(parsed, wallSecs) })
            } else {
              finish({ ok: false, error: `http ${resp.statusCode}${chunks.trim() ? `: ${chunks.slice(0, 200).trim()}` : ''}` })
            }
          })
        },
      )
      req.on('error', (err: Error) => { finish({ ok: false, error: `${err.message} (${cfg.downHint})` }) })
      if (payload) req.write(payload)
      req.end()
    })
  }

  // Algorithm runs always target the team corpus — they write into
  // data/algorithm-outputs/analysis/<slug>/ on disk, and the demo corpus is
  // read-only/baked into the image. Hand-crafted slugs that only exist under
  // data-default/songs/ are rejected.
  function findAudio(slug: string): string | null {
    const dir = path.join(songsDir, slug)
    if (!fs.existsSync(dir)) return null
    for (const f of fs.readdirSync(dir)) {
      if (/\.(mp3|wav|flac|ogg|m4a)$/i.test(f)) return path.join(dir, f)
    }
    return null
  }

  // Subprocess dispatch for All-In-One — the one family that is NOT a warm
  // sidecar (its torch model is too heavy to keep resident on the dev VM, so
  // it cold-starts per run). It still honors the SAME report contract as the
  // HTTP sidecars: the caller prints the section header and the uniform
  // logResult ✓/✗ line. Here we only stream the subprocess output (genuinely
  // useful for the slow, verbose model) and time it for the line's detail.
  function runStep(job: Job, cmd: string, args: string[]): Promise<RunResult> {
    if (job.killed) return Promise.resolve({ ok: false, error: 'cancelled' })
    const started = Date.now()
    return new Promise((resolve) => {
      const proc = spawn(cmd, args, { cwd: repoRoot })
      job.currentProc = proc
      // Keep the last non-empty stderr line so we can surface it as the
      // per-algo error reason without bloating the section payload. The full
      // text still streams into job.logs for the run log panel.
      let lastErrLine = ''
      proc.stdout.on('data', (d: Buffer) => { job.logs += d.toString() })
      proc.stderr.on('data', (d: Buffer) => {
        const s = d.toString()
        job.logs += s
        const lines = s.split('\n').map((l) => l.trim()).filter(Boolean)
        if (lines.length) lastErrLine = lines[lines.length - 1].slice(0, 200)
      })
      proc.on('close', (code: number | null) => {
        job.currentProc = undefined
        const detail = `${((Date.now() - started) / 1000).toFixed(1)}s`
        if (code === 0) { resolve({ ok: true, detail }); return }
        resolve({ ok: false, error: lastErrLine || `exit ${code}` })
      })
      proc.on('error', (err: Error) => { resolve({ ok: false, error: err.message }) })
    })
  }

  // Run a single ruptures variant by POST-ing to the python server on :8003.
  // Each call writes ruptures-<suffix>.json to the analysis dir.
  // `grid`: whose beats it cuts its features at — 'user' (the song's grid) or
  // 'auto' (librosa's tracked beats). Same for MSAF and LoCoMotif below.
  const runRupturesOne = (job: Job, slug: string, suffix: string, force = false, grid: AlgoGrid = 'user'): Promise<RunResult> =>
    runSidecarOne(job, suffix, {
      host: DSP_HOST, port: 8003, apiPath: '/api/ruptures/analyze',
      body: { slug, suffix, force, grid }, downHint: 'is the ruptures server running on :8003?',
    })

  // Run a single SPAN-family detector by POST-ing to the python server on :8009.
  // Each call writes data/algorithm-outputs/span/<slug>/<algo>.json. Same
  // pattern as runRupturesOne / runMsafOne — bubble HTTP failures into the
  // log so the user sees WHY a sidecar didn't fire (most commonly "the
  // experimental-models profile isn't running").
  // ok=false inside a 200 (e.g. jdcnet-voicing weights not yet wired) is mapped
  // to a failure by runSidecarOne's default isFailure, so the pill bar reflects
  // it just like a transport error.
  const runSpanOne = (job: Job, slug: string, id: string, force = false): Promise<RunResult> => {
    const { algo, stem } = splitStemId(id)
    return runSidecarOne(job, id, {
      host: SPAN_HOST, port: 8009, apiPath: '/api/span/detect',
      body: { slug, algo, stem, force },
      downHint: 'is the span server running? docker compose --profile experimental-models up span',
    })
  }

  // Generic single-algo POST against an experimental sidecar at the given
  // (host, port, path) combo. Mirrors runSpanOne but generalized so the LOOP /
  // PANNs / pitch families share the same orchestration code instead of
  // copy-pasting it four times. The body shape `{ slug, algo }` matches every
  // family server's /detect endpoint.
  const runExperimentalOne = (
    job: Job, slug: string, id: string,
    host: string, port: number, apiPath: string, serviceName: string,
    family: string, extraBody?: Record<string, unknown>,
  ): Promise<RunResult> => {
    const { algo, stem } = splitStemId(id)
    // Always `force`. The caller reached here only for detectors `isFreshCache`
    // already rejected — absent, or holding an `ok: false` from an earlier run.
    // The sidecars' own rule is weaker (`cache_path.exists() and not force`),
    // so without this the server answers a re-run request with the very error
    // the caller asked it to clear: a missing dep installed months ago still
    // reported as "not installed", in 0.0s. Two definitions of "cached", and
    // the process that owns the file had the laxer one. Nothing to gate on the
    // annotator's Force tick any more — that still matters to MSAF /
    // All-In-One / custom, which decide freshness by file existence alone.
    return runSidecarOne(job, id, {
      host, port, apiPath, body: { slug, algo, stem, ...extraBody, force: true },
      downHint: `is the ${family} server running? docker compose --profile experimental-models up ${serviceName}`,
    })
  }

  // Run a single MSAF algorithm by POST-ing to the standalone msaf server on
  // :8002 (separate sidecar — incompatible deps). Writes <algorithm>.json.
  const runMsafOne = (job: Job, slug: string, algorithm: string, force = false, grid: AlgoGrid = 'user'): Promise<RunResult> =>
    runSidecarOne(job, algorithm, {
      host: MSAF_HOST, port: 8002, apiPath: '/api/msaf/analyze',
      body: { slug, algorithm, force, grid }, downHint: 'is the msaf server running on :8002?',
    })

  // Run a single custom detector by POST-ing to the custom server on :8005.
  // Folds custom detectors into the SAME orchestrator job as the built-ins
  // (they used to run on a separate frontend track). Params ride the query
  // string; the annotator id is forwarded so the server's team check passes.
  // The envelope reports trouble via `fatal` rather than `ok`, so map that.
  const runCustomOne = (job: Job, slug: string, name: string, annotatorId?: string, force = false): Promise<RunResult> =>
    runSidecarOne(job, name, {
      host: CUSTOM_HOST, port: 8005,
      apiPath: `/api/custom-scripts/run/${encodeURIComponent(name)}?slug=${encodeURIComponent(slug)}${force ? '&force=1' : ''}`,
      body: {},
      headers: annotatorId ? { 'X-Annotator-Id': annotatorId } : undefined,
      downHint: 'is the custom server running on :8005?',
      isFailure: (parsed) => {
        const env = parsed as Record<string, unknown> | null
        if (env && env.fatal) return String(env.error ?? 'detector reported a fatal error')
        return undefined
      },
    })

  return {
    name: 'run-algorithms',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        // GET /api/run-algorithms/status/:jobId
        if (req.method === 'GET' && req.url?.startsWith('/api/run-algorithms/status/')) {
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Content-Type', 'application/json')
          const jobId = decodeSegment(req.url.slice('/api/run-algorithms/status/'.length), 'jobId')
          if (!jobId) return send400BadSegment(res, 'jobId')
          const job = jobs.get(jobId)
          if (!job) { res.statusCode = 404; res.end('{"error":"job not found"}'); return }
          res.end(JSON.stringify(job))
          return
        }

        // DELETE /api/run-algorithms/cancel/:jobId
        if (req.method === 'DELETE' && req.url?.startsWith('/api/run-algorithms/cancel/')) {
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Content-Type', 'application/json')
          const jobId = decodeSegment(req.url.slice('/api/run-algorithms/cancel/'.length), 'jobId')
          if (!jobId) return send400BadSegment(res, 'jobId')
          const job = jobs.get(jobId)
          if (!job) { res.statusCode = 404; res.end('{"error":"job not found"}'); return }
          job.killed = true
          job.status = 'cancelled'
          job.finishedAt = Date.now()
          job.logs += '\n[cancelled by user]\n'
          if (job.currentProc) { try { job.currentProc.kill('SIGTERM') } catch { /* ignore */ } }
          res.end(JSON.stringify({ ok: true }))
          return
        }

        // POST /api/run-algorithms/:slug
        if (req.method !== 'POST' || !req.url?.startsWith('/api/run-algorithms/')) return next()
        const rawSlug = req.url.slice('/api/run-algorithms/'.length)
        if (!rawSlug || rawSlug.startsWith('status/') || rawSlug.startsWith('cancel/')) return next()
        const slug = decodeSegment(rawSlug)
        if (!slug) return send400BadSegment(res, 'slug')

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        // Algorithm runs write into data/algorithm-outputs/analysis/<slug>/ and
        // can burn minutes of CPU per song — require team membership. Rate
        // limiting + per-user concurrency cap are tracked separately. The
        // annotatorId is reused below to authorize the folded-in custom runs.
        const { isOnTeam, annotatorId } = isOnTeamForReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)
        if (!isOnTeam) return send403NotOnTeam(res)

        const audioPath = findAudio(slug)
        if (!audioPath) { res.statusCode = 404; res.end('{"error":"song not found"}'); return }

        if (rejectIfBodyTooLarge(req, res, MAX_OPTIONS_BODY)) return
        // Parse JSON body for options
        const bodyStr = await new Promise<string>((resolve) => {
          let buf = ''
          req.on('data', (chunk: Buffer) => { buf += chunk.toString() })
          req.on('end', () => resolve(buf))
        })
        let demucsModel = 'htdemucs'
        // algorithms: array of ids like 'msaf-sf', 'msaf-foote', 'allin1', 'allin1-fold0'...'allin1-fold7'
        let algorithms: string[] = [
          'msaf-sf', 'msaf-foote', 'msaf-cnmf', 'msaf-olda', 'allin1',
        ]
        // Custom detector names (no 'custom:' prefix) the frontend wants folded
        // into this same job instead of running on its own track.
        let customDetectors: string[] = []
        // ISO 639-1 language code for Whisper (empty = auto-detect).
        let lyricsLanguage = ''
        // Algorithm IDs to force-rerun even when a fresh cache file exists.
        let forceAlgos: string[] = []
        // Whose beats MSAF / ruptures / LoCoMotif cut their features at: the
        // song's grid ('user', the default) or their own tracked beats ('auto').
        let grid: AlgoGrid = 'user'
        try {
          const parsed = JSON.parse(bodyStr)
          if (parsed.demucsModel) demucsModel = parsed.demucsModel
          if (Array.isArray(parsed.algorithms)) algorithms = parsed.algorithms
          if (Array.isArray(parsed.customDetectors)) {
            customDetectors = parsed.customDetectors.filter((n: unknown): n is string => typeof n === 'string')
          }
          if (typeof parsed.lyricsLanguage === 'string') lyricsLanguage = parsed.lyricsLanguage
          if (parsed.grid === 'auto') grid = 'auto'
          if (Array.isArray(parsed.forceAlgos)) {
            forceAlgos = parsed.forceAlgos.filter((n: unknown): n is string => typeof n === 'string')
          }
        } catch { /* no body / invalid JSON → use defaults */ }

        // Returns true when an algo should be (re)run despite a fresh cache.
        const isForced = (id: string) =>
          forceAlgos.includes(id) || forceAlgos.includes(splitStemId(id).algo)

        const analysisDir = path.join(ANALYSIS_DIR, slug)
        const exists = (filename: string) => fs.existsSync(path.join(analysisDir, filename))
        // A grid-cut algorithm's saved result is "done" only on the grid asked
        // for. Results from before the choice carry no `grid`: all were 'auto'.
        const onGrid = (filepath: string): boolean => {
          try {
            const parsed = JSON.parse(fs.readFileSync(filepath, 'utf-8'))
            return (parsed?.grid === 'user' ? 'user' : 'auto') === grid
          } catch { return false }
        }

        // Determine which MSAF algorithms are requested and not yet done
        const msafRequested = ['sf', 'foote', 'cnmf', 'olda']
          .filter((a) => algorithms.includes(`msaf-${a}`)
            && (!exists(`${a}.json`) || !onGrid(path.join(analysisDir, `${a}.json`)) || isForced(`msaf-${a}`)))

        // Determine which All-In-One models are requested and not yet done
        const allin1Requested = algorithms.filter((a) => {
          if (a !== 'allin1' && !a.startsWith('allin1-fold')) return false
          const filename = a === 'allin1' ? 'allin1.json' : `${a}.json`
          return !exists(filename) || isForced(a)
        })

        // Ruptures CPD variants requested (id form: 'ruptures-<suffix>'), filter to missing.
        const rupturesRequested = algorithms
          .filter((a) => a.startsWith('ruptures-'))
          .map((a) => a.slice('ruptures-'.length))
          .filter((suffix) => !exists(`ruptures-${suffix}.json`)
            || !onGrid(path.join(analysisDir, `ruptures-${suffix}.json`)) || isForced(`ruptures-${suffix}`))

        // Experimental sidecars write their result to disk even when the
        // detector reports `ok: false` (missing weights, missing deps,
        // decode failure) — so a plain file-exists check would lock the
        // row into "cached" state after the first failed attempt and
        // "Run missing" would silently do nothing on retry. Re-run when
        // the file is absent OR contains `ok: false`.
        const isFreshCache = (filepath: string): boolean => {
          if (!fs.existsSync(filepath)) return false
          try {
            const raw = fs.readFileSync(filepath, 'utf-8')
            const parsed = JSON.parse(raw)
            return !(parsed && typeof parsed === 'object' && parsed.ok === false)
          } catch {
            // Unreadable / corrupt cache: treat as missing so the next run
            // overwrites it.
            return false
          }
        }

        // SPAN-family detectors live in their own cache (data/algorithm-outputs/
        // span/<slug>/<algo>.json), not the analysis dir.
        const SPAN_IDS = ['silero-vad', 'jdcnet-voicing']
        const spanDir = path.join(DATA_DIRS.span, slug)
        const spanRequested = algorithms
          .filter((a) => SPAN_IDS.includes(splitStemId(a).algo))
          .filter((a) => !isFreshCache(path.join(spanDir, `${a}.json`)) || isForced(a))

        // PANNs (separate sidecar, same SPAN output kind).
        const PANNS_IDS = ['panns-cnn14']
        const pannsRequested = algorithms
          .filter((a) => PANNS_IDS.includes(splitStemId(a).algo))
          .filter((a) => !isFreshCache(path.join(DATA_DIRS.panns, slug, `${a}.json`)) || isForced(a))

        // CUE-family note-onset detector (basic-pitch).
        const PITCH_IDS = ['basic-pitch']
        const pitchRequested = algorithms
          .filter((a) => PITCH_IDS.includes(splitStemId(a).algo))
          .filter((a) => !isFreshCache(path.join(DATA_DIRS.pitch, slug, `${a}.json`)) || isForced(a))

        // CUE-extras trio (librosa key / autochord / librosa onsets).
        const CUE_EXTRAS_IDS = ['librosa-key', 'autochord-chords', 'librosa-onsets']
        const cueExtrasRequested = algorithms
          .filter((a) => CUE_EXTRAS_IDS.includes(splitStemId(a).algo))
          .filter((a) => !isFreshCache(path.join(DATA_DIRS.cueExtras, slug, `${a}.json`)) || isForced(a))

        // HPSS percussive (SPAN family, separate sidecar).
        const PERCUSSIVE_IDS = ['hpss-percussive']
        const percussiveRequested = algorithms
          .filter((a) => PERCUSSIVE_IDS.includes(splitStemId(a).algo))
          .filter((a) => !isFreshCache(path.join(DATA_DIRS.percussive, slug, `${a}.json`)) || isForced(a))

        // Whisper transcription + CTC forced alignment. ctc-forced-aligner
        // needs the per-song reference text (read below and passed as `text`);
        // the two Whispers ignore it.
        const LYRICS_IDS = ['whisper-base', 'ivrit', 'ctc-forced-aligner']
        const lyricsRequested = algorithms
          .filter((a) => LYRICS_IDS.includes(splitStemId(a).algo))
          .filter((a) => !isFreshCache(path.join(DATA_DIRS.lyrics, slug, `${a}.json`)) || isForced(a))

        // LoCoMotif PATTERN family.
        const PATTERN_IDS = ['locomotif']
        const patternRequested = algorithms
          .filter((a) => PATTERN_IDS.includes(splitStemId(a).algo))
          .filter((a) => {
            const f = path.join(DATA_DIRS.pattern, slug, `${a}.json`)
            return !isFreshCache(f) || !onGrid(f) || isForced(a)
          })

        // Count what the user asked for per family so we can report cached
        // vs newly-run vs failed honestly (e.g. "1 cached, 4 failed" instead
        // of a uniformly green pill bar that hides server outages).
        const msafSelectedCount = ['sf', 'foote', 'cnmf', 'olda']
          .filter((a) => algorithms.includes(`msaf-${a}`)).length
        const allin1SelectedCount = algorithms
          .filter((a) => a === 'allin1' || a.startsWith('allin1-fold')).length
        const rupturesSelectedCount = algorithms
          .filter((a) => a.startsWith('ruptures-')).length
        const spanSelectedCount = algorithms.filter((a) => SPAN_IDS.includes(splitStemId(a).algo)).length

        const jobId = `${++jobCounter}-${Date.now()}`
        const job = makeJob()
        jobs.set(jobId, job)
        res.end(JSON.stringify({ jobId }))

        ;(async () => {
          try {
            job.logs += `\n══ Run algorithms · ${slug} · ${algorithms.length} selected ══\n`
            // Said in every grid-cut family's heading, so the log and the run
            // report both name the beats each result was cut at.
            const onWhichGrid = grid === 'user' ? 'on my grid' : 'on automatic grid'
            if (msafSelectedCount > 0) {
              const cached = msafSelectedCount - msafRequested.length
              const section: SectionResult = {
                label: msafRequested.length > 0
                  ? `MSAF (${msafRequested.length} algorithm${msafRequested.length === 1 ? '' : 's'}) · ${onWhichGrid}`
                  : `MSAF · ${onWhichGrid}`,
                total: msafRequested.length,
                ok: 0, failed: 0, cached,
              }
              job.sections.push(section)
              if (msafRequested.length > 0) {
                job.logs += `\n▶ ${section.label}\n`
                for (const algo of msafRequested) {
                  if (job.killed) break
                  const result = await runMsafOne(job, slug, algo, isForced(`msaf-${algo}`), grid)
                  if (result.ok) section.ok++
                  else recordFailure(section, `msaf-${algo}`, result.error)
                }
              } else {
                job.logs += `\n▶ MSAF · ${onWhichGrid}\n  (all selected MSAF algorithms already cached on this grid)\n`
              }
            }

            if (allin1SelectedCount > 0) {
              const cached = allin1SelectedCount - allin1Requested.length
              const section: SectionResult = {
                label: allin1Requested.length > 0
                  ? `All-In-One (${allin1Requested.length} model${allin1Requested.length === 1 ? '' : 's'})`
                  : 'All-In-One',
                total: allin1Requested.length,
                ok: 0, failed: 0, cached,
              }
              job.sections.push(section)
              if (allin1Requested.length > 0) {
                job.logs += `\n▶ ${section.label}\n`
                for (const algoId of allin1Requested) {
                  if (job.killed) break
                  const harmonixModel = algoId === 'allin1' ? 'harmonix-all'
                    : `harmonix-${algoId.replace('allin1-', '')}`
                  const result = await runStep(job, 'python',
                    ['tools/run_allin1.py', audioPath, '--save',
                     '--model', harmonixModel, '--demucs-model', demucsModel])
                  logResult(job, algoId, result)
                  if (result.ok) section.ok++
                  else recordFailure(section, algoId, result.error)
                }
              } else {
                job.logs += '\n▶ All-In-One\n  (all selected All-In-One models already cached)\n'
              }
            }

            if (rupturesSelectedCount > 0) {
              const cached = rupturesSelectedCount - rupturesRequested.length
              const section: SectionResult = {
                label: rupturesRequested.length > 0
                  ? `Ruptures CPD (${rupturesRequested.length} variant${rupturesRequested.length === 1 ? '' : 's'}) · ${onWhichGrid}`
                  : `Ruptures CPD · ${onWhichGrid}`,
                total: rupturesRequested.length,
                ok: 0, failed: 0, cached,
              }
              job.sections.push(section)
              if (rupturesRequested.length > 0) {
                job.logs += `\n▶ ${section.label}\n`
                for (const suffix of rupturesRequested) {
                  if (job.killed) break
                  const result = await runRupturesOne(job, slug, suffix, isForced(`ruptures-${suffix}`), grid)
                  if (result.ok) section.ok++
                  else recordFailure(section, `ruptures-${suffix}`, result.error)
                }
              } else {
                job.logs += `\n▶ Ruptures CPD · ${onWhichGrid}\n  (all selected variants already cached on this grid)\n`
              }
            }

            if (spanSelectedCount > 0) {
              const cached = spanSelectedCount - spanRequested.length
              const section: SectionResult = {
                label: spanRequested.length > 0
                  ? `SPAN family (${spanRequested.length} detector${spanRequested.length === 1 ? '' : 's'})`
                  : 'SPAN family',
                total: spanRequested.length,
                ok: 0, failed: 0, cached,
              }
              job.sections.push(section)
              if (spanRequested.length > 0) {
                job.logs += `\n▶ ${section.label}\n`
                for (const algo of spanRequested) {
                  if (job.killed) break
                  const result = await runSpanOne(job, slug, algo, isForced(algo))
                  if (result.ok) section.ok++
                  else recordFailure(section, algo, result.error)
                }
              } else {
                job.logs += '\n▶ SPAN family\n  (all selected detectors already cached)\n'
              }
            }

            // Generic runner for the three trailing experimental families
            // (PANNs / LOOP / pitch). Each follows the same pattern as the
            // SPAN block above: count, log header, dispatch via the shared
            // `runExperimentalOne` helper, accumulate ok/failed counts.
            const runFamilyBlock = async (
              label: string, ids: string[], host: string, port: number,
              apiPath: string, serviceName: string, requested: string[],
              extraBody?: Record<string, unknown>,
            ) => {
              const selectedCount = algorithms.filter((a) => ids.includes(splitStemId(a).algo)).length
              if (selectedCount === 0) return
              const cached = selectedCount - requested.length
              const section: SectionResult = {
                label: requested.length > 0
                  ? `${label} (${requested.length} detector${requested.length === 1 ? '' : 's'})`
                  : label,
                total: requested.length, ok: 0, failed: 0, cached,
              }
              job.sections.push(section)
              if (requested.length === 0) {
                job.logs += `\n▶ ${label}\n  (all selected detectors already cached)\n`
                return
              }
              job.logs += `\n▶ ${section.label}\n`
              for (const algo of requested) {
                if (job.killed) break
                const result = await runExperimentalOne(
                  job, slug, algo, host, port, apiPath, serviceName, label.split(' · ')[0], extraBody,
                )
                if (result.ok) section.ok++
                else recordFailure(section, algo, result.error)
              }
            }

            await runFamilyBlock(
              'PANNs (SPAN)', PANNS_IDS, PANNS_HOST, 8013,
              '/api/panns/detect', 'panns', pannsRequested,
            )
            await runFamilyBlock(
              'basic-pitch (CUE)', PITCH_IDS, PITCH_HOST, 8011,
              '/api/pitch/detect', 'pitch', pitchRequested,
            )
            await runFamilyBlock(
              'CUE extras', CUE_EXTRAS_IDS, CUE_EXTRAS_HOST, 8014,
              '/api/cue-extras/detect', 'cue-extras', cueExtrasRequested,
            )
            await runFamilyBlock(
              'HPSS percussive (SPAN)', PERCUSSIVE_IDS, PERCUSSIVE_HOST, 8015,
              '/api/percussive/detect', 'percussive', percussiveRequested,
            )
            // ctc-forced-aligner aligns against the per-song reference text
            // (saved by the Lyrics text panel). Read it once and forward as
            // `text`; whisper-base ignores it. Without a transcript the
            // sidecar returns its own "no reference lyrics text" error.
            let lyricsRefText = ''
            try {
              const refPath = path.join(DATA_DIRS.lyricsText, `${slug}.txt`)
              if (fs.existsSync(refPath)) lyricsRefText = fs.readFileSync(refPath, 'utf-8')
            } catch { /* leave empty — sidecar reports the missing-text error */ }
            const lyricsExtra: Record<string, unknown> = {}
            if (lyricsRefText.trim()) lyricsExtra.text = lyricsRefText
            if (lyricsLanguage) lyricsExtra.language = lyricsLanguage
            await runFamilyBlock(
              'LYRICS family', LYRICS_IDS, LYRICS_HOST, 8016,
              '/api/lyrics/detect', 'lyrics', lyricsRequested,
              Object.keys(lyricsExtra).length ? lyricsExtra : undefined,
            )
            await runFamilyBlock(
              `PATTERN family · ${onWhichGrid}`, PATTERN_IDS, PATTERN_HOST, 8017,
              '/api/pattern/detect', 'pattern', patternRequested, { grid },
            )

            // Custom detectors — folded into the same job so they share one
            // report, one log, one terminal mirror with the built-ins. Cached
            // accounting mirrors the sidecars: skip detectors whose envelope is
            // already on disk under data/algorithm-outputs/custom/<name>/.
            if (customDetectors.length > 0) {
              const safeSlug = slug.replace(/\//g, '_')
              // Custom envelopes report trouble via `fatal`, not `ok:false`, so
              // isFreshCache would mis-read a failed run as cached. Re-run when
              // the envelope is absent OR fatal — same rule the Custom section's
              // "missing" filter uses, so the two never disagree.
              const customIsFresh = (filepath: string): boolean => {
                if (!fs.existsSync(filepath)) return false
                try {
                  const parsed = JSON.parse(fs.readFileSync(filepath, 'utf-8'))
                  return !(parsed && typeof parsed === 'object' && parsed.fatal)
                } catch {
                  return false
                }
              }
              // The kit split first: a run that reads drums records the kit
              // it read and goes out of date when the kit is split after it.
              // Mirrors kitFirst in src/types/customScript.ts.
              const customRequested = [
                ...customDetectors.filter((name) => name === 'drum_kit_split'),
                ...customDetectors.filter((name) => name !== 'drum_kit_split'),
              ].filter(
                (name) => !customIsFresh(path.join(DATA_DIRS.customResults, name, `${safeSlug}.json`))
                  || isForced(`custom:${name}`),
              )
              const cached = customDetectors.length - customRequested.length
              const section: SectionResult = {
                label: customRequested.length > 0
                  ? `Custom (${customRequested.length} detector${customRequested.length === 1 ? '' : 's'})`
                  : 'Custom',
                total: customRequested.length, ok: 0, failed: 0, cached,
              }
              job.sections.push(section)
              if (customRequested.length > 0) {
                job.logs += `\n▶ ${section.label}\n`
                for (const name of customRequested) {
                  if (job.killed) break
                  const result = await runCustomOne(job, slug, name, annotatorId, isForced(`custom:${name}`))
                  if (result.ok) section.ok++
                  else recordFailure(section, `custom:${name}`, result.error)
                }
              } else {
                job.logs += '\n▶ Custom\n  (all selected detectors already cached)\n'
              }
            }

            if (!job.killed) {
              const totalOk = job.sections.reduce((s, x) => s + x.ok, 0)
              const totalFailed = job.sections.reduce((s, x) => s + x.failed, 0)
              const totalCached = job.sections.reduce((s, x) => s + x.cached, 0)
              if (totalFailed === 0) job.status = 'done'
              else if (totalOk === 0 && totalCached === 0) job.status = 'error'
              else job.status = 'partial'
              const elapsed = ((Date.now() - job.startedAt) / 1000).toFixed(1)
              job.logs += `\n══ done in ${elapsed}s — ${totalOk} ran, ${totalCached} cached, ${totalFailed} failed ══\n`
            }
          } catch (err) {
            if (!job.killed) { job.status = 'error'; job.logs += String(err) }
          }
          if (!job.finishedAt) job.finishedAt = Date.now()
        })()
      })
    },
  }
}

// Proxy /api/run-demucs/* → stems daemon on :8006. The web container is
// node-only and can't spawn python locally, so we forward to the stems
// sidecar which wraps demucs_separator over HTTP.
//
// Endpoints (request/response shape unchanged from the previous spawn-based
// implementation; the frontend doesn't need to know it's now a proxy):
//   POST   /api/run-demucs/:slug         body { force?, model? } → { jobId, model }
//     model: '6s' (htdemucs_6s — vocals/drums/bass/other/guitar/piano, default)
//            or '4s' (htdemucs — vocals/drums/bass/other, faster)
//   GET    /api/run-demucs/status/:jobId                 → { status, logs, startedAt, finishedAt? }
//   DELETE /api/run-demucs/cancel/:jobId                 → { ok }
//
// In dev outside docker, STEMS_HOST defaults to 127.0.0.1 so the developer
// can launch the daemon manually (`python tools/python/stems_server.py`).
// We auto-spawn it on first request — same lazy-start pattern as the BPM
// proxy — so `npm run dev` keeps working without an extra terminal.
function serveRunDemucs(): Plugin {
  const repoRoot = path.resolve(__dirname, '..')
  const serverScript = path.join(repoRoot, 'tools', 'python', 'stems_server.py')
  const autoSpawnEnabled = STEMS_HOST === '127.0.0.1' || STEMS_HOST === 'localhost'
  let stemsProc: ReturnType<typeof spawn> | null = null

  function spawnDaemonIfNeeded(): void {
    if (!autoSpawnEnabled) return
    if (stemsProc && stemsProc.exitCode === null) return
    if (!fs.existsSync(serverScript)) {
      console.warn('[stems] tools/python/stems_server.py not found — auto-start skipped')
      return
    }
    try {
      const proc = spawn('python3', [serverScript], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] })
      stemsProc = proc
      const log = (data: Buffer) => process.stderr.write(`[stems] ${data.toString()}`)
      proc.stdout?.on('data', log)
      proc.stderr?.on('data', log)
      proc.on('exit', (code) => {
        if (code !== 0 && code !== null) console.warn(`[stems] daemon exited with code ${code}`)
        stemsProc = null
      })
      const stop = () => { try { if (stemsProc?.exitCode === null) stemsProc.kill('SIGTERM') } catch { /* ignore */ } }
      process.once('exit', stop)
      process.once('SIGINT', () => { stop(); process.exit(130) })
      process.once('SIGTERM', stop)
    } catch (err) {
      console.warn('[stems] failed to spawn daemon:', (err as Error).message)
    }
  }

  function proxy(
    req: import('http').IncomingMessage,
    res: import('http').ServerResponse,
    upstreamPath: string,
    body: Buffer,
  ): void {
    const options: http.RequestOptions = {
      hostname: STEMS_HOST,
      port: STEMS_PORT,
      path: upstreamPath,
      method: req.method,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
      },
    }
    const upstream = http.request(options, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      })
      upRes.pipe(res)
    })
    upstream.on('error', () => {
      // Daemon may still be booting (cold demucs import ~10-20s) — re-arm the
      // auto-spawn so a slow first request doesn't permanently fail.
      spawnDaemonIfNeeded()
      res.statusCode = 503
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        error: 'Stems daemon unavailable (still loading demucs?).',
        hint: autoSpawnEnabled
          ? 'Retry in a few seconds, or start manually: python tools/python/stems_server.py'
          : 'Check that the `stems` service is running.',
      }))
    })
    if (body.length) upstream.write(body)
    upstream.end()
  }

  return {
    name: 'run-demucs',
    configureServer(server) {
      // Warm the daemon at startup in dev so the first /separate doesn't pay
      // the demucs cold-import penalty.
      if (autoSpawnEnabled) {
        const probe = http.request(
          { hostname: STEMS_HOST, port: STEMS_PORT, path: '/api/stems/health', method: 'GET', timeout: 500 },
          (resp) => { resp.resume(); if (resp.statusCode !== 200) spawnDaemonIfNeeded() },
        )
        probe.on('error', () => spawnDaemonIfNeeded())
        probe.on('timeout', () => { probe.destroy(); spawnDaemonIfNeeded() })
        probe.end()
      }

      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/run-demucs')) return next()

        if (req.method === 'GET' && req.url.startsWith('/api/run-demucs/status/')) {
          const jobId = decodeSegment(req.url.slice('/api/run-demucs/status/'.length), 'jobId')
          if (!jobId) return send400BadSegment(res, 'jobId')
          proxy(req, res, `/api/stems/status/${encodeURIComponent(jobId)}`, Buffer.alloc(0))
          return
        }

        if (req.method === 'DELETE' && req.url.startsWith('/api/run-demucs/cancel/')) {
          const jobId = decodeSegment(req.url.slice('/api/run-demucs/cancel/'.length), 'jobId')
          if (!jobId) return send400BadSegment(res, 'jobId')
          proxy(req, res, `/api/stems/cancel/${encodeURIComponent(jobId)}`, Buffer.alloc(0))
          return
        }

        // Hard kill: SIGKILL the demucs subprocess immediately. Used to
        // escalate when a soft cancel doesn't land within a few seconds.
        if (req.method === 'DELETE' && req.url.startsWith('/api/run-demucs/kill/')) {
          const jobId = decodeSegment(req.url.slice('/api/run-demucs/kill/'.length), 'jobId')
          if (!jobId) return send400BadSegment(res, 'jobId')
          proxy(req, res, `/api/stems/kill/${encodeURIComponent(jobId)}`, Buffer.alloc(0))
          return
        }

        if (req.method !== 'POST') return next()
        const rawSlug = req.url.slice('/api/run-demucs/'.length)
        if (!rawSlug || rawSlug.startsWith('status/') || rawSlug.startsWith('cancel/') || rawSlug.startsWith('kill/')) return next()
        const slug = decodeSegment(rawSlug)
        if (!slug) return send400BadSegment(res, 'slug')

        // Demucs separation is GPU-heavy on the prod VM — team gate.
        {
          const { isOnTeam, annotatorId } = isOnTeamForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!isOnTeam) return send403NotOnTeam(res)
        }

        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
          let force = false
          // Source count. Only the two tokens the stems daemon knows are
          // forwarded — anything else falls back to the 6-stem default rather
          // than travelling to a job that would reject it 20 seconds later.
          let model: '6s' | '4s' = '6s'
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString() || '{}')
            if (parsed.force === true) force = true
            if (parsed.model === '4s' || parsed.model === '6s') model = parsed.model
          } catch { /* default */ }
          const body = Buffer.from(JSON.stringify({ slug, force, model }))
          proxy(req, res, '/api/stems/separate', body)
        })
      })
    },
  }
}

// Persist annotation time per song by embedding a `time_spent_seconds` field
// directly in each annotation JSON (annotation-layers, auto-guess-annotations).
// The time stays co-located with the annotation it describes.
//
// `boundaries` is the clock for the layers document as a whole — boundaries
// are layers like any other kind now, and the document is one file, so there
// is one number covering everything stored in it.
//
// GET  /api/annotation-times/:slug → { slug, perType: { boundaries, autoGuess } }
// POST /api/annotation-times/:slug body { perType: {...} } — writes the values
//   into each annotation file. A minimal stub is created only when the value is
//   non-zero and no annotation file exists.
function serveAnnotationTimes(): Plugin {
  const layersDir      = DATA_DIRS.annotationLayers
  const autoGuessDir = DATA_DIRS.autoGuessAnnotations

  type PerType = { boundaries: number; autoGuess: number }

  const readEmbedded = (filePath: string): number => {
    if (!fs.existsSync(filePath)) return 0
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
      const v = Number(data?.time_spent_seconds)
      return Number.isFinite(v) && v > 0 ? Math.round(v) : 0
    } catch { return 0 }
  }

  const writeEmbedded = (
    filePath: string,
    slug: string,
    dirPath: string,
    seconds: number,
    stub: Record<string, unknown>,
  ) => {
    const value = Math.max(0, Math.round(seconds))
    if (fs.existsSync(filePath)) {
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
        const hasField = typeof data?.time_spent_seconds === 'number'
        // Don't pollute an annotation file with `time_spent_seconds: 0` when it
        // never had one — only update if there's a value to record or a field
        // already exists to keep in sync.
        if (value === 0 && !hasField) return
        fs.writeFileSync(
          filePath,
          JSON.stringify({ ...data, time_spent_seconds: value }, null, 2),
          'utf-8',
        )
        return
      } catch { /* fall through to stub */ }
    }
    if (value > 0) {
      if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true })
      fs.writeFileSync(
        filePath,
        JSON.stringify({ ...stub, song: slug, time_spent_seconds: value }, null, 2),
        'utf-8',
      )
    }
  }

  // A stub must still be a VALID document of its kind — a layers file with no
  // `layers` array reads as absent everywhere (loadLayers, the status listing),
  // which would silently drop the clock on the next save.
  const LAYERS_STUB = { layers: [], statusByType: {} }

  return {
    name: 'annotation-times',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/annotation-times')) return next()

        const suffix = req.url.slice('/api/annotation-times'.length)
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        const annotatorId = readAnnotatorIdFromReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)

        const match = suffix.match(/^\/([^/]+)$/)
        if (!match) return next()
        const slug = decodeSegment(match[1])
        if (!slug) return send400BadSegment(res, 'slug')

        const layersPath      = ownAnnotationPath(layersDir,      annotatorId, slug)
        const autoGuessPath = ownAnnotationPath(autoGuessDir, annotatorId, slug)

        if (req.method === 'GET') {
          const perType: PerType = {
            boundaries: readEmbedded(layersPath),
            autoGuess:  readEmbedded(autoGuessPath),
          }
          res.end(JSON.stringify({ slug, perType }))
          return
        }

        if (req.method === 'POST') {
          if (rejectIfBodyTooLarge(req, res, MAX_JSON_BODY)) return
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            try {
              const incoming = JSON.parse(body)
              const perType: PerType = {
                boundaries: Math.max(0, Math.round(Number(incoming?.perType?.boundaries) || 0)),
                autoGuess:  Math.max(0, Math.round(Number(incoming?.perType?.autoGuess)  || 0)),
              }
              writeEmbedded(layersPath,    slug, path.dirname(layersPath),    perType.boundaries, LAYERS_STUB)
              writeEmbedded(autoGuessPath, slug, path.dirname(autoGuessPath), perType.autoGuess,  {})
              res.end('{"ok":true}')
            } catch {
              res.statusCode = 400
              res.end('{"error":"invalid json"}')
            }
          })
          return
        }

        next()
      })
    },
  }
}

// Bulk-export auto-guess annotations. Used by the "Download all" menu so a
// single fetch returns every Auto-Guess annotation as one JSON bundle, rather
// than the client doing N separate fetches. Boundaries are layers now and ship
// inside the layers bundle at /api/bulk-annotation-layers.
//
// GET /api/bulk-annotations/auto-guess  → { exported_at, type, count, annotations: { slug: ann } }
function serveBulkAnnotations(): Plugin {
  const autoGuessDir = DATA_DIRS.autoGuessAnnotations

  /** Read every annotation file owned by `annotatorId`. */
  function readAllVisible(baseDir: string, annotatorId: string): Record<string, unknown> {
    const files = listOwnAnnotationFiles(baseDir, annotatorId)
    const out: Record<string, unknown> = {}
    for (const [slug, filePath] of Object.entries(files)) {
      try { out[slug] = JSON.parse(fs.readFileSync(filePath, 'utf-8')) }
      catch { /* skip unreadable */ }
    }
    return out
  }

  /** Read across all annotator subdirs: returns slug → annotatorId → annotation. */
  function readAllAnnotators(baseDir: string): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {}
    for (const ann of listAnnotatorDirs(baseDir)) {
      const annDir = path.join(baseDir, ann)
      for (const f of fs.readdirSync(annDir)) {
        if (!f.endsWith('.json')) continue
        const slug = f.slice(0, -5)
        try {
          const data = JSON.parse(fs.readFileSync(path.join(annDir, f), 'utf-8'))
          if (!out[slug]) out[slug] = {}
          out[slug][ann] = data
        } catch { /* skip */ }
      }
    }
    return out
  }

  return {
    name: 'bulk-annotations',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' || !req.url?.startsWith('/api/bulk-annotations/')) return next()

        const url = new URL(req.url, 'http://localhost')
        const kind = url.pathname.slice('/api/bulk-annotations/'.length)
        const scope = url.searchParams.get('scope') ?? 'mine' // 'mine' | 'all'
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        const exported_at = new Date().toISOString()

        // scope=mine requires an annotator header; scope=all is admin- or
        // researcher-only (research / cross-annotator export — exposes
        // every annotator's work).
        let annotatorId: string | null = null
        if (scope === 'all') {
          const info = isResearcherOrAdminForReq(req)
          if (!info.annotatorId) return send401MissingAnnotator(res)
          if (!info.ok) return send403NotAdmin(res)
          annotatorId = info.annotatorId
        } else {
          annotatorId = readAnnotatorIdFromReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
        }

        if (kind === 'auto-guess') {
          const dir = autoGuessDir
          if (scope === 'all') {
            const byAnnotator = readAllAnnotators(dir)
            const slugs = Object.keys(byAnnotator).length
            res.end(JSON.stringify({
              exported_at, type: kind, scope: 'all', count: slugs, annotations: byAnnotator,
            }, null, 2))
          } else {
            const annotations = readAllVisible(dir, annotatorId!)
            res.end(JSON.stringify({
              exported_at, type: kind, scope: 'mine', annotator: annotatorId,
              count: Object.keys(annotations).length, annotations,
            }, null, 2))
          }
          return
        }

        res.statusCode = 404
        res.end('{"error":"unknown bulk type"}')
      })
    },
  }
}

// Cross-annotator bulk read for the user-layer documents (cues/spans/loops/
// patterns live together in one document per (annotator, song)).
//
// GET /api/bulk-annotation-layers?scope=all
//   → { exported_at, scope:'all', count, annotations: { slug: { annotatorId: doc } } }
//     Researcher/admin only — exposes every annotator's user layers.
//
// Exists so the Export Manager can build a {song}/{type}/{annotator}/{layer}.<ext>
// corpus zip without N+1 fetches. The in-process /api/annotation-layers/:slug
// endpoint (serveAnnotationLayers) is still the canonical per-song fetch for
// the current annotator.
function serveLayersBulk(): Plugin {
  const layersDir = DATA_DIRS.annotationLayers

  function readAllAnnotators(): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {}
    if (!fs.existsSync(layersDir)) return out
    for (const ann of listAnnotatorDirs(layersDir)) {
      const annDir = path.join(layersDir, ann)
      for (const f of fs.readdirSync(annDir)) {
        if (!f.endsWith('.json')) continue
        const slug = f.slice(0, -5)
        try {
          const data = JSON.parse(fs.readFileSync(path.join(annDir, f), 'utf-8'))
          if (!out[slug]) out[slug] = {}
          out[slug][ann] = data
        } catch { /* skip */ }
      }
    }
    return out
  }

  return {
    name: 'bulk-annotation-layers',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' || !req.url) return next()
        const url = new URL(req.url, 'http://localhost')
        if (url.pathname !== '/api/bulk-annotation-layers') return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        const scope = url.searchParams.get('scope') ?? 'mine'
        if (scope !== 'all') {
          res.statusCode = 400
          res.end('{"error":"only scope=all is supported here; use /api/annotation-layers/:slug for scope=mine"}')
          return
        }
        const info = isResearcherOrAdminForReq(req)
        if (!info.annotatorId) return send401MissingAnnotator(res)
        if (!info.ok) return send403NotAdmin(res)

        const byAnnotator = readAllAnnotators()
        res.end(JSON.stringify({
          exported_at: new Date().toISOString(),
          scope: 'all',
          count: Object.keys(byAnnotator).length,
          annotations: byAnnotator,
        }, null, 2))
      })
    },
  }
}

// Serve and persist user-created annotation layers at /api/annotation-layers.
// One document per song per annotator holds ALL layer types (boundaries, cues,
// spans, loops, patterns, riff-patterns, lyrics). Served IN-PROCESS so annotation storage never
// depends on the custom-detector sidecar — same model as serveManualAnnotations.
// GET    /api/annotation-layers          → [{ slug, layers: {<type>: {count, status}} }]
// GET    /api/annotation-layers/:slug    → the full layers doc (200 + null if absent)
// POST   /api/annotation-layers/:slug    → write the full doc
// DELETE /api/annotation-layers/:slug    → delete the doc
function serveAnnotationLayers(): Plugin {
  const layersDir = DATA_DIRS.annotationLayers
  if (!fs.existsSync(layersDir)) fs.mkdirSync(layersDir, { recursive: true })

  const LAYER_TYPES = new Set(['boundaries', 'cues', 'spans', 'loops', 'patterns', 'lyrics', 'riff-patterns'])

  // Mirror of list_layer_statuses_for_annotator() in custom_server.py: one
  // summary per slug that has a layers doc on disk for this annotator, with the
  // per-type item count and workflow stage the song-list sidebar needs.
  function summarizeDoc(filePath: string): Record<string, { count: number; status: string }> | null {
    let doc: { layers?: unknown; statusByType?: unknown }
    try { doc = JSON.parse(fs.readFileSync(filePath, 'utf-8')) } catch { return null }
    const layers = Array.isArray(doc?.layers) ? doc.layers : null
    if (!layers) return null
    const statusByType = (doc && typeof doc.statusByType === 'object' && doc.statusByType
      ? doc.statusByType : {}) as Record<string, string>
    const perType: Record<string, { count: number; status: string }> = {}
    for (const layer of layers) {
      if (!layer || typeof layer !== 'object') continue
      const t = (layer as { type?: string }).type ?? ''
      if (!LAYER_TYPES.has(t)) continue
      const items = Array.isArray((layer as { items?: unknown }).items) ? (layer as { items: unknown[] }).items : []
      const entry = perType[t] ?? (perType[t] = { count: 0, status: 'in_progress' })
      entry.count += items.length
    }
    for (const t of Object.keys(perType)) {
      const stage = statusByType[t]
      if (stage === 'in_progress' || stage === 'ready_for_review' || stage === 'reviewed') {
        perType[t].status = stage
      }
    }
    return Object.keys(perType).length > 0 ? perType : null
  }

  function listStatusesForAnnotator(annotatorId: string) {
    const bySlug = new Map<string, Record<string, { count: number; status: string }>>()
    const annDir = path.join(layersDir, annotatorId)
    // A song that stopped being collaborative hands this annotator the newer
    // of the team's version and their own on first read — the sidebar is often
    // that first read, and must not show the old file's counts.
    for (const slug of listUnsharedSlugs()) {
      if (!isSharedSong(slug)) applyUnshareDefault(slug, annotatorId, path.join(annDir, `${slug}.json`), Date.now())
    }
    if (fs.existsSync(annDir)) {
      for (const f of fs.readdirSync(annDir).sort()) {
        if (!f.endsWith('.json')) continue
        const perType = summarizeDoc(path.join(annDir, f))
        if (perType) bySlug.set(f.slice(0, -5), perType)
      }
    }
    // Shared songs have one document for the whole team, so their sidebar
    // status is the team's — not this annotator's own file, which the shared
    // document supersedes (it is kept as history, not read).
    for (const slug of listSharedSlugs()) {
      const perType = summarizeDoc(sharedDocPath(slug))
      if (perType) bySlug.set(slug, perType)
      else bySlug.delete(slug)
    }
    return [...bySlug.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([slug, layers]) => ({ slug, layers }))
  }

  // A save that holds fewer layers or items than the file it replaces keeps
  // that file first, under annotations/layers-replaced/<annotator>/<slug>/.
  // A solo song's file is otherwise overwritten in place with no history (a
  // shared song has its git log), so one bad save — a stale tab, a page that
  // showed a failed load as empty — took every layer with it for good. The
  // newest KEEP_REPLACED per song are kept; deleting the song removes them.
  const replacedDir = path.join(path.dirname(layersDir), 'layers-replaced')
  const KEEP_REPLACED = 20
  function countItems(doc: Record<string, unknown>): { layers: number; items: number } {
    const layers = Array.isArray(doc.layers) ? doc.layers : []
    let items = 0
    for (const l of layers) {
      const its = (l as { items?: unknown } | null)?.items
      if (Array.isArray(its)) items += its.length
    }
    return { layers: layers.length, items }
  }
  function keepIfShrinking(annotatorId: string, slug: string, prev: Record<string, unknown>, next: Record<string, unknown>) {
    const before = countItems(prev)
    const after = countItems(next)
    if (after.layers >= before.layers && after.items >= before.items) return
    try {
      const dir = path.join(replacedDir, annotatorId, slug)
      fs.mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      fs.writeFileSync(path.join(dir, `${stamp}-rev${typeof prev.rev === 'number' ? prev.rev : 0}.json`), JSON.stringify(prev, null, 2))
      const kept = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
      for (const f of kept.slice(0, Math.max(0, kept.length - KEEP_REPLACED))) fs.unlinkSync(path.join(dir, f))
    } catch { /* a failed copy must not block the save */ }
  }

  return {
    name: 'annotation-layers',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/annotation-layers')) return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        const annotatorId = readAnnotatorIdFromReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)

        // Strip the query string before matching the suffix.
        const suffix = req.url.slice('/api/annotation-layers'.length).split('?')[0] // '' | '/' | '/:slug'

        // LIST  GET /api/annotation-layers  or  /api/annotation-layers/
        if (req.method === 'GET' && (suffix === '' || suffix === '/')) {
          res.end(JSON.stringify(listStatusesForAnnotator(annotatorId)))
          return
        }

        const match = suffix.match(/^\/([^/]+)$/)
        if (!match) return next()
        const slug = decodeSegment(match[1])
        if (!slug) return send400BadSegment(res, 'slug')

        // A shared song has ONE document for the whole team, inside its own
        // folder + git repo; a solo song keeps one per annotator. The folder's
        // existence is the switch — see server/sharedAnnotations.ts.
        const shared = isSharedSong(slug)
        const ownPath = shared
          ? sharedDocPath(slug)
          : path.join(layersDir, annotatorId, `${slug}.json`)

        if (req.method === 'GET') {
          if (!shared) applyUnshareDefault(slug, annotatorId, ownPath, Date.now())
          if (fs.existsSync(ownPath)) res.end(fs.readFileSync(ownPath, 'utf-8'))
          // 200 + null body (not 404): "no layers yet for this song" is a
          // normal first-load result, mirroring serveManualAnnotations.
          else res.end('null')
          return
        }

        // Writes to a shared song need the edit lease. A shared song is
        // read-only until someone deliberately takes it — that is the whole
        // point of the lock, and enforcing it here (not just in the UI) is
        // what makes it true rather than advisory.
        if (req.method === 'POST' || req.method === 'DELETE') {
          const denial = shared ? denyIfNotHolder(slug, annotatorId, req) : null
          if (denial) {
            res.statusCode = 409
            res.end(JSON.stringify(denial))
            return
          }
        }

        if (req.method === 'POST') {
          if (rejectIfBodyTooLarge(req, res, MAX_JSON_BODY)) return
          let body = ''
          req.on('data', (chunk: Buffer) => { body += chunk.toString() })
          req.on('end', () => {
            try {
              const data = JSON.parse(body)
              const ownDir = path.dirname(ownPath)
              if (!fs.existsSync(ownDir)) fs.mkdirSync(ownDir, { recursive: true })
              const prev = fs.existsSync(ownPath)
                ? (JSON.parse(fs.readFileSync(ownPath, 'utf-8')) as Record<string, unknown> | null)
                : null
              // The client never sends `time_spent_seconds` — it is written
              // side-band by /api/annotation-times, which embeds it in this
              // same file. A wholesale overwrite would erase the clock.
              if (data.time_spent_seconds === undefined && typeof prev?.time_spent_seconds === 'number') {
                data.time_spent_seconds = prev.time_spent_seconds
              }

              // Optimistic concurrency. Every write bumps `rev`; a client that
              // declares which revision it edited (If-Match) is refused when
              // the document has moved on underneath it. Without this, the
              // whole-document POST means the loser of a race doesn't lose one
              // edit — they lose everything the other writer did since they
              // loaded the song. Two tabs of ONE person hit this too.
              const prevRev = typeof prev?.rev === 'number' ? prev.rev : 0
              const ifMatch = req.headers['if-match']
              if (typeof ifMatch === 'string' && ifMatch !== '*' && Number(ifMatch) !== prevRev) {
                res.statusCode = 409
                res.end(JSON.stringify({ error: 'stale revision', rev: prevRev, current: prev }))
                return
              }
              data.rev = prevRev + 1

              if (!shared && prev) keepIfShrinking(annotatorId, slug, prev, data)
              writeJsonAtomic(ownPath, data)
              if (shared) touchLockEdit(slug, annotatorId, Date.now())
              res.end(JSON.stringify({ ok: true, rev: data.rev }))
            } catch {
              res.statusCode = 400
              res.end('{"error":"invalid json"}')
            }
          })
          return
        }

        if (req.method === 'DELETE') {
          if (fs.existsSync(ownPath)) { fs.unlinkSync(ownPath); res.end('{"ok":true}') }
          else { res.statusCode = 404; res.end('{"ok":false}') }
          return
        }

        next()
      })
    },
  }
}

// ─── Shared-song edit leases ────────────────────────────────────────────────
//
// A shared song is edited by one person at a time, and the hand-off is
// explicit: you take the lock to edit, you give it back when you're done, and
// until you do, everyone else is read-only. Reads are never gated — anyone can
// open, play, inspect and export a shared song at any moment.
//
// The lease is advisory in the security sense (identity is an unsigned
// X-Annotator-Id header) and authoritative in the practical one: the layers
// POST above refuses a write from anyone who is not the holder, so the lock
// cannot be bypassed by a client that simply doesn't render the button.
//
// Nothing is ever auto-released. A lapsed heartbeat marks a lease STALE — it
// does not free it — because a song that silently unlocks itself while someone
// is thinking is exactly the failure the explicit model exists to avoid. Every
// actual transfer is a human decision, made with the holder's name and idle
// time on screen.
//
//   GET    /api/annotation-locks             → every live lease (+ the clock)
//   GET    /api/annotation-locks/:slug       → one lease
//   POST   /api/annotation-locks/:slug       → { action: lock|heartbeat|unlock|takeover }
//
//   GET    /api/annotation-history/:slug     → the song's version log
//   GET    /api/annotation-history/:slug?sha= → one past version's document
//   POST   /api/annotation-history/:slug     → { sha } restore it as a NEW version
//
//   GET    /api/shared-annotations           → which slugs are shared
//   GET    /api/shared-annotations/:slug     → admin: archived team copies
//   POST   /api/shared-annotations/:slug     → admin: make collaborative
//                                              ({ seedFrom } or { restoreArchive })
//   GET    /api/shared-annotations/:slug/after → this annotator's pick after un-sharing
//   POST   /api/shared-annotations/:slug/after → { action: switch|dismiss }
//   DELETE /api/shared-annotations/:slug     → admin: back to per-annotator

/** Display name for a lock holder. Resolved server-side from the annotator's
 *  saved profile because non-admin callers never receive the member roster —
 *  a client-side lookup would show a raw email, or nothing. */
function resolveAnnotatorName(id: string): string {
  try {
    const p = path.join(DATA_DIRS.annotatorProfiles, `${id}.json`)
    const profile = JSON.parse(fs.readFileSync(p, 'utf-8')) as { displayName?: string }
    if (typeof profile.displayName === 'string' && profile.displayName.trim()) {
      return profile.displayName.trim()
    }
  } catch { /* fall through */ }
  return id
}

/** Per-layer-type item counts, recorded in each version's commit message so
 *  `git log` reads as a history of the annotation, not of file bytes. */
function sharedDocCounts(slug: string): Record<string, number> {
  const out: Record<string, number> = {}
  try {
    const doc = JSON.parse(fs.readFileSync(sharedDocPath(slug), 'utf-8')) as {
      layers?: Array<{ type?: string; items?: unknown[] }>
    }
    for (const layer of doc.layers ?? []) {
      const t = layer?.type
      if (!t) continue
      out[t] = (out[t] ?? 0) + (Array.isArray(layer.items) ? layer.items.length : 0)
    }
  } catch { /* no document yet */ }
  return out
}

function sharedDocRev(slug: string): number {
  try {
    const doc = JSON.parse(fs.readFileSync(sharedDocPath(slug), 'utf-8')) as { rev?: number }
    return typeof doc.rev === 'number' ? doc.rev : 0
  } catch { return 0 }
}

/** Snapshot the document as one version. Called on every lease transition;
 *  a no-op when nothing changed since the last one. */
function snapshotShared(slug: string, event: CommitMeta['event'], holder: string, heldSeconds?: number | null, restoredFrom?: string | null): void {
  commitSharedDoc(slug, {
    event,
    holder,
    holderName: resolveAnnotatorName(holder),
    rev: sharedDocRev(slug),
    heldSeconds: heldSeconds ?? null,
    restoredFrom: restoredFrom ?? null,
    counts: sharedDocCounts(slug),
  })
}

/** Which tab is asking. Optional: a client that doesn't send one still works,
 *  it just can't be told apart from its own other tabs. */
function readSessionId(req: http.IncomingMessage): string | null {
  const raw = req.headers['x-session-id']
  const v = (Array.isArray(raw) ? raw[0] : raw ?? '').trim()
  return /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null
}

/** May this request write to shared song `slug`? Returns null when yes, or the
 *  409 payload explaining who is in the way. */
function denyIfNotHolder(
  slug: string,
  annotatorId: string,
  req: http.IncomingMessage,
): { error: string; lock: ReturnType<typeof viewLock> | null } | null {
  const now = Date.now()
  const rec = readLock(slug)
  if (!rec) {
    return { error: 'this song is shared — grab it before saving', lock: null }
  }
  if (rec.holder !== annotatorId) {
    return {
      error: isStale(rec, now)
        ? 'the previous holder left this locked — claim it before saving'
        : 'someone else is editing this song',
      lock: viewLock(rec, now, resolveAnnotatorName),
    }
  }
  const session = readSessionId(req)
  if (session && rec.sessionId && session !== rec.sessionId) {
    return {
      error: 'you have this song open in another tab, which now holds the lock',
      lock: viewLock(rec, now, resolveAnnotatorName),
    }
  }
  return null
}

function serveAnnotationLocks(): Plugin {
  for (const dir of [DATA_DIRS.sharedAnnotations, DATA_DIRS.annotationLocks]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  }
  function readBody(req: http.IncomingMessage, res: http.ServerResponse, done: (v: Record<string, unknown>) => void): void {
    if (rejectIfBodyTooLarge(req, res, MAX_OPTIONS_BODY)) return
    let body = ''
    req.on('data', (c: Buffer) => { body += c.toString() })
    req.on('end', () => {
      try { done(body.trim() ? JSON.parse(body) : {}) }
      catch { res.statusCode = 400; res.end('{"error":"invalid json"}') }
    })
  }

  function lockPayload(slug: string) {
    const rec = readLock(slug)
    const now = Date.now()
    return {
      now: new Date(now).toISOString(),
      slug,
      shared: isSharedSong(slug),
      lock: rec ? viewLock(rec, now, resolveAnnotatorName) : null,
    }
  }

  return {
    name: 'annotation-locks',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? ''
        const isLocks   = url.startsWith('/api/annotation-locks')
        const isHistory = url.startsWith('/api/annotation-history')
        const isShared  = url.startsWith('/api/shared-annotations')
        if (!isLocks && !isHistory && !isShared) return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        const annotatorId = readAnnotatorIdFromReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)

        const [rawPath, queryStr = ''] = url.split('?')
        const prefix = isLocks ? '/api/annotation-locks'
          : isHistory ? '/api/annotation-history'
          : '/api/shared-annotations'
        const suffix = rawPath.slice(prefix.length)
        const query = new URLSearchParams(queryStr)

        // ── Collection routes ────────────────────────────────────────────
        if (suffix === '' || suffix === '/') {
          if (req.method !== 'GET') { res.statusCode = 405; return res.end('{"error":"method not allowed"}') }
          if (isLocks) {
            const now = Date.now()
            return res.end(JSON.stringify({
              now: new Date(now).toISOString(),
              heartbeatMs: HEARTBEAT_MS,
              staleAfterMs: STALE_AFTER_MS,
              idleAfterMs: IDLE_AFTER_MS,
              locks: listLocks().map((rec) => viewLock(rec, now, resolveAnnotatorName)),
            }))
          }
          if (isShared) {
            return res.end(JSON.stringify({ shared: listSharedSlugs(), git: hasGit() }))
          }
          res.statusCode = 404
          return res.end('{"error":"not found"}')
        }

        const match = suffix.match(/^\/([^/]+)(\/after)?$/)
        if (!match || (match[2] && !isShared)) return next()
        const slug = decodeSegment(match[1])
        if (!slug) return send400BadSegment(res, 'slug')

        // ── After collaboration stopped: this annotator's pick ───────────
        // Not admin-gated: it only ever reads or swaps the caller's own file.
        if (match[2]) {
          const ownPath = path.join(DATA_DIRS.annotationLayers, annotatorId, `${slug}.json`)
          const rec = isSharedSong(slug) ? null : readUnshareRecord(slug)
          if (!rec) return res.end(JSON.stringify({ slug, after: null }))
          const reply = (choice: ReturnType<typeof applyUnshareDefault>) => res.end(JSON.stringify({
            slug,
            after: choice && {
              ...choice,
              archivedAt: rec.archivedAt,
              teamUpdatedAt: rec.teamUpdatedAt,
            },
          }))
          if (req.method === 'GET') return reply(applyUnshareDefault(slug, annotatorId, ownPath, Date.now()))
          if (req.method === 'POST') {
            return readBody(req, res, (body) => {
              applyUnshareDefault(slug, annotatorId, ownPath, Date.now())
              const action = String(body.action ?? '')
              const choice = action === 'switch' ? switchUnshareChoice(slug, annotatorId, ownPath, Date.now())
                : action === 'dismiss' ? dismissUnshareNotice(slug, annotatorId)
                : undefined
              if (choice === undefined) { res.statusCode = 400; return res.end('{"error":"action must be switch or dismiss"}') }
              if (!choice) { res.statusCode = 500; return res.end('{"error":"could not change this song"}') }
              reply(choice)
            })
          }
          res.statusCode = 405
          return res.end('{"error":"method not allowed"}')
        }

        // ── Version history ──────────────────────────────────────────────
        if (isHistory) {
          if (!isSharedSong(slug)) {
            res.statusCode = 404
            return res.end('{"error":"song is not shared — it has no shared history"}')
          }
          if (req.method === 'GET') {
            const sha = query.get('sha')
            if (sha) {
              const doc = readVersion(slug, sha)
              if (doc === null) { res.statusCode = 404; return res.end('{"error":"no such version"}') }
              return res.end(JSON.stringify({ slug, sha, doc }))
            }
            return res.end(JSON.stringify({
              slug, git: hasGit(), entries: historyFor(slug, Number(query.get('limit')) || 100),
            }))
          }
          // POST → restore. Writes the old content forward as a NEW version:
          // history is append-only, so a wrong restore is itself undoable.
          if (req.method === 'POST') {
            const denial = denyIfNotHolder(slug, annotatorId, req)
            if (denial) { res.statusCode = 409; return res.end(JSON.stringify(denial)) }
            return readBody(req, res, (body) => {
              const sha = typeof body.sha === 'string' ? body.sha : ''
              const doc = readVersion(slug, sha) as Record<string, unknown> | null
              if (!doc) { res.statusCode = 404; return res.end('{"error":"no such version"}') }
              doc.rev = sharedDocRev(slug) + 1
              writeJsonAtomic(sharedDocPath(slug), doc)
              snapshotShared(slug, 'restore', annotatorId, null, sha)
              res.end(JSON.stringify({ ok: true, rev: doc.rev, restoredFrom: sha }))
            })
          }
          res.statusCode = 405
          return res.end('{"error":"method not allowed"}')
        }

        // ── Admin: make a song collaborative (or stop) ────────────────────
        if (isShared) {
          const { isAdmin } = isAdminForReq(req)
          if (!isAdmin) return send403NotAdmin(res)

          if (req.method === 'GET') {
            return res.end(JSON.stringify({ slug, shared: isSharedSong(slug), archives: listSongArchives(slug) }))
          }

          if (req.method === 'POST') {
            return readBody(req, res, (body) => {
              if (isSharedSong(slug)) {
                res.statusCode = 409
                return res.end('{"error":"already shared"}')
              }
              // Restart from an archived team copy: its document and its whole
              // version history move back into place.
              if (typeof body.restoreArchive === 'string') {
                const err = restoreSongArchive(slug, body.restoreArchive)
                if (err) {
                  res.statusCode = err === 'could not move the archive back' ? 500 : 400
                  return res.end(JSON.stringify({ error: err }))
                }
                return res.end(JSON.stringify({ ok: true, slug, restoredArchive: body.restoreArchive }))
              }
              // Seed from one annotator's existing document, so the team opens
              // the song and finds work rather than a blank canvas. Their own
              // file is left untouched as history.
              const seedFrom = typeof body.seedFrom === 'string' ? sanitizeAnnotatorId(body.seedFrom) : null
              let doc: unknown = { song: slug, layers: [], rev: 1 }
              if (seedFrom) {
                const src = path.join(DATA_DIRS.annotationLayers, seedFrom, `${slug}.json`)
                if (!fs.existsSync(src)) {
                  res.statusCode = 404
                  return res.end(JSON.stringify({ error: 'that annotator has no document for this song', seedFrom }))
                }
                try {
                  const parsed = JSON.parse(fs.readFileSync(src, 'utf-8')) as Record<string, unknown>
                  parsed.rev = 1
                  parsed.seededFrom = seedFrom
                  doc = parsed
                } catch {
                  res.statusCode = 400
                  return res.end('{"error":"seed document is not valid json"}')
                }
              }
              // An earlier "stop collaborating" left a pick for each annotator;
              // it is about a team version this one replaces.
              clearUnshareRecord(slug)
              const r = initSharedRepo(slug, {
                event: 'seed',
                holder: seedFrom ?? annotatorId,
                holderName: resolveAnnotatorName(seedFrom ?? annotatorId),
                rev: 1,
                counts: {},
              }, doc)
              res.end(JSON.stringify({ ok: true, slug, seededFrom: seedFrom, git: hasGit(), ...r }))
            })
          }

          if (req.method === 'DELETE') {
            if (!isSharedSong(slug)) { res.statusCode = 404; return res.end('{"error":"not shared"}') }
            // Archive rather than delete: the version history is the record of
            // work the team already did, and un-sharing is not a reason to
            // destroy it. Each annotator then picks up the newer of the
            // team's version and their own the first time they read the song
            // (applyUnshareDefault) and can switch to the other.
            try {
              archiveSharedSong(slug, Date.now())
            } catch {
              res.statusCode = 500
              return res.end('{"error":"could not archive the shared folder"}')
            }
            return res.end(JSON.stringify({ ok: true, slug, archived: true }))
          }

          res.statusCode = 405
          return res.end('{"error":"method not allowed"}')
        }

        // ── The lease itself ─────────────────────────────────────────────
        if (req.method === 'GET') return res.end(JSON.stringify(lockPayload(slug)))

        if (req.method !== 'POST') { res.statusCode = 405; return res.end('{"error":"method not allowed"}') }

        const { isOnTeam } = isOnTeamForReq(req)
        if (!isOnTeam) return send403NotOnTeam(res)
        if (!isSharedSong(slug)) {
          res.statusCode = 400
          return res.end('{"error":"song is not shared — nothing to lock"}')
        }

        return readBody(req, res, (body) => {
          const action = String(body.action ?? 'lock')
          const sessionId = (typeof body.sessionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.sessionId))
            ? body.sessionId
            : readSessionId(req) ?? 'unknown'
          const now = Date.now()
          const rec = readLock(slug)

          const heldSeconds = (r: LockRecord) => (now - Date.parse(r.acquiredAt)) / 1000

          if (action === 'lock' || action === 'takeover') {
            const free = canAcquire(rec, annotatorId, now)
            if (!free && action !== 'takeover') {
              res.statusCode = 409
              return res.end(JSON.stringify({
                error: 'someone else is editing this song',
                ...lockPayload(slug),
              }))
            }
            // Snapshot what the outgoing holder left BEFORE anyone else can
            // write over it — including on a take-over, where their client may
            // never get the chance to flush.
            if (rec && rec.holder !== annotatorId) {
              snapshotShared(slug, isStale(rec, now) ? 'stale-claim' : 'takeover', rec.holder, heldSeconds(rec))
            }
            const next = newLock(slug, annotatorId, sessionId, now,
              rec && rec.holder !== annotatorId ? rec.holder : null)
            // Reclaiming your own lease keeps its original start time, so
            // "held for 40 minutes" survives a page reload.
            if (rec && rec.holder === annotatorId) next.acquiredAt = rec.acquiredAt
            if (rec && rec.holder === annotatorId) next.lastEditAt = rec.lastEditAt
            writeLock(next)
            snapshotShared(slug, 'acquire', annotatorId)
            return res.end(JSON.stringify({ ok: true, ...lockPayload(slug) }))
          }

          if (action === 'heartbeat') {
            if (!rec || rec.holder !== annotatorId) {
              res.statusCode = 409
              return res.end(JSON.stringify({ error: 'you no longer hold this lock', ...lockPayload(slug) }))
            }
            if (rec.sessionId !== sessionId) {
              res.statusCode = 409
              return res.end(JSON.stringify({
                error: 'you have this song open in another tab, which now holds the lock',
                ...lockPayload(slug),
              }))
            }
            rec.renewedAt = new Date(now).toISOString()
            writeLock(rec)
            return res.end(JSON.stringify({ ok: true, ...lockPayload(slug) }))
          }

          if (action === 'unlock') {
            if (!rec) return res.end(JSON.stringify({ ok: true, ...lockPayload(slug) }))
            const { isAdmin } = isAdminForReq(req)
            if (rec.holder !== annotatorId && !isAdmin) {
              res.statusCode = 409
              return res.end(JSON.stringify({ error: 'only the holder can hand this back', ...lockPayload(slug) }))
            }
            snapshotShared(slug, 'unlock', rec.holder, heldSeconds(rec))
            removeLock(slug)
            return res.end(JSON.stringify({ ok: true, ...lockPayload(slug) }))
          }

          res.statusCode = 400
          res.end(JSON.stringify({ error: `unknown action: ${action}` }))
        })
      })
    },
  }
}

// List which annotators have any annotation data for a given song, and fetch
// all of them at once for cross-annotator comparison.
//
// GET /api/annotations/:slug/annotators
//   → [{ id, has: { layers, autoGuess } }, ...]
//
// GET /api/annotations/:slug/all
//   → { slug, layers: { <annId>: AnnotationLayersDocument }, autoGuess: {...} }
//   One round trip; the comparison view uses this instead of N+1 fetches.
//   Boundaries live inside the layers document, so the comparison view reads
//   them out of `layers` rather than from a document of their own.
function serveAnnotatorListing(): Plugin {
  const layersDir      = DATA_DIRS.annotationLayers
  const autoGuessDir = DATA_DIRS.autoGuessAnnotations

  function readAllForSlug(baseDir: string, slug: string): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const annId of listAnnotatorDirs(baseDir)) {
      const p = path.join(baseDir, annId, `${slug}.json`)
      if (!fs.existsSync(p)) continue
      try { out[annId] = JSON.parse(fs.readFileSync(p, 'utf-8')) }
      catch { /* skip */ }
    }
    return out
  }

  // Does any annotation tree already have a subdir for `id`? Used to detect
  // username collisions on the Username sign-in form so two people can't
  // unknowingly share `local-alice`.
  function annotatorIdInUse(id: string): boolean {
    for (const base of [layersDir, autoGuessDir]) {
      if (fs.existsSync(path.join(base, id))) return true
    }
    return false
  }

  return {
    name: 'annotator-listing',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        // Pre-signup uniqueness check for the Username tab. Public — no auth
        // needed because the caller hasn't signed in yet.
        const availMatch = req.url?.match(/^\/api\/annotators\/id-available\/([^/?]+)(?:\?.*)?$/)
        if (req.method === 'GET' && availMatch) {
          const id = decodeURIComponent(availMatch[1]).toLowerCase()
          res.setHeader('Access-Control-Allow-Origin', '*')
          res.setHeader('Content-Type', 'application/json')
          // Be strict: only allow checking the form that LoginScreen will
          // actually submit (already-prefixed local-... ids). Avoids leaking
          // which Google ids exist. The identity sanitizer permits `@` so
          // an email used as a username (`local-jane@example.com`) is valid.
          if (!/^local-[a-z0-9._@\-]+$/.test(id)) {
            res.statusCode = 400
            res.end('{"error":"invalid id form; expected local-<name>"}')
            return
          }
          res.end(JSON.stringify({ id, available: !annotatorIdInUse(id) }))
          return
        }

        if (req.method !== 'GET' || !req.url?.startsWith('/api/annotations/')) return next()

        const listingMatch = req.url.match(/^\/api\/annotations\/([^/]+)\/annotators(?:\?.*)?$/)
        const allMatch     = req.url.match(/^\/api\/annotations\/([^/]+)\/all(?:\?.*)?$/)
        if (!listingMatch && !allMatch) return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')
        // /all exposes every annotator's content for a slug — admin or
        // researcher. Researchers need cross-annotator read access for
        // agreement analysis; admins additionally manage members.
        // /annotators only returns which ids have a file, which is metadata
        // the UI needs even for public users (e.g. own-status indicators).
        if (allMatch) {
          const { ok, annotatorId } = isResearcherOrAdminForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!ok) return send403NotAdmin(res)
        } else {
          if (!readAnnotatorIdFromReq(req)) return send401MissingAnnotator(res)
        }

        if (listingMatch) {
          const slug = decodeSegment(listingMatch[1])
          if (!slug) return send400BadSegment(res, 'slug')
          const allIds = new Set<string>([
            ...listAnnotatorDirs(layersDir),
            ...listAnnotatorDirs(autoGuessDir),
          ])
          const fileExists = (base: string, id: string) =>
            fs.existsSync(path.join(base, id, `${slug}.json`))

          const result = Array.from(allIds).map((id) => ({
            id,
            has: {
              layers:    fileExists(layersDir,    id),
              autoGuess: fileExists(autoGuessDir, id),
            },
          })).filter((r) => r.has.layers || r.has.autoGuess)

          res.end(JSON.stringify(result))
          return
        }

        // /all → fan-out fetch for the comparison view
        const slug = decodeSegment(allMatch![1])
        if (!slug) return send400BadSegment(res, 'slug')
        res.end(JSON.stringify({
          slug,
          layers:    readAllForSlug(layersDir,    slug),
          autoGuess: readAllForSlug(autoGuessDir, slug),
        }))
      })
    },
  }
}

// Annotator profile storage — one file per annotator under
// data/annotators/<id>.json. Used so that:
//   • returning Email/Google sign-ins can be recognized and the form can
//     prefill instead of forcing the user to retype name/role/affiliation,
//   • admins can pre-invite annotators from the Team page (writes the
//     profile and adds the email to the team/admin allowlist atomically).
//
// GET    /api/annotators/profile/<id>          → public, 404 if missing
// GET    /api/annotators/profile-by-email/<x>  → public, 404 if no match
// POST   /api/annotators/profile               → public, idempotent
//                                                writes only when missing
// GET    /api/annotators/profiles              → admin-only, list all
// POST   /api/annotators/invite                → admin-only, upsert profile
//                                                + add to team/admin list
// DELETE /api/annotators/profile/<id>          → admin-only
// ─── Sign-in ─────────────────────────────────────────────────────────────────
// POST /api/auth/google {credential} → verifies Google's ID token, opens a session
// POST /api/auth/local  {id}         → a `local-…` username; this machine only
// POST /api/auth/logout              → closes the session
// GET  /api/auth/me                  → {id, method, localLogin} — id is null
//                                       without a session
// The session is an HttpOnly cookie the page can neither read nor forge; every
// other endpoint learns who is asking from it (readAnnotatorIdFromReq). The
// rules, and why username sign-in is local-only, are in server/auth.mjs.
function serveAuth(): Plugin {
  initAuth({ dataRoot: path.dirname(DATA_FILES.datasetConfig) })
  // The client id is public; the server needs it to check that a token was
  // issued for this app and not for somebody else's.
  const clientId = process.env.VITE_GOOGLE_CLIENT_ID
    || loadEnv(process.env.NODE_ENV === 'production' ? 'production' : 'development', __dirname, 'VITE_')
      .VITE_GOOGLE_CLIENT_ID
    || ''

  function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > 16 * 1024) { reject(new Error('body too large')); req.destroy(); return }
        chunks.push(c)
      })
      req.on('end', () => {
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')
          resolve(v && typeof v === 'object' ? v as Record<string, unknown> : {})
        } catch (e) { reject(e) }
      })
      req.on('error', reject)
    })
  }

  function send(res: http.ServerResponse, status: number, body: unknown) {
    res.statusCode = status
    res.setHeader('Content-Type', 'application/json')
    res.setHeader('Cache-Control', 'no-store')
    res.end(JSON.stringify(body))
  }

  return {
    name: 'serve-auth',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? '').split('?')[0]
        if (!url.startsWith('/api/auth/')) return next()

        if (url === '/api/auth/me' && req.method === 'GET') {
          const s = sessionFromReq(req)
          let id = s?.id ?? null
          // With the dev escape hatch on, the claim is who you are — say so,
          // or the page would sign out a script that never had a session.
          if (!id && process.env.TC_TRUST_ANNOTATOR_HEADER === '1') {
            const claimed = annotatorIdFromReq(req)
            if (claimed && claimed !== 'demo-anonymous') id = claimed
          }
          send(res, 200, { id, method: s?.method ?? null, localLogin: isLocalRequest(req) })
          return
        }

        if (url === '/api/auth/logout' && req.method === 'POST') {
          setSessionCookie(req, res, '')
          send(res, 200, { ok: true })
          return
        }

        if (url === '/api/auth/google' && req.method === 'POST') {
          readBody(req)
            .then((body) => verifyGoogleIdToken(String(body.credential ?? ''), clientId))
            .then(({ email, name }) => {
              setSessionCookie(req, res, makeSession(email, 'google'))
              send(res, 200, { id: email, email, name })
            })
            .catch((e: Error) => send(res, 401, { error: `Google sign-in failed: ${e.message}` }))
          return
        }

        if (url === '/api/auth/local' && req.method === 'POST') {
          if (!isLocalRequest(req)) {
            send(res, 403, {
              error: 'local_login_disabled',
              message: 'Username sign-in works only on the machine running TimeCues. Sign in with Google.',
            })
            return
          }
          readBody(req)
            .then((body) => {
              const id = sanitizeAnnotatorId(typeof body.id === 'string' ? body.id : undefined)
              // Only the username namespaces (local-, and the legacy email-): a
              // username must never become a Google address, which is what the
              // access list holds.
              if (!id || !/^(local|email)-/.test(id)) { send(res, 400, { error: 'invalid id' }); return }
              setSessionCookie(req, res, makeSession(id, 'local'))
              send(res, 200, { id })
            })
            .catch(() => send(res, 400, { error: 'invalid json' }))
          return
        }

        send(res, 404, { error: 'not found' })
      })
    },
  }
}

function serveAnnotatorProfiles(): Plugin {
  const profileDir = DATA_DIRS.annotatorProfiles

  /** Ensure the profiles dir exists. Called at startup AND before every
   *  write, so wiping data/annotators (or the whole data/) on a running
   *  server self-heals on the next invite/profile save instead of crashing
   *  with ENOENT (which used to surface as a misleading "invalid json"). */
  function ensureProfileDir(): void {
    if (!fs.existsSync(profileDir)) fs.mkdirSync(profileDir, { recursive: true })
  }
  ensureProfileDir()

  function profilePath(id: string): string {
    return path.join(profileDir, `${id}.json`)
  }

  function readProfile(id: string): Record<string, unknown> | null {
    const p = profilePath(id)
    if (!fs.existsSync(p)) return null
    try { return JSON.parse(fs.readFileSync(p, 'utf-8')) } catch { return null }
  }

  function listProfiles(): Array<Record<string, unknown>> {
    if (!fs.existsSync(profileDir)) return []
    const out: Array<Record<string, unknown>> = []
    for (const f of fs.readdirSync(profileDir)) {
      if (!f.endsWith('.json')) continue
      try { out.push(JSON.parse(fs.readFileSync(path.join(profileDir, f), 'utf-8'))) } catch { /* skip */ }
    }
    return out
  }

  function findByEmail(email: string): Record<string, unknown> | null {
    const lower = email.trim().toLowerCase()
    if (!lower) return null
    for (const p of listProfiles()) {
      if (typeof p.email === 'string' && p.email.toLowerCase() === lower) return p
    }
    return null
  }

  function writeAllowlistMutation(mutate: (cfg: Record<string, unknown>) => Record<string, unknown>): void {
    const cfg = readDatasetConfigSafe() ?? {}
    const next = mutate(cfg as Record<string, unknown>)
    // Self-heal: recreate the data dir if it was wiped after server start.
    // Same rationale as ensureProfileDir() — survives an admin clearing the
    // dataset on a running deploy.
    const datasetDir = path.dirname(DATA_FILES.datasetConfig)
    if (!fs.existsSync(datasetDir)) fs.mkdirSync(datasetDir, { recursive: true })
    fs.writeFileSync(DATA_FILES.datasetConfig, JSON.stringify(next, null, 2), 'utf-8')
  }

  function readJsonBody(req: http.IncomingMessage, maxBytes: number = MAX_JSON_BODY): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let body = ''
      let received = 0
      req.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received > maxBytes) {
          reject(new Error('request body too large'))
          try { req.destroy() } catch { /* ignore */ }
          return
        }
        body += chunk.toString()
      })
      req.on('end', () => {
        try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
      })
      req.on('error', reject)
    })
  }

  return {
    name: 'annotator-profiles',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/annotators/')) return next()
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        // GET /api/annotators/profiles — roster, visible to admin + researcher.
        // Researchers need it to see who has contributed to the dataset.
        if (req.method === 'GET' && req.url.match(/^\/api\/annotators\/profiles(?:\?.*)?$/)) {
          const { ok, annotatorId } = isResearcherOrAdminForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!ok) return send403NotAdmin(res)
          res.end(JSON.stringify({ profiles: listProfiles() }))
          return
        }

        // GET /api/annotators/profile-by-email/<email>
        const byEmail = req.url.match(/^\/api\/annotators\/profile-by-email\/([^/?]+)(?:\?.*)?$/)
        if (req.method === 'GET' && byEmail) {
          const email = decodeURIComponent(byEmail[1])
          const found = findByEmail(email)
          if (!found) { res.statusCode = 404; res.end('{"error":"not found"}'); return }
          res.end(JSON.stringify(found))
          return
        }

        // GET /api/annotators/profile/<id>
        const byIdMatch = req.url.match(/^\/api\/annotators\/profile\/([^/?]+)(?:\?.*)?$/)
        if (req.method === 'GET' && byIdMatch) {
          const id = sanitizeAnnotatorId(decodeURIComponent(byIdMatch[1]))
          if (!id) { res.statusCode = 400; res.end('{"error":"invalid id"}'); return }
          const found = readProfile(id)
          if (!found) { res.statusCode = 404; res.end('{"error":"not found"}'); return }
          res.end(JSON.stringify(found))
          return
        }

        // POST /api/annotators/profile — public, idempotent self-signup
        if (req.method === 'POST' && req.url.match(/^\/api\/annotators\/profile(?:\?.*)?$/)) {
          readJsonBody(req).then((raw) => {
            const data = (raw ?? {}) as Record<string, unknown>
            const id = sanitizeAnnotatorId(typeof data.id === 'string' ? data.id : undefined)
            if (!id) { res.statusCode = 400; res.end('{"error":"invalid or missing id"}'); return }
            // Your own profile only — the id is the session's, not the body's.
            if (id !== readAnnotatorIdFromReq(req)) { res.statusCode = 403; res.end('{"error":"not signed in as this id"}'); return }
            if (typeof data.displayName !== 'string' || !data.displayName.trim()) {
              res.statusCode = 400; res.end('{"error":"displayName required"}'); return
            }
            const p = profilePath(id)
            if (fs.existsSync(p)) {
              // Idempotent: don't overwrite an existing profile from an
              // anonymous caller. Admin invites go through /invite which
              // explicitly upserts. Return the existing record so the client
              // can prefill from it.
              res.end(JSON.stringify(readProfile(id)))
              return
            }
            try {
              ensureProfileDir()
              fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf-8')
            } catch (e) {
              console.error('[annotators/profile] write failed:', p, e)
              res.statusCode = 500
              res.end(JSON.stringify({ error: `profile write failed: ${(e as Error).message}` }))
              return
            }
            res.statusCode = 201
            res.end(JSON.stringify(data))
          }).catch((e) => {
            console.error('[annotators/profile] body parse failed:', e)
            res.statusCode = 400; res.end('{"error":"invalid json"}')
          })
          return
        }

        // POST /api/annotators/invite — admin upserts a profile and adds the
        // identity to the allowlist in one call. The identity field is the
        // same "username or email" string the login screen accepts; the
        // shape decides the sign-in form — there is no choice to get wrong:
        //   - an email    → Google: profile stored under the bare email (what
        //                   Google OAuth produces at sign-in). A `local-<email>`
        //                   profile left by an older Local invite is folded in
        //                   (role/affiliation carried over) and removed.
        //   - a username  → local: profile stored under `local-<sanitized>`.
        if (req.method === 'POST' && req.url.match(/^\/api\/annotators\/invite(?:\?.*)?$/)) {
          const { isAdmin, annotatorId: caller } = isAdminForReq(req)
          if (!caller) return send401MissingAnnotator(res)
          if (!isAdmin) return send403NotAdmin(res)

          readJsonBody(req).then((raw) => {
            const data = (raw ?? {}) as Record<string, unknown>
            // Accept either the new `identity` field or the legacy `email`
            // field so older callers keep working during the transition.
            const identityRaw = typeof data.identity === 'string'
              ? data.identity.trim()
              : typeof data.email === 'string' ? data.email.trim() : ''
            const displayName = typeof data.displayName === 'string' ? data.displayName.trim() : ''
            const tier: AccessTier = data.tier === 'admin' ? 'admin'
                                    : data.tier === 'researcher' ? 'researcher'
                                    : 'team'
            // Mirror IDENTITY_RE / IDENTITY_MIN_LEN from types/annotator.ts.
            if (!identityRaw || identityRaw.length < 2 || !/^[A-Za-z0-9._@-]+$/.test(identityRaw)) {
              res.statusCode = 400
              res.end('{"error":"valid identity required (username or email, no spaces)"}')
              return
            }
            if (!displayName) {
              res.statusCode = 400; res.end('{"error":"displayName required"}'); return
            }

            const lower = identityRaw.toLowerCase()
            const isEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(lower)
            const authMethod: 'google' | 'identity' = isEmail ? 'google' : 'identity'
            const sanitized = sanitizeAnnotatorId(lower)!
            // Email → the id Google OAuth produces (bare email); username →
            // the id the identity sign-in flow produces (`local-<sanitized>`).
            const id = isEmail ? sanitized : `local-${sanitized}`
            // An older Local invite of this email left a `local-<email>`
            // profile the Google sign-in never finds. Fold it in.
            const legacyId = isEmail ? `local-${sanitized}` : null
            const legacy = legacyId && fs.existsSync(profilePath(legacyId))
              ? readProfile(legacyId)
              : null
            const pick = (k: 'role' | 'affiliation'): string | undefined => {
              const v = data[k]
              if (typeof v === 'string' && v.trim()) return v.trim()
              const old = legacy?.[k]
              return typeof old === 'string' && old.trim() ? old : undefined
            }

            const profile = {
              id,
              displayName,
              email: isEmail ? lower : undefined,
              role: pick('role'),
              affiliation: pick('affiliation'),
              authMethod,
              createdAt: new Date().toISOString(),
              invitedBy: caller,
            }
            try {
              ensureProfileDir()
              fs.writeFileSync(profilePath(id), JSON.stringify(profile, null, 2), 'utf-8')
              if (legacy && legacyId) fs.unlinkSync(profilePath(legacyId))

              // Update the unified peopleByEmail allowlist. For Google invites
              // only the bare-email id is registered. For local invites with
              // an email shape, also register the Google-form id so the
              // invitee can sign in via Google equivalently.
              writeAllowlistMutation((cfg) => {
                const seeded = seedPeopleByEmail(cfg as DatasetCfg)
                const now = new Date().toISOString()
                seeded[id] = { tier, invitedAt: now, invitedBy: caller }
                if (legacyId) delete seeded[legacyId]
                return writePeopleByEmail(cfg as DatasetCfg, seeded) as unknown as Record<string, unknown>
              })
            } catch (e) {
              console.error('[annotators/invite] write failed for id=', id, e)
              res.statusCode = 500
              res.end(JSON.stringify({ error: `invite write failed: ${(e as Error).message}` }))
              return
            }

            res.statusCode = 201
            res.end(JSON.stringify(profile))
          }).catch((e) => {
            console.error('[annotators/invite] body parse failed:', e)
            res.statusCode = 400; res.end('{"error":"invalid json"}')
          })
          return
        }

        // DELETE /api/annotators/profile/<id> — admin-only.
        if (req.method === 'DELETE' && byIdMatch) {
          const { isAdmin, annotatorId } = isAdminForReq(req)
          if (!annotatorId) return send401MissingAnnotator(res)
          if (!isAdmin) return send403NotAdmin(res)
          const id = sanitizeAnnotatorId(decodeURIComponent(byIdMatch[1]))
          if (!id) { res.statusCode = 400; res.end('{"error":"invalid id"}'); return }
          const p = profilePath(id)
          if (fs.existsSync(p)) fs.unlinkSync(p)
          res.end('{"ok":true}')
          return
        }

        next()
      })
    },
  }
}

// Pre-signup sanity check: does the email's domain accept mail?
//
// GET /api/email/mx-check/<email> → { domain, status }
//   status: "ok"        — MX records resolved (or A/AAAA fallback exists, since
//                         RFC 5321 §5.1 allows mail delivery to an A record
//                         when no MX is published)
//           "no-domain" — NXDOMAIN: the domain does not exist
//           "no-mx"     — domain resolves but has neither MX nor A/AAAA
//           "unknown"   — DNS lookup failed for any other reason (timeout,
//                         servfail, transient network). Client should fail
//                         open here so DNS hiccups don't lock people out.
//
// Public, no auth — used by LoginScreen before the user has signed in to
// catch typos like `gmial.com` and made-up domains like `sapsap.com`. We do
// NOT try to verify the mailbox itself; that requires SMTP probing which
// most providers rate-limit or block.
function serveEmailDomainCheck(): Plugin {
  const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
  const DNS_TIMEOUT_MS = 3000

  async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return await Promise.race([
      p,
      new Promise<T>((_, reject) => setTimeout(() => reject(new Error('dns-timeout')), ms)),
    ])
  }

  type Status = 'ok' | 'no-domain' | 'no-mx' | 'unknown'

  async function checkDomain(domain: string): Promise<Status> {
    try {
      const mx = await withTimeout(dnsPromises.resolveMx(domain), DNS_TIMEOUT_MS)
      if (mx.length > 0) {
        // RFC 7505 null MX: a single record with priority 0 and an empty
        // exchange ("." on the wire, "" in Node) is an explicit declaration
        // that the domain does NOT accept mail. `sapsap.com` publishes this.
        const allNull = mx.every((r) => r.priority === 0 && (r.exchange === '' || r.exchange === '.'))
        if (allNull) return 'no-mx'
        return 'ok'
      }
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'ENOTFOUND') return 'no-domain'
      if (code !== 'ENODATA') return 'unknown'
      // ENODATA → fall through to A/AAAA fallback
    }
    // No MX but RFC 5321 says mail still delivers to A/AAAA if present.
    try {
      const addrs = await withTimeout(dnsPromises.lookup(domain), DNS_TIMEOUT_MS)
      return addrs.address ? 'ok' : 'no-mx'
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'ENOTFOUND') return 'no-domain'
      return 'unknown'
    }
  }

  return {
    name: 'email-domain-check',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const m = req.url?.match(/^\/api\/email\/mx-check\/([^/?]+)(?:\?.*)?$/)
        if (req.method !== 'GET' || !m) return next()

        const email = decodeURIComponent(m[1]).trim().toLowerCase()
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        if (!EMAIL_RE.test(email)) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'invalid email format' }))
          return
        }
        const domain = email.split('@')[1]
        checkDomain(domain).then((status) => {
          res.end(JSON.stringify({ domain, status }))
        }).catch(() => {
          res.end(JSON.stringify({ domain, status: 'unknown' as Status }))
        })
      })
    },
  }
}

// How many annotators have touched each song — the backend for the sidebar's
// "Shared / private" grouping.
//
// GET /api/song-annotators
//   → { sharedCorpus: boolean, counts: { <slug>: number }, mine: string[] }
//
// Deliberately NOT /api/team-stats. That endpoint answers "who did what, for
// how long", so it is admin/researcher-gated and names people. Knowing that a
// song has two annotators is a different, much smaller fact — it is what tells
// an annotator their work will be compared against somebody else's — so this
// one is open to everyone on the team and returns counts, never identities.
// `mine` is the caller's own list, which they already know.
//
// A song counts as annotated by someone once they have a layers document or an
// auto-guess document for it THAT HOLDS SOMETHING. The file alone proves
// nothing: opening a song writes an empty layers document, so counting files
// would report a song as shared because two people once looked at it. Only
// items on a layer, or auto-guess points, are work. Custom-script outputs are
// excluded entirely: those are detector runs, not a reading of the song.
//
// Shared-corpus mode has no per-annotator directories to count — every file is
// everybody's — so the walk is skipped and `sharedCorpus: true` tells the
// client to say that instead of reporting everything as unannotated.
function serveSongAnnotators(): Plugin {
  const sourceDirs = [DATA_DIRS.annotationLayers, DATA_DIRS.autoGuessAnnotations]

  /** How much work does this annotation file hold? Handles both shapes: a
   *  layers document (`layers[].items`) and an auto-guess one (`points`). An
   *  unreadable file counts as nothing rather than as work. Zero means the
   *  file exists but says nothing — which is what opening a song leaves
   *  behind, and must never read as an annotator. */
  function countWork(filePath: string): number {
    let doc: Record<string, unknown>
    try { doc = JSON.parse(fs.readFileSync(filePath, 'utf-8')) }
    catch { return 0 }
    let total = 0
    const layers = Array.isArray(doc.layers) ? doc.layers : []
    for (const layer of layers) {
      const items = (layer as { items?: unknown } | null)?.items
      if (Array.isArray(items)) total += items.length
    }
    if (Array.isArray(doc.points)) total += doc.points.length
    return total
  }

  return {
    name: 'song-annotators',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' || !req.url?.startsWith('/api/song-annotators')) return next()
        const askedSlug = decodeSegment(
          new URL(req.url, 'http://localhost').searchParams.get('slug') ?? '',
        )
        if (req.url !== '/api/song-annotators' && !askedSlug) return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')
        const { isOnTeam, annotatorId } = isOnTeamForReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)
        // Public / demo visitors read the shipped corpus, where there is no
        // team to share with.
        if (!isOnTeam) return send403NotAdmin(res)

        if (readDatasetConfigSafe()?.sharedCorpus) {
          res.end(JSON.stringify(askedSlug
            ? { slug: askedSlug, sharedCorpus: true, annotators: [] }
            : { sharedCorpus: true, counts: {}, mine: [] }))
          return
        }

        // ?slug= — the roster behind one song's head count, which is what the
        // sidebar badge opens. Names are resolved HERE: a non-admin caller
        // never receives the member roster, so a client-side lookup would show
        // a raw id (an email, for Google sign-ins) or nothing at all.
        if (askedSlug) {
          // Keyed by id, not by name: two people can share a display name, and
          // merging them would hide one of them. The id itself never leaves.
          const byId = new Map<string, number>()
          for (const baseDir of sourceDirs) {
            for (const annId of listAnnotatorDirs(baseDir)) {
              if (annId === 'demo-anonymous') continue
              const items = countWork(path.join(baseDir, annId, `${askedSlug}.json`))
              if (items === 0) continue
              byId.set(annId, (byId.get(annId) ?? 0) + items)
            }
          }
          const roster = [...byId.entries()].map(([annId, items]) => ({
            name: resolveAnnotatorName(annId),
            mine: annId === annotatorId,
            items,
          }))
          // You first — the row you check yourself against — then whoever has
          // the most on the song.
          roster.sort((a, b) => Number(b.mine) - Number(a.mine) || b.items - a.items || a.name.localeCompare(b.name))
          res.end(JSON.stringify({ slug: askedSlug, sharedCorpus: false, annotators: roster }))
          return
        }

        const bySong = new Map<string, Set<string>>()
        for (const baseDir of sourceDirs) {
          for (const annId of listAnnotatorDirs(baseDir)) {
            // The demo visitor is a synthetic id, not a collaborator. Counting
            // it would let anyone who clicked "Try the demo" turn one of the
            // team's private songs into a shared one.
            if (annId === 'demo-anonymous') continue
            let files: string[] = []
            try { files = fs.readdirSync(path.join(baseDir, annId)) }
            catch { continue }
            for (const f of files) {
              if (!f.endsWith('.json')) continue
              if (countWork(path.join(baseDir, annId, f)) === 0) continue
              const slug = f.slice(0, -5)
              const set = bySong.get(slug) ?? new Set<string>()
              set.add(annId)
              bySong.set(slug, set)
            }
          }
        }

        const counts: Record<string, number> = {}
        const mine: string[] = []
        for (const [slug, annotators] of bySong) {
          counts[slug] = annotators.size
          if (annotators.has(annotatorId)) mine.push(slug)
        }
        mine.sort()
        res.end(JSON.stringify({ sharedCorpus: false, counts, mine }))
      })
    },
  }
}

// Aggregate per-annotator statistics across every annotation file on disk.
// Used by the Team page to render an at-a-glance dashboard of who has done
// what, how long they spent, and which songs have ≥2 annotators (for the
// agreement view).
//
// GET /api/team-stats
//   → { annotators: [...], multiAnnotatorSongs: string[] }
//
// Walks user dirs only (data/annotations/*) — shipped seeds in data-default
// are excluded so the dashboard reflects real human work.
function serveTeamStats(): Plugin {
  const layersDir = DATA_DIRS.annotationLayers
  const customDir = DATA_DIRS.customAnnotations

  // One bucket per annotation layer type. A song counts toward a type only
  // when that annotator's document holds at least one item of it.
  const LAYER_TYPES = ['boundaries', 'cues', 'spans', 'loops', 'riff-patterns', 'lyrics'] as const

  type LayerTypeStats = {
    count: number
    reviewedCount: number
    totalItems: number
    songs: string[]
  }

  type CustomStats = {
    count: number
    scripts: string[]
    songs: string[]
  }

  type AnnotatorStats = {
    id: string
    songCount: number
    layers: Record<string, LayerTypeStats>
    custom: CustomStats
    totalTimeSeconds: number
    totalAnnotations: number
    lastModified: string | null
  }

  function emptyAnnotator(id: string): AnnotatorStats {
    const layers: Record<string, LayerTypeStats> = {}
    for (const t of LAYER_TYPES) layers[t] = { count: 0, reviewedCount: 0, totalItems: 0, songs: [] }
    return {
      id,
      songCount: 0,
      layers,
      custom: { count: 0, scripts: [], songs: [] },
      totalTimeSeconds: 0,
      totalAnnotations: 0,
      lastModified: null,
    }
  }

  function newerIso(a: string | null, b: string | null): string | null {
    if (!a) return b
    if (!b) return a
    return a > b ? a : b
  }

  // Walks <layersDir>/<annotatorId>/*.json — one annotation-layers document
  // per (annotator, song) — and tallies every layer type it contains.
  function collectLayers(
    accum: Map<string, AnnotatorStats>,
    songAnnotators: Map<string, Set<string>>,
  ) {
    for (const annId of listAnnotatorDirs(layersDir)) {
      const annDir = path.join(layersDir, annId)
      let files: string[] = []
      try { files = fs.readdirSync(annDir).filter((f) => f.endsWith('.json')) }
      catch { continue }

      const entry = accum.get(annId) ?? emptyAnnotator(annId)

      for (const f of files) {
        const slug = f.slice(0, -5)
        let data: Record<string, unknown> = {}
        try { data = JSON.parse(fs.readFileSync(path.join(annDir, f), 'utf-8')) }
        catch { continue }

        const itemsByType = new Map<string, number>()
        const docLayers = Array.isArray(data.layers) ? data.layers : []
        for (const layer of docLayers) {
          if (!layer || typeof layer !== 'object') continue
          const type = (layer as { type?: string }).type
          if (!type || !(type in entry.layers)) continue
          const items = (layer as { items?: unknown }).items
          const n = Array.isArray(items) ? items.length : 0
          itemsByType.set(type, (itemsByType.get(type) ?? 0) + n)
        }
        const statusByType = (data.statusByType ?? {}) as Record<string, unknown>
        let any = false
        for (const [type, n] of itemsByType) {
          if (n <= 0) continue
          any = true
          const bucket = entry.layers[type]
          bucket.count += 1
          bucket.totalItems += n
          bucket.songs.push(slug)
          if (statusByType[type] === 'reviewed') bucket.reviewedCount += 1
        }
        if (!any) continue

        entry.songCount += 1
        const timeSpent = Number(data.time_spent_seconds)
        if (Number.isFinite(timeSpent) && timeSpent > 0) entry.totalTimeSeconds += timeSpent
        const at = typeof data.annotated_at === 'string' ? data.annotated_at : null
        entry.lastModified = newerIso(entry.lastModified, at)

        // Register this (slug, annotator) pair for the multi-annotator song list.
        const set = songAnnotators.get(slug) ?? new Set<string>()
        set.add(annId)
        songAnnotators.set(slug, set)
      }

      accum.set(annId, entry)
    }
  }

  // Walks <customDir>/<script>/<annotatorId>/*.json. Custom annotations are
  // per-script override files; we treat them as a flat count + script list
  // rather than computing items (their schema varies per script).
  function collectCustomSource(
    accum: Map<string, AnnotatorStats>,
    songAnnotators: Map<string, Set<string>>,
  ) {
    if (!fs.existsSync(customDir)) return
    let scripts: string[] = []
    try {
      scripts = fs.readdirSync(customDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
    } catch { return }

    for (const script of scripts) {
      const scriptDir = path.join(customDir, script)
      for (const annId of listAnnotatorDirs(scriptDir)) {
        const annDir = path.join(scriptDir, annId)
        let files: string[] = []
        try { files = fs.readdirSync(annDir).filter((f) => f.endsWith('.json')) }
        catch { continue }
        if (files.length === 0) continue

        const entry = accum.get(annId) ?? emptyAnnotator(annId)
        entry.custom.count += files.length
        if (!entry.custom.scripts.includes(script)) entry.custom.scripts.push(script)
        for (const f of files) {
          const slug = f.slice(0, -5)
          if (!entry.custom.songs.includes(slug)) entry.custom.songs.push(slug)
          const set = songAnnotators.get(slug) ?? new Set<string>()
          set.add(annId)
          songAnnotators.set(slug, set)
        }
        accum.set(annId, entry)
      }
    }
  }

  return {
    name: 'team-stats',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' || req.url !== '/api/team-stats') return next()

        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')
        // Team Dashboard backend — admin or researcher. Researchers need
        // it for cross-annotator agreement views.
        const { ok, annotatorId } = isResearcherOrAdminForReq(req)
        if (!annotatorId) return send401MissingAnnotator(res)
        if (!ok) return send403NotAdmin(res)

        const accum = new Map<string, AnnotatorStats>()
        const songAnnotators = new Map<string, Set<string>>()
        collectLayers(accum, songAnnotators)
        collectCustomSource(accum, songAnnotators)

        // Roll up per-annotator totals + sort song lists for deterministic output.
        const annotators = Array.from(accum.values()).map((a) => {
          for (const t of LAYER_TYPES) a.layers[t].songs.sort()
          a.custom.songs.sort()
          a.custom.scripts.sort()
          a.totalAnnotations = a.songCount + a.custom.count
          return a
        })
        annotators.sort((a, b) => b.totalAnnotations - a.totalAnnotations || a.id.localeCompare(b.id))

        const multiAnnotatorSongs = Array.from(songAnnotators.entries())
          .filter(([, set]) => set.size >= 2)
          .map(([slug]) => slug)
          .sort()

        res.end(JSON.stringify({ layerTypes: LAYER_TYPES, annotators, multiAnnotatorSongs }))
      })
    },
  }
}

// GET /api/capabilities → { allin1, demucs, variant, speed, source }
//
// Two detection paths, in order of preference:
//   1. Docker marker: the gpu-tools / cpu-tools / stems image bakes
//      /app/gpu-tools-capabilities.json at build time and its entrypoint
//      publishes it to /app/data/. In a compose deploy the always-on
//      `stems` sidecar guarantees this marker is present within a few
//      seconds of `docker compose up`. We read it as the canonical answer.
//   2. Host-Python probe: when running the dev server outside Docker (e.g.
//      via run.sh), there is no marker — so we spawn `python3` once and
//      try `import allin1; import demucs; torch.cuda.is_available()`.
//      Result is cached for the Vite session. In a CPU-only web container
//      the spawn either times out or fails fast; that's reported as 'absent'.
//
// The richer payload (variant + speed) lets the UI tell the user "fast on
// GPU" vs "works but ~3-5 min/song" vs "not installed", which is the
// actually useful information at the moment they're about to click Run.
type CapabilityVariant = 'cuda' | 'cpu' | 'host' | 'unknown'
type CapabilitySpeed   = 'fast' | 'slow' | 'unknown'
type CapabilitySource  = 'docker-marker' | 'host-python' | 'absent'
interface CapabilitiesPayload {
  allin1: boolean
  demucs: boolean
  variant: CapabilityVariant
  speed: CapabilitySpeed
  source: CapabilitySource
}

// The full `import demucs; import torch; import allin1` chain takes
// ~10-30 s cold on a fresh Python process — too long to block an HTTP
// request on. We kick off the probe asynchronously at server startup and
// once on each ?force=1, so the handler itself stays non-blocking and
// just returns whatever's cached. The 90 s ceiling is generous on
// purpose: a cold first-call after `pip install allin1` on a low-spec
// laptop can flirt with the old 45 s bound.
const PYTHON_PROBE_TIMEOUT_MS = 90_000

// `./run.sh` exports TIMECUES_PYTHON pointing at the interpreter it
// installed model deps into. Honor it so the probe inspects the same
// site-packages — otherwise `spawn('python3', …)` could resolve to a
// different binary on PATH and miss the install.
const PROBE_PYTHON_BIN = process.env.TIMECUES_PYTHON || 'python3'

// Inline Python probe — prints exactly three CSV fields so we don't have to
// pull a JSON parser in. Each `try/except Exception` is broad on purpose:
// the package might fail at import time on any number of upstream issues
// (numpy ABI, missing torch, native deps) and we want "not importable" to
// be one outcome rather than three. This catches broken installs
// (e.g. allin1 with a numpy 2.x conflict) that find_spec would miss.
//
// IMPORTANT: we apply the same natten compatibility shim that
// tools/run_allin1.py uses before testing `import allin1`. allin1 1.1.x
// imports the pre-0.17 natten functional API, which natten 0.17+ removed
// AND CPU-only hosts can't install at all. Without the shim this probe
// reported allin1=false on every CPU host even when run_allin1.py would
// have succeeded at runtime — which is exactly the "requires allin1" UI
// state the user kept seeing despite a clean pip install.
const PYTHON_PROBE = `
import os, sys, pathlib
# tools/python is two levels up from the locked Python's invocation
# directory (the script runs via PYTHON -c). Walk the cwd looking for
# tools/python/natten_shim.py so the probe finds it whether vite was
# launched from the repo root or the web-app subdir.
_root = pathlib.Path(os.getcwd())
for _candidate in (_root, _root.parent):
    _shim_dir = _candidate / 'tools' / 'python'
    if (_shim_dir / 'natten_shim.py').exists():
        sys.path.insert(0, str(_shim_dir))
        break
try:
    from natten_shim import apply_natten_shim
    apply_natten_shim()
except Exception:
    pass  # shim missing → fall back to naive __import__
def _ok(mod):
    try:
        __import__(mod)
        return True
    except Exception:
        return False
has_allin1 = _ok('allin1')
has_demucs = _ok('demucs')
try:
    import torch
    has_cuda = bool(torch.cuda.is_available())
except Exception:
    has_cuda = False
print(f"{int(has_allin1)},{int(has_demucs)},{int(has_cuda)}")
`.trim()

function probeHostPythonAsync(): Promise<CapabilitiesPayload | null> {
  return new Promise((resolve) => {
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(PROBE_PYTHON_BIN, ['-c', PYTHON_PROBE], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      resolve(null)
      return
    }
    let out = ''
    proc.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf-8') })
    // We don't read stderr — torch may print deprecation warnings there which
    // are noise, not signal.
    const killer = setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* */ } }, PYTHON_PROBE_TIMEOUT_MS)
    proc.on('close', (code) => {
      clearTimeout(killer)
      if (code !== 0) return resolve(null)
      const m = out.trim().match(/^([01]),([01]),([01])$/m)
      if (!m) return resolve(null)
      const allin1 = m[1] === '1'
      const demucs = m[2] === '1'
      const cuda   = m[3] === '1'
      if (!allin1 && !demucs) return resolve(null)
      resolve({
        allin1,
        demucs,
        variant: 'host',
        speed: cuda ? 'fast' : 'slow',
        source: 'host-python',
      })
    })
    proc.on('error', () => { clearTimeout(killer); resolve(null) })
  })
}

function deriveSpeedFromVariant(variant: CapabilityVariant): CapabilitySpeed {
  if (variant === 'cuda') return 'fast'
  if (variant === 'cpu')  return 'slow'
  return 'unknown'
}

const ABSENT_PAYLOAD: CapabilitiesPayload = {
  allin1: false, demucs: false, variant: 'unknown', speed: 'unknown', source: 'absent',
}

function serveCapabilities(): Plugin {
  const markerPath = path.join(REPO_ROOT, 'data', '.gpu-tools-capabilities.json')

  // Background-probe cache. `inflight` lets concurrent ?force=1 requests share
  // a single python process. Cache lives for the Vite session — users who
  // change their Python env just restart the dev server (the typical workflow
  // already requires a restart for new sidecars anyway).
  let probeCache: CapabilitiesPayload | null = null
  let inflight: Promise<CapabilitiesPayload | null> | null = null

  function kickOffProbe(): Promise<CapabilitiesPayload | null> {
    if (!inflight) {
      inflight = probeHostPythonAsync().then((result) => {
        if (result) probeCache = result
        inflight = null
        return result
      })
    }
    return inflight
  }

  function readMarker(): CapabilitiesPayload | null {
    try {
      if (!fs.existsSync(markerPath)) return null
      const raw = JSON.parse(fs.readFileSync(markerPath, 'utf-8'))
      const variant: CapabilityVariant =
        raw.variant === 'cuda' || raw.variant === 'cpu' || raw.variant === 'host'
          ? raw.variant : 'unknown'
      return {
        allin1: raw.allin1 === true,
        demucs: raw.demucs === true,
        variant,
        speed: deriveSpeedFromVariant(variant),
        source: 'docker-marker',
      }
    } catch {
      return null
    }
  }

  // The marker lives on the data volume, so it outlives the container that
  // wrote it: prod kept a June `demucs: true` long after the stems service was
  // taken off the VM, and every upload then queued a stem run against nothing.
  // So the marker's `demucs` only counts while the stems daemon answers its
  // health check. Cached briefly so a page full of capability polls costs one
  // request.
  const STEMS_HEALTH_TTL_MS = 15_000
  let stemsHealth: { ok: boolean; at: number } | null = null
  let stemsHealthInflight: Promise<boolean> | null = null

  function stemsDaemonUp(): Promise<boolean> {
    if (stemsHealth && Date.now() - stemsHealth.at < STEMS_HEALTH_TTL_MS) return Promise.resolve(stemsHealth.ok)
    if (!stemsHealthInflight) {
      stemsHealthInflight = new Promise<boolean>((resolve) => {
        const req = http.get(
          { hostname: STEMS_HOST, port: STEMS_PORT, path: '/api/stems/health', timeout: 2000 },
          (res) => {
            let body = ''
            res.on('data', (c) => { body += c })
            res.on('end', () => {
              try { resolve(res.statusCode === 200 && JSON.parse(body).demucsOk === true) }
              catch { resolve(false) }
            })
          },
        )
        req.on('timeout', () => req.destroy())
        req.on('error', () => resolve(false))
      }).then((ok) => {
        stemsHealth = { ok, at: Date.now() }
        stemsHealthInflight = null
        return ok
      })
    }
    return stemsHealthInflight
  }

  return {
    name: 'serve-capabilities',
    configureServer(server) {
      // Warm the cache at server startup so the first Settings-page load
      // is fast. If a marker is already present the probe is skipped.
      if (!readMarker()) kickOffProbe()

      server.middlewares.use((req, res, next) => {
        if (req.url !== '/api/capabilities' && !req.url?.startsWith('/api/capabilities?')) return next()
        if (req.method !== 'GET') return next()
        res.setHeader('Access-Control-Allow-Origin', '*')
        res.setHeader('Content-Type', 'application/json')

        // 1. Docker marker is the authoritative source when present (gpu-tools
        //    or cpu-tools profile published it via the container entrypoint).
        const marker = readMarker()
        if (marker) {
          if (!marker.demucs) { res.end(JSON.stringify(marker)); return }
          stemsDaemonUp().then((up) => res.end(JSON.stringify({ ...marker, demucs: up })))
          return
        }

        // 2. No marker — return the cached host-python probe result if we have
        //    one. ?force=1 invalidates the cache and kicks off a fresh probe.
        const force = !!req.url?.includes('force=1')
        if (force) {
          probeCache = null
          // Force callers get the freshly-probed answer synchronously (worth
          // a 10-20s wait since this is an explicit user click).
          kickOffProbe().then((result) => {
            res.end(JSON.stringify(result ?? ABSENT_PAYLOAD))
          })
          return
        }
        // Non-force callers get whatever's currently cached. The startup
        // probe will populate it shortly if it hasn't already.
        res.end(JSON.stringify(probeCache ?? ABSENT_PAYLOAD))
      })
    },
  }
}

// After build, remove dist/stems/ to avoid duplicating the large wav files
function excludeStemsFromDist(): Plugin {
  return {
    name: 'exclude-stems-from-dist',
    closeBundle() {
      const stemsDir = path.resolve(__dirname, 'dist/stems')
      if (fs.existsSync(stemsDir)) {
        fs.rmSync(stemsDir, { recursive: true, force: true })
      }
    },
  }
}

// ── Optional operator-supplied server middleware ────────────────────────────
// A deployment can drop an ESM module at web-app/server/ext.mjs exporting
// `extraServerPlugins: Plugin[]`. It is loaded ONLY when TC_SERVER_EXT=1 and
// the file is present, and is appended last so it can observe (but never
// replace) the built-in routes. The module is intentionally absent from the
// public source tree, so in a vanilla build this resolves to an empty list.
async function loadExtraServerPlugins(): Promise<Plugin[]> {
  if (!process.env.TC_SERVER_EXT) return []
  const extPath = path.resolve(__dirname, 'server/ext.mjs')
  if (!fs.existsSync(extPath)) return []
  try {
    const mod = await import(/* @vite-ignore */ pathToFileURL(extPath).href)
    const plugins = (mod as { extraServerPlugins?: unknown }).extraServerPlugins
    return Array.isArray(plugins) ? (plugins as Plugin[]) : []
  } catch (err) {
    console.warn('[server-ext] failed to load optional server plugins:', err)
    return []
  }
}

// ── LOL light-visualization integration (PRIVATE — archive-only) ────────────
// The sibling "lol" project's light agent reads this app's annotations + cached
// algorithm outputs through a small consolidated read-only API (/api/lol/*).
// The ENTIRE implementation lives outside the public source tree, under
// archive/lol/server.mjs (export-ignored — see .gitattributes — so it never
// ships in the OSS build, and a .mjs outside tsconfig `include`, so `tsc -b`
// never compiles it). It is loaded ONLY when VITE_WITH_LOL=1 (run.sh
// --with-lol). With the flag off — or in any tree where archive/ was stripped —
// this resolves to an empty list and none of those routes exist. The host
// injects the app-specific read helpers so the archive module never
// re-implements the corpus / identity / path logic the rest of this file owns.
// Mirrors loadExtraServerPlugins().
async function loadLolPlugin(): Promise<Plugin[]> {
  if (process.env.VITE_WITH_LOL !== '1') return []
  const modPath = path.join(REPO_ROOT, 'archive', 'lol', 'server.mjs')
  if (!fs.existsSync(modPath)) {
    console.warn('[lol] VITE_WITH_LOL=1 but archive/lol/server.mjs is absent — skipping.')
    return []
  }
  try {
    const mod = await import(/* @vite-ignore */ pathToFileURL(modPath).href)
    const plugin = mod.createLolPlugin?.({
      dirs: {
        annotationLayers: DATA_DIRS.annotationLayers,
        algoClusters: DATA_DIRS.algoClusters,
        bpmDetections: DATA_DIRS.bpmDetections,
        mirFeatures: DATA_DIRS.mirFeatures,
        analysis: ANALYSIS_DIR,
        stems: STEMS_DIR,
      },
      corpusForReq,
      resolveAnnotationFile,
      readAnnotatorIdFromReq,
      buildManifest,
      isOnTeamForReq,
      decodeSegment,
      send401MissingAnnotator,
      send400BadSegment,
    })
    if (plugin) console.log('[lol] integration enabled — read-only API at /api/lol/*')
    return plugin ? [plugin as Plugin] : []
  } catch (err) {
    console.warn('[lol] failed to load archive/lol/server.mjs:', err)
    return []
  }
}

// Register a plugin's dev `configureServer` middleware on the preview
// (production) server too. `vite preview` serves the prebuilt static bundle
// with no HMR / no file-watching / no module-graph retention — which is what
// keeps the long-running prod web container from leaking memory — but it does
// NOT run `configureServer` hooks by default, so without this every /api route
// and sidecar proxy below would 404 in production.
//
// Safe because every plugin in this file touches only `server.middlewares` (a
// connect instance that PreviewServer exposes identically; verified by grep).
// A future plugin that reaches for a dev-only `server.*` API (ws, watcher,
// moduleGraph, …) must opt out of this wrapper or guard internally.
function alsoOnPreview(plugin: Plugin): Plugin {
  const hook = plugin.configureServer
  if (typeof hook !== 'function') return plugin // closeBundle-only plugins, react(), …
  return {
    ...plugin,
    configurePreviewServer(server) {
      ;(hook as unknown as (s: typeof server) => unknown).call(plugin, server)
    },
  }
}

// https://vite.dev/config/
export default defineConfig(async () => {
  // Comma-separated list (e.g. "timecues.example.com,app.example.com") wired in
  // by docker-compose.prod.yml from TIMECUES_DOMAIN. Vite blocks requests whose
  // Host header isn't in this list — necessary when serving behind a reverse
  // proxy on a public domain. Read from process.env at runtime, so it applies
  // to both the dev server and `vite preview` (it is NOT baked into the bundle).
  const allowedHosts = process.env.VITE_ALLOWED_HOSTS
    ? process.env.VITE_ALLOWED_HOSTS.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined

  // Our own /api + sidecar-proxy plugins. Each is wrapped with alsoOnPreview()
  // so the same middleware is registered on both the dev and preview servers.
  // react() and excludeStemsFromDist() stay unwrapped (no configureServer hook).
  const apiPlugins: Plugin[] = [
    serveAuth(), serveManifest(), serveAnalysis(), serveSongAudio(), serveStems(),
    serveAutoGuessAnnotations(),
    serveSongInfo(), serveLyricsText(), serveDatasetConfig(),
    serveCorpusStats(), serveAlgoClusters(), serveAnnotationTimes(), serveUploadSong(),
    serveUploadStems(), serveSongsAdmin(), serveDatasetAdmin(), serveRunAlgorithms(),
    serveRunDemucs(), serveBulkAnnotations(), serveLayersBulk(), serveAnnotationLayers(),
    serveAnnotationLocks(), serveAnnotatorListing(), serveAnnotatorProfiles(), serveEmailDomainCheck(),
    serveTeamStats(), serveSongAnnotators(), proxyMirEval(), proxyDsp(), proxyBpm(),
    // In-process cache reader — MUST precede the experimental family proxies so
    // cached GETs are served from disk even when the sidecar containers are down.
    serveExperimentalCache(),
    proxySpan(), proxyBeatnet(), proxyPanns(), proxyPitch(),
    proxyCueExtras(), proxyPercussive(), proxyLyrics(), proxyPattern(),
    proxyBeatThis(), proxyBeatTransformer(),
    proxyCustomScripts(), serveSongCacheListing(), serveUploadAlgo(), serveRestoreBackup(), serveStorageStats(),
    serveCapabilities(),
    ...await loadLolPlugin(), ...await loadExtraServerPlugins(),
  ]

  return {
    plugins: [react(), ...apiPlugins.map(alsoOnPreview), excludeStemsFromDist()],
    optimizeDeps: {
      exclude: ['wavesurfer.js'],
    },
    server: { allowedHosts },
    // Mirror the dev server's Host-header guard onto the preview server, which
    // is what runs in the prod container.
    preview: { allowedHosts },
  }
})
