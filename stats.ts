import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";

export interface UsageEvent {
  seq: number;
  type: string;
  createdAt: number;
  scope: { kind: string; turnId?: string };
  data: unknown;
}

export interface Turn {
  startedAt?: number;
  completedAt?: number;
  tokens: number;
  hasUsage: boolean;
}

export interface IngestState {
  afterSeq: number;
  turns: Map<string, Turn>;
  totals: Map<string, number>;
  providerThreadId?: string;
}

export interface CalculatedTurnStat {
  threadId: string;
  turnId: string;
  durationMs: number;
  durationFormatted: string;
  tokens: number;
  tps: number;
  label: string;
  badgeText: string;
  tooltip: string;
}

export function createState(): IngestState {
  return {
    afterSeq: 0,
    turns: new Map<string, Turn>(),
    totals: new Map<string, number>(),
    providerThreadId: undefined,
  };
}

export function ingest(state: IngestState, events: UsageEvent[]): void {
  for (const e of events) {
    if (e.seq <= state.afterSeq) continue;
    state.afterSeq = e.seq;

    if (e.data && typeof e.data === "object" && "providerThreadId" in e.data) {
      const pid = e.data.providerThreadId;
      if (typeof pid === "string" && pid.length > 0) {
        state.providerThreadId = pid;
      }
    }

    const id = e.scope.kind === "turn" ? e.scope.turnId : undefined;
    const turn = id ? state.turns.get(id) ?? { tokens: 0, hasUsage: false } : undefined;
    if (id && turn) state.turns.set(id, turn);
    if (turn && e.type === "turn/started") turn.startedAt ??= e.createdAt;
    if (turn && e.type === "turn/completed") turn.completedAt = e.createdAt;
    if (e.type !== "thread/tokenUsage/updated") continue;

    if (!e.data || typeof e.data !== "object" || !("tokenUsage" in e.data)) continue;
    const usageObj = e.data.tokenUsage;
    if (!usageObj || typeof usageObj !== "object") continue;

    let total: number | undefined;
    if ("total" in usageObj && usageObj.total && typeof usageObj.total === "object" && "outputTokens" in usageObj.total) {
      const val = usageObj.total.outputTokens;
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        total = val;
      }
    }

    let last: number | undefined;
    if ("last" in usageObj && usageObj.last && typeof usageObj.last === "object" && "outputTokens" in usageObj.last) {
      const val = usageObj.last.outputTokens;
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        last = val;
      }
    }

    if (total === undefined || last === undefined) continue;

    let key = "default";
    if ("providerThreadId" in e.data && typeof e.data.providerThreadId === "string") {
      key = e.data.providerThreadId;
    }

    const previous = state.totals.get(key);
    // First observation or a provider counter reset: only the reported last request is attributable.
    const delta = previous === undefined || total < previous ? last : total - previous;
    state.totals.set(key, total);
    if (turn) { turn.tokens += delta; turn.hasUsage = true; }
  }
}

const SESSION_MISS_TTL_MS = 60_000;
const READ_CHUNK_BYTES = 1 << 20;
const sessionFileCache = new Map<string, string>();
const sessionFileMisses = new Map<string, number>();

function ompSessionsDir(): string {
  return process.env.PI_CODING_AGENT_DIR
    ? path.join(process.env.PI_CODING_AGENT_DIR, "sessions")
    : path.join(os.homedir(), ".omp", "agent", "sessions");
}

// Session file names end in `_<providerThreadId>.jsonl`; misses are remembered
// briefly so threads without an OMP session do not rescan every directory per poll.
async function findOmpSessionFile(providerThreadId: string): Promise<string | null> {
  const cached = sessionFileCache.get(providerThreadId);
  if (cached) return cached;
  if ((sessionFileMisses.get(providerThreadId) ?? 0) > Date.now()) return null;
  const sessionsDir = ompSessionsDir();
  try {
    for (const dirent of await fs.promises.readdir(sessionsDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const subpath = path.join(sessionsDir, dirent.name);
      const file = (await fs.promises.readdir(subpath)).find((name) => name.endsWith(`_${providerThreadId}.jsonl`));
      if (file) {
        const resolved = path.join(subpath, file);
        sessionFileCache.set(providerThreadId, resolved);
        sessionFileMisses.delete(providerThreadId);
        return resolved;
      }
    }
  } catch {
    // Missing or unreadable sessions directory counts as a miss.
  }
  sessionFileMisses.set(providerThreadId, Date.now() + SESSION_MISS_TTL_MS);
  return null;
}

export interface OmpTurnStat {
  outputTokens: number;
  durationMs: number;
}

// Incremental parse state for one append-only OMP session file. Each refresh
// reads only bytes appended since the last one, in chunks, so the server's
// event loop never parses a whole multi-hundred-MB session synchronously.
interface OmpScan {
  file: string;
  ino: number;
  offset: number;
  decoder: StringDecoder;
  remainder: string;
  turns: OmpTurnStat[];
  current: OmpTurnStat | null;
  pending: Promise<OmpTurnStat[] | null> | null;
}

const ompScans = new Map<string, OmpScan>();

function resetScan(scan: OmpScan, ino: number): void {
  scan.ino = ino;
  scan.offset = 0;
  scan.decoder = new StringDecoder("utf8");
  scan.remainder = "";
  scan.turns = [];
  scan.current = null;
}

function ingestOmpLine(scan: OmpScan, line: string): void {
  if (!line.includes('"type":"message"')) return;
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return; // Ignore invalid lines.
  }
  if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "message") return;
  if (!("message" in entry) || !entry.message || typeof entry.message !== "object") return;
  const msg = entry.message;
  if (!("role" in msg) || typeof msg.role !== "string") return;

  if (msg.role === "user") {
    if (scan.current !== null) scan.turns.push(scan.current);
    scan.current = { outputTokens: 0, durationMs: 0 };
  } else if (msg.role === "assistant" && scan.current !== null) {
    if ("usage" in msg && msg.usage && typeof msg.usage === "object" && "output" in msg.usage) {
      const out = msg.usage.output;
      if (typeof out === "number" && Number.isFinite(out) && out > 0) {
        scan.current.outputTokens += out;
      }
    }
    if ("duration" in msg && typeof msg.duration === "number" && Number.isFinite(msg.duration) && msg.duration > 0) {
      scan.current.durationMs += msg.duration;
    }
  }
}

