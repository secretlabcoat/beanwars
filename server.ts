import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { createClient } from "redis";
import { BEANS, TICK_HZ, createMatch, resetRound, step, pushTurn, aimHuman, type Sim } from "./sim.ts";

const PORT = Number(process.env.PORT || 10000);
const PUB = path.join(import.meta.dirname, "public");
const COLS = 40, ROWS = 56;
const ROUNDS_OPTS = [1, 3, 5, 7];
let rounds = 3;
let wallsClose = true;
const DIFF_OPTS = ["easy", "normal", "hard"] as const;
type Diff = typeof DIFF_OPTS[number];
let difficulty: Diff = "normal";
let rematchReady = new Set<number>();
let lastAiId: number | null = null;
const DROP_MIN_S = Number(process.env.BW_DROP_MIN) || 60;
const DROP_MAX_S = Number(process.env.BW_DROP_MAX) || 120;
let playTicks = 0;
let nextDropTick = 0;
let lastDrop = 0;

function scheduleDrop(from: number) {
  const lo = Math.max(1, Math.floor(DROP_MIN_S * TICK_HZ));
  const hi = Math.max(lo, Math.floor(DROP_MAX_S * TICK_HZ));
  nextDropTick = from + lo + Math.floor(Math.random() * (hi - lo + 1));
}

function maybeVoiceDrop() {
  if (!sim || sim.phase !== "play") return;
  playTicks++;
  if (playTicks < nextDropTick) return;
  let n = 1 + Math.floor(Math.random() * 2);
  if (n === lastDrop) n = n === 1 ? 2 : 1;
  lastDrop = n;
  const s = JSON.stringify({ t: "drop", n });
  for (const c of clients) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(s);
  scheduleDrop(playTicks);
}

type Client = { ws: WebSocket; id: number | null; order: number; name: string };
const clients = new Set<Client>();
let order = 0;
let admin: number | null = null;
let sim: Sim | null = null;
let timer: NodeJS.Timeout | null = null;
let wait = 0; // ticks to wait (countdown / between rounds)

// ---- top 20 (wins per player name) ----
type Rec = { name: string; wins: number; games: number; bean?: number; beans?: number[] };
let scores: Record<string, Rec> = {};
const SKEY = "bw:scores";
const FILE = path.join(import.meta.dirname, "scores.json");
let kv: ReturnType<typeof createClient> | null = null;
async function loadScores() {
  try { if (fs.existsSync(FILE)) scores = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch {}
  if (process.env.REDIS_URL) {
    try {
      kv = createClient({ url: process.env.REDIS_URL });
      kv.on("error", (e) => console.log("kv error", e.message));
      await kv.connect();
      const v = await kv.get(SKEY);
      if (v) scores = JSON.parse(v);
    } catch (e: any) { console.log("kv unavailable", e.message); kv = null; }
  }
}
function saveScores() {
  const v = JSON.stringify(scores);
  try { fs.writeFileSync(FILE, v); } catch {}
  if (kv) kv.set(SKEY, v).catch(() => {});
}
function favOf(e: Rec): number | undefined {
  const b = e.beans;
  if (b && b.length) {
    let bi = 0;
    for (let i = 1; i < b.length; i++) if ((b[i] || 0) > (b[bi] || 0)) bi = i;
    if ((b[bi] || 0) > 0) return bi;
  }
  return undefined;
}
function top20() {
  return Object.values(scores)
    .sort((a, b) => b.wins - a.wins || a.games - b.games || a.name.localeCompare(b.name))
    .slice(0, 20)
    .map((e) => ({ name: e.name, wins: e.wins, games: e.games, bean: e.bean, fav: favOf(e) }));
}
function recordMatch(s: Sim) {
  for (const r of s.riders) {
    if (!r.human) continue;
    const k = r.name.toLowerCase();
    const e = (scores[k] ||= { name: r.name, wins: 0, games: 0 });
    e.name = r.name; e.games++;
    const bi = r.id - 1;
    e.bean = bi;
    if (!e.beans) e.beans = [0, 0, 0, 0, 0, 0, 0, 0];
    while (e.beans.length < 8) e.beans.push(0);
    e.beans[bi] = (e.beans[bi] || 0) + 1;
    if (s.matchWinner === r.id) e.wins++;
  }
  saveScores();
  const m = JSON.stringify({ t: "top", list: top20() });
  for (const c of clients) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(m);
}

const server = http.createServer((req, res) => {
  let p = (req.url || "/").split("?")[0]!;
  if (p === "/") p = "/index.html";
  const f = path.join(PUB, path.normalize(p));
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end("Not found"); return; }
  const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".mp3": "audio/mpeg", ".jpg": "image/jpeg" };
  res.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});
const wss = new WebSocketServer({ server, path: "/ws" });

const send = (c: Client, m: unknown) => c.ws.readyState === WebSocket.OPEN && c.ws.send(JSON.stringify(m));
const players = () => [...clients].filter((c) => c.id !== null).sort((a, b) => a.order - b.order);

function lobby() {
  const ps = players().map((c) => {
    const rec = scores[c.name.toLowerCase()];
    return { id: c.id, bean: c.id! - 1, name: c.name, fav: rec ? favOf(rec) : undefined };
  });
  for (const c of clients) send(c, { t: "lobby", you: c.id, admin, players: ps, phase: sim ? "playing" : "lobby", rounds, walls: wallsClose, diff: difficulty });
}

function fixAdmin() {
  const ps = players();
  if (admin === null || !ps.some((c) => c.id === admin)) admin = ps[0]?.id ?? null;
}