async function advanceScan(scan: OmpScan): Promise<OmpTurnStat[]> {
  const handle = await fs.promises.open(scan.file, "r");
  try {
    const { size, ino } = await handle.stat();
    if (ino !== scan.ino || size < scan.offset) resetScan(scan, ino);
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (scan.offset < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(READ_CHUNK_BYTES, size - scan.offset), scan.offset);
      if (bytesRead === 0) break;
      scan.offset += bytesRead;
      const text = scan.decoder.write(buffer.subarray(0, bytesRead));
      const lastNewline = text.lastIndexOf("\n");
      if (lastNewline === -1) {
        scan.remainder += text;
        continue;
      }
      const complete = scan.remainder + text.slice(0, lastNewline);
      scan.remainder = text.slice(lastNewline + 1);
      for (const line of complete.split("\n")) ingestOmpLine(scan, line);
    }
  } finally {
    await handle.close();
  }
  return scan.current !== null ? [...scan.turns, scan.current] : scan.turns;
}

export async function readOmpSessionTurns(providerThreadId: string): Promise<OmpTurnStat[] | null> {
  const file = await findOmpSessionFile(providerThreadId);
  if (!file) return null;
  let scan = ompScans.get(providerThreadId);
  if (!scan || scan.file !== file) {
    scan = { file, ino: -1, offset: 0, decoder: new StringDecoder("utf8"), remainder: "", turns: [], current: null, pending: null };
    ompScans.set(providerThreadId, scan);
  }
  if (scan.pending) return scan.pending;
  const active = scan;
  active.pending = advanceScan(active)
    .catch(() => {
      sessionFileCache.delete(providerThreadId);
      ompScans.delete(providerThreadId);
      return null;
    })
    .finally(() => { active.pending = null; });
  return active.pending;
}

// OMP turns are matched by position, so they are only needed when some
// completed turn has no provider-reported usage.
export function needsOmpTurns(state: IngestState): boolean {
  if (state.providerThreadId === undefined) return false;
  for (const turn of state.turns.values()) {
    if (turn.completedAt !== undefined && !turn.hasUsage) return true;
  }
  return false;
}

export function turnStats(state: IngestState, threadId: string, ompTurns: OmpTurnStat[] | null = null): CalculatedTurnStat[] {
  const turnEntries = Array.from(state.turns.entries());

  return turnEntries.map(([turnId, turn], turnIndex) => {
    if (turn.startedAt === undefined || turn.completedAt === undefined) return null;

    if (turn.hasUsage) {
      const durationMs = turn.completedAt - turn.startedAt;
      if (durationMs <= 0) return null;
      const tps = Number((turn.tokens / (durationMs / 1000)).toFixed(1));
      const seconds = durationMs / 1000;
      const durationFormatted = seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${(seconds % 60).toFixed(1)}s`;
      return {
        threadId, turnId, durationMs, durationFormatted, tokens: turn.tokens, tps,
        label: `${tps} tps`,
        badgeText: `${tps} tps · ${turn.tokens.toLocaleString()} output tok in ${durationFormatted}`,
        tooltip: `Provider-reported output tokens divided by full turn duration, including tool waits. ${turn.tokens.toLocaleString()} output tokens / ${durationFormatted} = ${tps} tok/s.`,
      };
    }

    if (ompTurns && turnIndex < ompTurns.length) {
      const ompTurn = ompTurns[turnIndex];
      if (ompTurn.outputTokens > 0 && ompTurn.durationMs > 0) {
        const durationMs = Math.round(ompTurn.durationMs);
        const tps = Number(((ompTurn.outputTokens * 1000) / ompTurn.durationMs).toFixed(1));
        const seconds = ompTurn.durationMs / 1000;
        const durationFormatted = seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${(seconds % 60).toFixed(1)}s`;
        return {
          threadId, turnId, durationMs, durationFormatted, tokens: ompTurn.outputTokens, tps,
          label: `${tps} tps`,
          badgeText: `${tps} tps · ${ompTurn.outputTokens.toLocaleString()} output tok in ${durationFormatted}`,
          tooltip: `OMP native generation speed: ${ompTurn.outputTokens.toLocaleString()} output tokens in ${durationFormatted} = ${tps} tok/s.`,
        };
      }
    }

    return null;
  }).filter((turn): turn is NonNullable<typeof turn> => turn !== null);
}