function broadcastState() {
  if (!sim) return;
  const m = {
    t: "state", cols: sim.cols, rows: sim.rows, grid: Buffer.from(sim.grid).toString("base64"),
    minX: sim.minX, minY: sim.minY, maxX: sim.maxX, maxY: sim.maxY,
    phase: sim.phase, round: sim.round, rounds: sim.rounds, tick: sim.tick, wait: Math.ceil(wait / TICK_HZ),
    winner: sim.winner, matchWinner: sim.matchWinner,
    rematchReady: [...rematchReady],
    riders: sim.riders.map((r) => ({ id: r.id, name: r.name, x: r.x, y: r.y, dir: r.dir, alive: r.alive, score: r.score })),
  };
  const s = JSON.stringify(m);
  for (const c of clients) if (c.ws.readyState === WebSocket.OPEN) c.ws.send(s);
}

function tick() {
  if (!sim) return;
  if (sim.phase === "match-end") { broadcastState(); return; }
  if (wait > 0) {
    wait--;
    if (wait === 0) {
      if (sim.phase === "countdown") sim.phase = "play";
      else if (sim.phase === "round-end") { sim.round++; resetRound(sim); sim.phase = "countdown"; wait = 3 * TICK_HZ; }
    }
  } else if (sim.phase === "play") {
    step(sim);
    if (sim.phase === "play") maybeVoiceDrop();
    if (sim.phase === "round-end") wait = 3 * TICK_HZ;
    if (sim.phase === "match-end") { rematchReady.clear(); recordMatch(sim); }
  }
  broadcastState();
}

function startMatch(isRematch = false) {
  const ps = players();
  if (!ps.length) return;
  if (sim && !(isRematch && sim.phase === "match-end")) return;
  if (sim) {
    if (timer) clearInterval(timer);
    timer = null;
    sim = null;
  }
  rematchReady.clear();
  const list: { id: number; name: string; ai?: boolean }[] = ps.map((c) => ({ id: c.id!, name: c.name }));
  if (list.length === 1) {
    const taken = new Set(list.map((p) => p.id));
    let pick: number | null = null;
    if (isRematch && lastAiId && !taken.has(lastAiId)) pick = lastAiId - 1;
    if (pick === null) {
      const free = BEANS.map((_, i) => i).filter((i) => !taken.has(i + 1));
      pick = free[Math.floor(Math.random() * free.length)] ?? 0;
    }
    lastAiId = pick + 1;
    list.push({ id: lastAiId, name: "AI " + BEANS[pick]!.name, ai: true });
  } else {
    lastAiId = null;
  }
  sim = createMatch({ cols: COLS, rows: ROWS, players: list, skill: difficulty, rounds, wallsClose });
  playTicks = 0; lastDrop = 0; scheduleDrop(0);
  wait = 3 * TICK_HZ;
  timer = setInterval(tick, 1000 / TICK_HZ);
  lobby();
  broadcastState();
}

function endMatch() {
  if (timer) clearInterval(timer);
  timer = null; sim = null;
  rematchReady.clear();
  lobby();
}

wss.on("connection", (ws) => {
  const c: Client = { ws, id: null, order: order++, name: "" };
  clients.add(c);
  send(c, { t: "top", list: top20() });
  lobby();
  ws.on("message", (raw) => {
    let m: any;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.t === "join" && c.id === null && !sim) {
      const b = Number(m.bean);
      if (!(b >= 0 && b < BEANS.length) || players().some((p) => p.id === b + 1)) { lobby(); return; }
      c.id = b + 1; c.order = order++;
      c.name = String(m.name || "").replace(/[<>]/g, "").trim().slice(0, 14) || BEANS[b]!.name;
      fixAdmin(); lobby();
    } else if (m.t === "leave" && c.id !== null && (!sim || sim.phase === "match-end")) {
      rematchReady.delete(c.id);
      c.id = null; fixAdmin();
      if (sim && sim.phase === "match-end") {
        if (!players().length) endMatch();
        else { broadcastState(); lobby(); }
      } else lobby();
    } else if (m.t === "start" && c.id !== null && c.id === admin) startMatch();
    else if (m.t === "rounds" && c.id !== null && c.id === admin && !sim) {
      const n = Number(m.n);
      if (ROUNDS_OPTS.includes(n)) { rounds = n; lobby(); }
    } else if (m.t === "walls" && c.id !== null && c.id === admin && !sim) {
      if (m.on === true || m.on === false) { wallsClose = m.on; lobby(); }
    } else if (m.t === "diff" && c.id !== null && c.id === admin && !sim) {
      if (DIFF_OPTS.includes(m.d)) { difficulty = m.d; lobby(); }
    } else if (m.t === "rematch" && sim && sim.phase === "match-end" && c.id !== null) {
      if (c.id === admin) startMatch(true);
      else { rematchReady.add(c.id); broadcastState(); }
    } else if (m.t === "tolobby" && sim && sim.phase === "match-end" && c.id !== null) {
      endMatch();
    }
    else if (m.t === "turn" && sim && c.id !== null && (m.d === 1 || m.d === -1)) pushTurn(sim, c.id, m.d);
    else if (m.t === "aim" && sim && c.id !== null) aimHuman(sim, c.id, Number(m.dir));
  });
  ws.on("close", () => {
    clients.delete(c);
    if (sim && c.id !== null) { const r = sim.riders.find((r) => r.id === c.id); if (r) r.alive = false; }
    fixAdmin();
    if (sim && !players().length) endMatch();
    lobby();
  });
});

setInterval(() => { for (const c of clients) if (c.ws.readyState === WebSocket.OPEN) c.ws.ping(); }, 25000);
loadScores().then(() => server.listen(PORT, () => console.log("Beanwars on", PORT)));
