// Snake Clock for the BUSY Bar.
//
// The time stands somewhere on the panel, and a snake crawls around it eating apples. Near the
// end of the minute it runs into the digits, blinks, and at :00 the next minute starts over with
// the new time in a new place and a short snake.
//
// A minute is planned ahead, move by move, in small slices between frames: the next minute is
// known in advance, so its plan is ready before it starts. Playing a plan is cheap: one 72x16
// XPM bitmap per step.

import manifest from "./appmeta/manifest.json";

const APP = manifest.id;
const API = "http://localhost/api";

// ---- planner: from here to "end planner" also runs on the Mac (tools/check.mjs) -------------

const W = 72, H = 16, N = W * H;
const DIGIT_W = 4, DIGIT_H = 7;
const FAR = 32767;
/** The snake hits the digits at this point of the minute, ms; the rest of the minute it blinks. */
const CRASH_AT = 59000;
/** In the last this many ms of the snake's run, the next apple is the last one: the bait. */
const BAIT_MS = 8000;
/** With this few steps to the bait, the next apple is put where the snake gets it in time. */
const LAST_RUN = 60;
/** The bait comes anyway once the snake is this many spare steps from crashing. */
const BAIT_LATE = 15;
/** While it has time to spare, the snake keeps about this far from the bait, looking for a way in. */
const CIRCLE = 7;
/** A snake starting later than this many steps before the crash is not worth showing. */
const MIN_RUN = 20;
const DFS_NODES = 2000;
const DFS_TRIES = 8;

/** Square digits with filled corners, 4x7, built from segments; "1" is a column with a flag. */
const SEGMENTS = ["abcdef", "bc", "abged", "abgcd", "fgbc", "afgcd", "afgedc", "abc", "abcdefg", "abcdfg"];
const GLYPHS: Uint8Array[] = SEGMENTS.map((segs, n) => {
  const g = new Uint8Array(DIGIT_W * DIGIT_H);
  const fill = (x: number, y: number, w: number, h: number): void => {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) g[j * DIGIT_W + i] = 1;
  };
  if (n === 1) {
    fill(1, 0, 1, DIGIT_H);
    fill(0, 0, 1, 1);
    return g;
  }
  for (let k = 0; k < segs.length; k++) {
    const s = segs[k];
    if (s === "a") fill(0, 0, 4, 1);
    else if (s === "g") fill(0, 3, 4, 1);
    else if (s === "d") fill(0, 6, 4, 1);
    else if (s === "f") fill(0, 0, 1, 4);
    else if (s === "b") fill(3, 0, 1, 4);
    else if (s === "e") fill(0, 3, 1, 4);
    else fill(3, 3, 1, 4);
  }
  return g;
});

/** Neighbours: right, down, left, up; -1 off the panel. The opposite of d is d ^ 2. */
const NB = new Int16Array(N * 4);
for (let c = 0; c < N; c++) {
  const x = c % W, y = (c / W) | 0;
  NB[c * 4] = x < W - 1 ? c + 1 : -1;
  NB[c * 4 + 1] = y < H - 1 ? c + W : -1;
  NB[c * 4 + 2] = x > 0 ? c - 1 : -1;
  NB[c * 4 + 3] = y > 0 ? c - W : -1;
}

interface Face {
  text: string;
  /** The rectangle the time takes: the snake never goes in, except to crash. */
  x: number;
  y: number;
  w: number;
  box: Uint8Array;
  lit: Uint8Array;
  /** Steps from a cell to the nearest lit pixel it can crash into. Filled in by the planner, a
   * slice at a time. */
  dist: Int16Array;
}

/** "12:34" or "9:41": a digit takes 5 columns with its gap, the colon 2. */
function textWidth(text: string): number {
  let w = 0;
  for (let i = 0; i < text.length; i++) w += text[i] === ":" ? 2 : 5;
  return w - 1;
}

function makeFace(text: string, rnd: () => number): Face {
  const w = textWidth(text);
  // flush with an edge, or at least two cells off it: no one-cell corridors along the panel
  const place = (span: number): number => {
    const opts = [0, span];
    for (let v = 2; v <= span - 2; v++) opts.push(v);
    return opts[(rnd() * opts.length) | 0];
  };
  const fx = place(W - w), fy = place(H - DIGIT_H);
  const box = new Uint8Array(N), lit = new Uint8Array(N);
  for (let y = fy; y < fy + DIGIT_H; y++) for (let x = fx; x < fx + w; x++) box[y * W + x] = 1;
  let x = fx;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ":") {
      lit[(fy + 1) * W + x] = lit[(fy + 4) * W + x] = 1;
      x += 2;
      continue;
    }
    const g = GLYPHS[+text[i]];
    for (let j = 0; j < DIGIT_H; j++) for (let k = 0; k < DIGIT_W; k++) if (g[j * DIGIT_W + k]) lit[(fy + j) * W + x + k] = 1;
    x += 5;
  }
  return { text, x: fx, y: fy, w, box, lit, dist: new Int16Array(N).fill(FAR) };
}

// The bar runs this a few thousand times slower than a laptop: a search over the panel takes a
// few hundred ms there. Every search can stop when its time is up and go on in the next slice.

/** A best-first search from the head of a snake, one at a time. Cells are taken by the steps so
 * far plus the steps left as the crow flies, newest first among equals, so it heads for the goal
 * and runs straight where it can: a few dozen cells instead of the whole panel. The path is not
 * always the shortest, and needs not be. A body cell k from the tail is gone after k + 1 steps,
 * so a head that gets there later may pass. */
const CX = new Int16Array(N), CY = new Int16Array(N);
for (let c = 0; c < N; c++) { CX[c] = c % W; CY[c] = (c / W) | 0; }
const MAXF = N + W + H;
/** Cells waiting, as a list per f = steps + estimate: bucket[f] is the first, link[c] the next. */
const bucket = new Int16Array(MAXF);
const link = new Int16Array(N);
const prev = new Int16Array(N);
const depth = new Int16Array(N);
const seen = new Int32Array(N);
const occK = new Int16Array(N);
const occS = new Int32Array(N);
let stamp = 0;
let owner: object | null = null;
let sGoal = -1, sLit: Uint8Array | null = null, sAvoid = -1, sBox: Uint8Array = new Uint8Array(0);
let sF = 0, sFound = -1, sStart = 0;

function searchBegin(who: object, f: Face, body: number[], goal: number, lit: Uint8Array | null, avoid: number): void {
  owner = who;
  stamp++;
  for (let k = 0; k < body.length; k++) { occK[body[k]] = k + 1; occS[body[k]] = stamp; }
  sStart = body[body.length - 1];
  bucket.fill(-1);
  sF = goal >= 0 ? Math.abs(CX[sStart] - CX[goal]) + Math.abs(CY[sStart] - CY[goal]) : 0;
  bucket[sF] = sStart;
  link[sStart] = -1;
  seen[sStart] = stamp;
  depth[sStart] = 0;
  sFound = -1;
  sGoal = goal;
  sLit = lit;
  sAvoid = avoid;
  sBox = f.box;
}

/** Go on until the goal is found, the cells run out (true) or the time is up (false). */
function searchRun(until: number): boolean {
  const box = sBox, lit = sLit, goal = sGoal, avoid = sAvoid, st = stamp;
  const gx = goal >= 0 ? CX[goal] : 0, gy = goal >= 0 ? CY[goal] : 0;
  let f = sF, n = 0;
  while (true) {
    while (f < MAXF && bucket[f] < 0) f++;
    if (f >= MAXF) { sF = f; return true; }
    if ((++n & 15) === 0 && Date.now() >= until) { sF = f; return false; }
    const u = bucket[f];
    bucket[f] = link[u];
    const tt = depth[u] + 1, b = u * 4;
    for (let k = 0; k < 4; k++) {
      const v = NB[b + k];
      if (v < 0 || seen[v] === st) continue;
      if (occS[v] === st && occK[v] > tt) continue;
      if (v === goal || (lit !== null && lit[v] === 1)) { prev[v] = u; sFound = v; sF = f; return true; }
      if (box[v] === 1 || v === avoid) continue;
      seen[v] = st;
      prev[v] = u;
      depth[v] = tt;
      const fv = goal >= 0 ? tt + Math.abs(CX[v] - gx) + Math.abs(CY[v] - gy) : tt;
      link[v] = bucket[fv];
      bucket[fv] = v;
    }
  }
}

function searchPath(): number[] | null {
  if (sFound < 0) return null;
  const path: number[] = [];
  for (let c = sFound; c !== sStart; c = prev[c]) path.push(c);
  return path.reverse();
}

interface Dfs {
  body: number[];
  occ: Uint8Array;
  path: number[];
  /** The tail each step dropped. */
  popped: number[];
  order: number[][];
  idx: number[];
  nodes: number;
}

// stages of a plan, and what the search is doing for the feeding stage
const Stage = { Dist: 0, Place: 1, Feed: 2, Bait: 3, BaitDist: 4, End: 5, Late: 6 };
const Task = { None: 0, Apple: 1, Safe: 2, Tail: 3 };

interface Plan {
  face: Face;
  /** Step of heads[0]; a step is stepMs long and step 0 starts the minute. */
  start: number;
  /** The step the head goes into the digits. */
  crash: number;
  /** The snake before heads[0], tail first; empty until placed, and when there is no snake. */
  body0: number[];
  /** Where the head is after each step. */
  heads: number[];
  /** Apples in order, and the step index (into heads) each shows from; -1 is no apple. Each one
   * stays until the next shows, or until the snake eats it. */
  apples: number[];
  appleFrom: number[];
  done: boolean;
  // the planner's own state
  rnd: () => number;
  stage: number;
  body: number[];
  apple: number;
  /** With this few steps left, the next apple is the last one: the bait in the digits. */
  baitAt: number;
  /** The lit pixel the snake hits, next to the bait. */
  target: number;
  /** Steps from a cell to the target. */
  tDist: Int16Array | null;
  /** A distance pass: its queue, and where it is. */
  dHead: number;
  dTail: number;
  dQueue: Int16Array;
  task: number;
  pending: number[] | null;
  dfs: Dfs | null;
  tries: number;
}

const remaining = (p: Plan): number => p.crash - (p.start + p.heads.length) + 1;
const manhattan = (a: number, b: number): number => Math.abs(CX[a] - CX[b]) + Math.abs(CY[a] - CY[b]);

/** At least this many steps from c to a crash, for a snake that has r steps left: a way to a
 * pixel is always odd or always even in length, so the nearest pixel may not do and the next
 * one is a step further at least. */
const crashDist = (f: Face, c: number, r: number): number => f.dist[c] + ((f.dist[c] ^ r) & 1);

function showApple(p: Plan, c: number): void {
  p.apple = c;
  p.apples.push(c);
  p.appleFrom.push(p.heads.length);
}

/** A new apple, between minD and maxD cells from the head as the crow flies. */
function spawnApple(p: Plan, minD: number, maxD: number): void {
  const head = p.body[p.body.length - 1];
  for (let i = 0; i < 300; i++) {
    const c = (p.rnd() * N) | 0;
    if (p.face.box[c] || p.body.indexOf(c) >= 0) continue;
    const m = manhattan(c, head);
    // the range may have no free cell: after 200 tries any distance will do
    if (m < 6 || (i < 200 && (m < minD || m > maxD))) continue;
    showApple(p, c);
    return;
  }
  showApple(p, -1);
}

function append(p: Plan, c: number): void {
  p.heads.push(c);
  p.body.push(c);
  if (c !== p.apple) { p.body.shift(); return; }
  // eaten: late in the minute the next apple is the bait
  const r = remaining(p);
  if (r <= p.baitAt) { showApple(p, -1); p.stage = Stage.Bait; }
  // the one before the bait: near enough to be eaten in time, far enough to be eaten late
  else if (r <= p.baitAt + LAST_RUN) spawnApple(p, r - p.baitAt + 2, r - ((p.baitAt * 0.6) | 0));
  else spawnApple(p, 0, FAR);
}

/** A plan for the minute with this text, starting at step start. Cheap: the work is in advance(). */
function newPlan(text: string, stepMs: number, start: number, rnd: () => number): Plan {
  const crash = Math.floor(CRASH_AT / stepMs);
  return {
    face: makeFace(text, rnd), start, crash, body0: [], heads: [], apples: [], appleFrom: [], done: crash - start < MIN_RUN,
    rnd, stage: Stage.Dist, body: [], apple: -1, baitAt: Math.floor(BAIT_MS / stepMs), target: -1, tDist: null,
    dHead: 0, dTail: 0, dQueue: new Int16Array(N), task: Task.None, pending: null, dfs: null, tries: 0,
  };
}

/** Breadth-first distances from the cells already queued, through the free cells; true when done. */
function spread(p: Plan, d: Int16Array, until: number): boolean {
  const f = p.face, q = p.dQueue;
  let h = p.dHead, t = p.dTail, n = 0;
  while (h < t) {
    if ((++n & 15) === 0 && Date.now() >= until) break;
    const u = q[h++], du = d[u] + 1, b = u * 4;
    for (let k = 0; k < 4; k++) {
      const v = NB[b + k];
      if (v < 0 || f.box[v] === 1 || d[v] !== FAR) continue;
      d[v] = du;
      q[t++] = v;
    }
  }
  p.dHead = h;
  p.dTail = t;
  return h >= t;
}

/** Distances to the digits, from every pixel the snake can crash into. */
function distances(p: Plan, until: number): void {
  const f = p.face, d = f.dist;
  if (p.dTail === 0) {
    // a crash target is a lit pixel with a free cell next to it
    for (let y = f.y; y < f.y + DIGIT_H; y++) {
      for (let x = f.x; x < f.x + f.w; x++) {
        const c = y * W + x;
        if (!f.lit[c]) continue;
        for (let k = 0; k < 4; k++) {
          const v = NB[c * 4 + k];
          if (v >= 0 && !f.box[v]) { d[c] = 0; p.dQueue[p.dTail++] = c; break; }
        }
      }
    }
  }
  if (spread(p, d, until)) p.stage = Stage.Place;
}

/** A short snake somewhere with room ahead and time enough to reach the digits. */
function place(p: Plan): void {
  const f = p.face, r = p.crash - p.start + 1;
  p.stage = Stage.Feed;
  for (let i = 0; i < 500; i++) {
    const head = (p.rnd() * N) | 0, d = (p.rnd() * 4) | 0;
    const back = d ^ 2;
    const mid = NB[head * 4 + back], tail = mid >= 0 ? NB[mid * 4 + back] : -1;
    if (tail < 0 || f.box[head] || f.box[mid] || f.box[tail]) continue;
    let ok = true, c = head;
    for (let k = 0; k < 4 && ok; k++) { c = NB[c * 4 + d]; ok = c >= 0 && !f.box[c]; }
    if (!ok || crashDist(f, head, r) > r - 12) continue;
    p.body0 = [tail, mid, head];
    p.body = p.body0.slice();
    // a snake started late in the minute goes for the bait at once
    if (r <= p.baitAt) { showApple(p, -1); p.stage = Stage.Bait; }
    else spawnApple(p, 0, FAR);
    return;
  }
  p.done = true;
}

/** Eat apples: a way to the apple, then a check that the snake can still reach its own tail
 * after eating it (then it cannot be trapped). With no safe way, follow the tail for a step.
 * If time runs short before the last apple is eaten, the bait takes its place. */
function feed(p: Plan, until: number): void {
  const f = p.face;
  const short = (): boolean => {
    const r = remaining(p);
    return r - crashDist(f, p.body[p.body.length - 1], r) <= BAIT_LATE;
  };
  // another plan used the search in between: start this task again
  if (p.task !== Task.None && owner !== p) p.task = Task.None;
  if (p.task === Task.None) {
    if (short()) { p.stage = Stage.Bait; return; }
    if (p.apple >= 0) { searchBegin(p, f, p.body, p.apple, null, -1); p.task = Task.Apple; }
    else { searchBegin(p, f, p.body, p.body[0], null, -1); p.task = Task.Tail; }
  }
  if (!searchRun(until)) return;
  if (p.task === Task.Apple) {
    const path = searchPath();
    if (path) {
      // after eating, the snake is one longer and its tail has not moved on the last step
      const after = p.body.concat(path).slice(path.length - 1);
      p.pending = path;
      searchBegin(p, f, after, after[0], null, -1);
      p.task = Task.Safe;
    } else {
      searchBegin(p, f, p.body, p.body[0], null, -1);
      p.task = Task.Tail;
    }
    return;
  }
  if (p.task === Task.Safe) {
    if (sFound >= 0) {
      const path = p.pending as number[];
      p.pending = null;
      p.task = Task.None;
      for (let i = 0; i < path.length && p.stage === Stage.Feed; i++) {
        if (short()) { p.stage = Stage.Bait; return; }
        append(p, path[i]);
      }
      return;
    }
    p.pending = null;
    searchBegin(p, f, p.body, p.body[0], null, -1);
    p.task = Task.Tail;
    return;
  }
  // Task.Tail
  const path = searchPath();
  p.task = Task.None;
  if (path) append(p, path[0]);
  else p.stage = Stage.Bait;
}

/** The last apple goes into a gap in the time, between digits or inside one, a few cells in from
 * the edge of the clock. The snake goes for the gap and turns in a cell too early: into the lit
 * pixel next to it. */
function bait(p: Plan): void {
  const f = p.face, head = p.body[p.body.length - 1], r = remaining(p);
  // a gap: a column of dark cells open at the top or bottom edge of the clock, with a lit
  // pixel beside its mouth that the snake can run into from outside
  const spots: number[] = [];
  for (let side = 0; side < 2; side++) {
    const edge = side === 0 ? f.y : f.y + DIGIT_H - 1, out = side === 0 ? edge - 1 : edge + 1, dy = side === 0 ? 1 : -1;
    if (out < 0 || out >= H) continue;
    for (let x = f.x; x < f.x + f.w; x++) {
      if (f.lit[edge * W + x]) continue;
      let depth = 0;
      while (depth < DIGIT_H && !f.lit[(edge + dy * depth) * W + x]) depth++;
      if (depth < 3) continue;
      const apple = (edge + dy * (2 + ((p.rnd() * Math.min(2, depth - 2)) | 0))) * W + x;
      for (const tx of [x - 1, x + 1]) {
        if (tx < f.x || tx >= f.x + f.w || !f.lit[edge * W + tx]) continue;
        spots.push(apple, edge * W + tx, out * W + tx);
      }
    }
  }
  // one the snake has time to reach, the farther the better (it gets there with less to spare)
  let best = -1, bestScore = -FAR;
  for (let i = 0; i < spots.length; i += 3) {
    const m = manhattan(head, spots[i + 2]) + 1;
    // a way to a cell is always odd or always even in length: the side of the gap that fits
    const sc = (m <= r - 4 ? m + p.rnd() * 20 : -m) - ((m ^ r) & 1) * 1000;
    if (sc > bestScore) { bestScore = sc; best = i; }
  }
  const d = new Int16Array(N).fill(FAR);
  p.tDist = d;
  p.dHead = p.dTail = 0;
  if (best >= 0) {
    showApple(p, spots[best]);
    p.target = spots[best + 1];
    d[p.target] = 0;
    p.dQueue[p.dTail++] = p.target;
  } else {
    // no gap: any lit pixel, and no apple
    p.target = -1;
    for (let c = 0; c < N; c++) if (f.dist[c] === 0) { d[c] = 0; p.dQueue[p.dTail++] = c; }
  }
  p.stage = Stage.BaitDist;
}

function baitDist(p: Plan, until: number): void {
  if (!spread(p, p.tDist as Int16Array, until)) return;
  // a way to the target is always odd or always even in length
  const head = p.body[p.body.length - 1], dh = (p.tDist as Int16Array)[head];
  if ((dh ^ remaining(p)) & 1) p.crash--;
  p.stage = Stage.End;
}

/** Where the head may go next, best first: on straight, away from its own body, keeping its
 * distance from the bait while there is time to spare (looking for a way in), and a little
 * random so no two minutes end the same. */
function dfsOptions(p: Plan, occ: Uint8Array, c: number, from: number, r: number): number[] {
  const td = p.tDist as Int16Array;
  let d = 0;
  for (; d < 4; d++) if (NB[from * 4 + d] === c) break;
  const out: number[] = [], score: number[] = [];
  const want = Math.min(r - 1, CIRCLE);
  for (const k of [d, (d + 1) & 3, (d + 3) & 3]) {
    const v = NB[c * 4 + k];
    if (v < 0) continue;
    let touch = 0;
    for (let j = 0; j < 4; j++) { const u = NB[v * 4 + j]; if (u >= 0 && u !== c && occ[u]) touch++; }
    const sc = (k === d ? 1.2 : 0) - touch - 0.3 * Math.abs(td[v] - want) + p.rnd();
    let i = out.length;
    while (i > 0 && score[i - 1] < sc) i--;
    out.splice(i, 0, v);
    score.splice(i, 0, sc);
  }
  return out;
}

/** The last stretch: exactly the steps left, ending in the target, by depth-first search with
 * the distance to the target as the bound. */
function endgame(p: Plan, until: number): void {
  const f = p.face, r0 = remaining(p), td = p.tDist as Int16Array;
  if (!p.dfs) {
    const body = p.body.slice(), occ = new Uint8Array(N);
    for (let k = 0; k < body.length; k++) occ[body[k]]++;
    p.dfs = { body, occ, path: [], popped: [], order: [dfsOptions(p, occ, body[body.length - 1], body[body.length - 2], r0)], idx: [0], nodes: 0 };
  }
  const s = p.dfs, body = s.body, occ = s.occ, path = s.path, popped = s.popped, order = s.order, idx = s.idx;
  let ok = false, n = 0;
  while (true) {
    if (++s.nodes > DFS_NODES) break;
    if ((++n & 15) === 0 && Date.now() >= until) return;
    const d = path.length;
    if (idx[d] >= order[d].length) {
      if (d === 0) break;
      order.pop();
      idx.pop();
      const c = path.pop() as number;
      body.pop();
      occ[c]--;
      const t = popped.pop() as number;
      body.unshift(t);
      occ[t]++;
      continue;
    }
    const c = order[d][idx[d]++], r = r0 - d - 1;
    if (r === 0) {
      if (td[c] === 0) { path.push(c); ok = true; break; }
      continue;
    }
    if (f.box[c] || td[c] > r || ((td[c] ^ r) & 1)) continue;
    if (occ[c] !== 0 && !(c === body[0] && occ[c] === 1)) continue;
    const t = body.shift() as number;
    occ[t]--;
    popped.push(t);
    const from = body[body.length - 1];
    body.push(c);
    occ[c]++;
    path.push(c);
    order.push(dfsOptions(p, occ, c, from, r));
    idx.push(0);
  }
  p.dfs = null;
  if (ok) {
    for (let i = 0; i < path.length; i++) append(p, path[i]);
    p.done = true;
    return;
  }
  // no luck: aim two steps earlier (a way there is always odd or always even)
  if (++p.tries < DFS_TRIES && r0 > td[p.body[p.body.length - 1]] + 2) { p.crash -= 2; return; }
  // no exact way found: crash as soon as it can, and blink a little longer
  p.stage = Stage.Late;
  if (p.target >= 0) searchBegin(p, f, p.body, p.target, null, -1);
  else searchBegin(p, f, p.body, -1, f.lit, -1);
}

function late(p: Plan, until: number): void {
  if (owner !== p) {
    if (p.target >= 0) searchBegin(p, p.face, p.body, p.target, null, -1);
    else searchBegin(p, p.face, p.body, -1, p.face.lit, -1);
  }
  if (!searchRun(until)) return;
  const path = searchPath();
  if (path) for (let i = 0; i < path.length; i++) append(p, path[i]);
  p.crash = p.start + p.heads.length - 1;
  p.done = true;
}

/** Plan on until the clock passes until (always a little, however late it is). */
function advance(p: Plan, until: number): void {
  do {
    if (p.done) return;
    if (p.stage === Stage.Dist) distances(p, until);
    else if (p.stage === Stage.Place) place(p);
    else if (p.stage === Stage.Feed) feed(p, until);
    else if (p.stage === Stage.Bait) bait(p);
    else if (p.stage === Stage.BaitDist) baitDist(p, until);
    else if (p.stage === Stage.End) endgame(p, until);
    else late(p, until);
  } while (Date.now() < until);
}

// ---- end planner -----------------------------------------------------------------------------

// ---- drawing ---------------------------------------------------------------------------------

// the apple's glow: 16 shades of its red, dark to full
const RED = [0xe6, 0x32, 0x32];
const SHADES = 16;
const shade = (k: number): string => "#" + RED.map((v) => Math.round(v * k).toString(16).padStart(2, "0")).join("").toUpperCase();
// the head's glow: four shades of its green; the crash: six shades of yellow
const GREEN = [0x9b, 0xff, 0x6e];
const GREENS = [0.1, 0.18, 0.26, 0.34].map((k) => "#" + GREEN.map((v) => Math.round(v * k).toString(16).padStart(2, "0")).join("").toUpperCase());
const YELLOW = [0xff, 0xd2, 0x4b];
const FLASH = [0.06, 0.12, 0.2, 0.3, 0.45, 0.65].map((k) => "#" + YELLOW.map((v) => Math.round(v * k).toString(16).padStart(2, "0")).join("").toUpperCase());
const PALETTE = ["none", "#EBEBE1", "#3CC346", "#9BFF6E", "#E63232", ...Array.from({ length: SHADES }, (_, i) => shade((i + 1) / SHADES)), ...GREENS, ...FLASH];
const SYMBOLS = ".dsha0123456789ABCDEFGHIJKLMNOP";
/** The symbol of the head's green at brightness k, 0.1..0.34. */
const GREEN_AT = (k: number): number => SYMBOLS.charCodeAt(21 + Math.max(0, Math.min(3, Math.round((k - 0.1) / 0.08))));
/** The crash glow's yellow at brightness k, 0..0.65 (0 is none). */
const FLASH_AT = (k: number): number => {
  if (k < 0.04) return 0;
  let i = 0;
  while (i < 5 && Math.abs([0.06, 0.12, 0.2, 0.3, 0.45, 0.65][i + 1] - k) < Math.abs([0.06, 0.12, 0.2, 0.3, 0.45, 0.65][i] - k)) i++;
  return SYMBOLS.charCodeAt(25 + i);
};
const [EMPTY, DIGIT, SNAKE, HEAD] = [0, 1, 2, 3].map((i) => SYMBOLS.charCodeAt(i));
/** The symbol of the red at brightness k, 0..1. */
const RED_AT = (k: number): number => SYMBOLS.charCodeAt(5 + Math.max(0, Math.min(SHADES - 1, Math.round(k * SHADES) - 1)));
const HEAD_XPM = ["! XPM2", W + " " + H + " " + PALETTE.length + " 1", ...PALETTE.map((c, i) => SYMBOLS[i] + " c " + c), ""].join("\\n");
// The picture is kept as XPM text, row after row with an escaped "\n" between: a loop over the
// whole panel costs over 100 ms on the bar, so a frame only rewrites the cells that change.
const out: number[] = new Array(N + (H - 1) * 2).fill(EMPTY);
for (let y = 1; y < H; y++) { out[y * (W + 2) - 2] = 92; out[y * (W + 2) - 1] = 110; }
const at = (c: number): number => c + ((c / W) | 0) * 2;
let shownFace: Face | null = null;
/** Cells painted with the snake or the apple, to put back next frame. */
let painted: number[] = [];

/** The apple breathes once every PULSE_MS, and flares up for FLARE_MS when it appears. */
const PULSE_MS = 1600, FLARE_MS = 500;
/** Apple, side and corner brightness `age` ms after the apple appeared. */
function glowAt(age: number): number[] {
  const u = 0.5 - 0.5 * Math.cos((2 * Math.PI * age) / PULSE_MS);
  const flare = age < FLARE_MS ? 1 - age / FLARE_MS : 0;
  return [RED_AT(0.75 + 0.25 * Math.max(u, flare)), RED_AT(0.15 + 0.2 * u + 0.3 * flare), RED_AT(0.06 + 0.08 * u + 0.15 * flare)];
}
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]], CORNERS = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
/** The head's glow, side and corner, breathing with the apple's. */
function headGlowAt(t: number): number[] {
  const u = 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / PULSE_MS);
  return [GREEN_AT(0.26 + 0.08 * u), GREEN_AT(0.1 + 0.08 * u)];
}
/** The crash: a yellow glow around the impact, like the apple's and the head's but wider. It
 * flares up for FLASH_MS, then breathes until the minute ends, and stays on the side the snake
 * came from: the digit it hit is a wall. */
const FLASH_MS = 500, FLASH_R = 3;
const FLASH_D = [0, 0.65, 0.3, 0.12];
function flashAt(d: number, age: number): number {
  const flare = age < FLASH_MS ? 1 - age / FLASH_MS : 0;
  const u = 0.5 - 0.5 * Math.cos((2 * Math.PI * age) / PULSE_MS);
  return FLASH_AT(FLASH_D[d] * (0.55 + 0.2 * u + 0.45 * flare));
}

function paint(f: Face, body: number[], apple: number, snake: boolean, glow: number[], headGlow: number[] | null, crash: number, crashFrom: number, crashAge: number): string {
  // the crashed head covers a lit pixel: put the digit back under it
  for (let i = 0; i < painted.length; i++) out[at(painted[i])] = shownFace && shownFace.lit[painted[i]] ? DIGIT : EMPTY;
  painted = [];
  if (shownFace !== f) {
    const old = shownFace;
    if (old) for (let y = old.y; y < old.y + DIGIT_H; y++) for (let x = old.x; x < old.x + old.w; x++) out[at(y * W + x)] = EMPTY;
    for (let y = f.y; y < f.y + DIGIT_H; y++) for (let x = f.x; x < f.x + f.w; x++) if (f.lit[y * W + x]) out[at(y * W + x)] = DIGIT;
    shownFace = f;
  }
  if (apple >= 0) {
    out[at(apple)] = glow[0];
    painted.push(apple);
    // the glow only on dark cells: the time and the snake stay on top of it
    const ax = apple % W, ay = (apple / W) | 0;
    for (const [ring, k] of [[SIDES, 1], [CORNERS, 2]] as [number[][], number][]) {
      for (const [dx, dy] of ring) {
        const x = ax + dx, y = ay + dy, c = y * W + x;
        if (x < 0 || x >= W || y < 0 || y >= H || f.lit[c]) continue;
        out[at(c)] = glow[k];
        painted.push(c);
      }
    }
  }
  // glow and flash only on dark cells, under the snake
  const dark = (x: number, y: number): number => (x < 0 || x >= W || y < 0 || y >= H || f.lit[y * W + x] ? -1 : y * W + x);
  if (snake && headGlow && body.length) {
    const hx = body[body.length - 1] % W, hy = (body[body.length - 1] / W) | 0;
    for (const [ring, k] of [[SIDES, 0], [CORNERS, 1]] as [number[][], number][]) {
      for (const [dx, dy] of ring) {
        const c = dark(hx + dx, hy + dy);
        if (c >= 0 && out[at(c)] === EMPTY) { out[at(c)] = headGlow[k]; painted.push(c); }
      }
    }
  }
  if (crash >= 0 && crashAge >= 0) {
    const cx = crash % W, cy = (crash / W) | 0;
    // the way the snake was heading: nothing goes past the wall it hit
    const mx = crashFrom >= 0 ? cx - (crashFrom % W) : 0, my = crashFrom >= 0 ? cy - ((crashFrom / W) | 0) : 0;
    for (let dy = -FLASH_R; dy <= FLASH_R; dy++) {
      for (let dx = -FLASH_R; dx <= FLASH_R; dx++) {
        if (dx * mx + dy * my > 0) continue;
        const d = Math.abs(dx) + Math.abs(dy), c = d && d <= FLASH_R ? dark(cx + dx, cy + dy) : -1;
        const sym = c >= 0 ? flashAt(d, crashAge) : 0;
        if (sym) { out[at(c)] = sym; painted.push(c); }
      }
    }
  }
  if (snake) {
    for (let k = 0; k < body.length; k++) { out[at(body[k])] = SNAKE; painted.push(body[k]); }
    if (body.length) out[at(body[body.length - 1])] = HEAD;
  }
  return HEAD_XPM + String.fromCharCode.apply(null, out);
}

async function draw(body: string): Promise<void> {
  const r = await fetch(`${API}/display/draw`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  if (!r.ok) throw new Error(`draw: HTTP ${r.status}`);
}
function clear(): Promise<unknown> {
  return fetch(`${API}/display/draw`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ application_name: APP }) });
}

async function readSettings(): Promise<Record<string, unknown> | null> {
  try {
    const r = await fetch(`${API}/apps/settings?app_id=${encodeURIComponent(APP)}`);
    if (r.ok) return ((await r.json()) as { values?: Record<string, unknown> }).values ?? null;
  } catch (e) {}
  return null;
}

/** The runtime fixes Date's time zone when the app starts; the bar's own zone is read instead,
 * so a zone change or a DST switch shows without a restart. */
let zoneS = -new Date().getTimezoneOffset() * 60;
async function readZone(): Promise<void> {
  try {
    const r = await fetch(`${API}/time/timezone`);
    const m = r.ok ? /^([+-])(\d\d):(\d\d)$/.exec(((await r.json()) as { offset?: string }).offset ?? "") : null;
    if (m) zoneS = (m[1] === "-" ? -1 : 1) * (+m[2] * 3600 + +m[3] * 60);
  } catch (e) {}
}

declare const busy: { display?: { clear?: (display: string) => void } } | undefined;
/** Some firmware keeps its "Loading..." screen under the app's elements until the app shows
 * text of its own; clearing the text hides it. */
function hideLoading(): void {
  try {
    if (typeof busy !== "undefined") busy?.display?.clear?.("both");
  } catch (e) {}
}

// ---- the clock -------------------------------------------------------------------------------

const POLL_EVERY = 10;
const SPEEDS: Record<string, number> = { slow: 150, normal: 100, fast: 80 };
const BLINK = 200;
/** Planning stops this long before a frame is due. */
const MARGIN = 8;
/** With this many steps planned ahead of the snake, planning takes it easy: CALM_SLICE ms a frame. */
const AHEAD = 40;
const CALM_SLICE = 15;

interface Look { hour24: boolean; stepMs: number }

function timeText(minute: number, hour24: boolean): string {
  const day = ((minute % 1440) + 1440) % 1440;
  const h = (day / 60) | 0, m = day % 60;
  const mm = (m < 10 ? "0" : "") + m;
  if (hour24) return (h < 10 ? "0" : "") + h + ":" + mm;
  return (h % 12 || 12) + ":" + mm;
}

interface Slot { minute: number; stepMs: number; plan: Plan }

function main(): void {
  hideLoading();
  const look: Look = { hour24: true, stepMs: SPEEDS.normal };
  const applySettings = (v: Record<string, unknown>): void => {
    look.hour24 = v.time !== "12h";
    look.stepMs = SPEEDS[v.speed as string] ?? SPEEDS.normal;
  };

  let cur: Slot | null = null, next: Slot | null = null;
  // the snake as played so far
  let body: number[] = [], ai = 0, hi = 0;
  let lastKey = "";
  let glowApple = -1, glowFrom = 0; // the apple on screen, and when it appeared
  let stopped = false, busyDraw = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const fits = (s: Slot | null, minute: number): s is Slot =>
    s !== null && s.minute === minute && s.stepMs === look.stepMs && s.plan.face.text === timeText(minute, look.hour24);

  const begin = (s: Slot): void => {
    cur = s;
    body = s.plan.body0.slice();
    ai = 0;
    hi = 0;
  };

  const frame = (): void => {
    if (stopped || busyDraw) return;
    const now = Date.now() + zoneS * 1000;
    const minute = Math.floor(now / 60000), ms = now - minute * 60000;
    if (!fits(cur, minute)) {
      if (fits(next, minute)) begin(next);
      // started mid-minute, or the settings changed: a fresh snake for what is left of it
      else begin({ minute, stepMs: look.stepMs, plan: newPlan(timeText(minute, look.hour24), look.stepMs, Math.ceil(ms / look.stepMs) + 8, Math.random) });
      next = null;
    }
    const s = cur as Slot, p = s.plan;
    const step = Math.floor(ms / s.stepMs);
    // a plan made at start-up places its snake a little later
    if (hi === 0 && body.length !== p.body0.length) body = p.body0.slice();
    // catch up with the plan; a plan running late makes the snake wait
    const nextApple = (): void => { while (ai + 1 < p.apples.length && p.appleFrom[ai + 1] <= hi) ai++; };
    nextApple();
    while (hi < p.heads.length && p.start + hi <= step) {
      const c = p.heads[hi++];
      body.push(c);
      if (c !== p.apples[ai]) body.shift();
      nextApple();
    }
    const crashed = p.done && body.length > 0 && hi === p.heads.length && p.start + hi - 1 >= p.crash;
    const crashMs = (p.crash + 1) * s.stepMs;
    const hidden = crashed && Math.floor((ms - crashMs) / BLINK) % 2 === 0;
    const apple = ai < p.apples.length && p.appleFrom[ai] <= hi ? p.apples[ai] : -1;
    if (apple !== glowApple) { glowApple = apple; glowFrom = now; }
    const glow = glowAt(now - glowFrom), headGlow = crashed ? null : headGlowAt(now);
    const crashAge = crashed ? ms - crashMs : -1, crashCell = crashed ? body[body.length - 1] : -1;
    const crashFrom = crashed && body.length > 1 ? body[body.length - 2] : -1;
    const key = s.minute + "/" + hi + "/" + ai + "/" + hidden + "/" + glow.join(",") + "/" + headGlow + "/" + Math.floor(crashAge / BLINK);
    let req: string | null = null;
    if (key !== lastKey) {
      lastKey = key;
      const data = paint(p.face, body, apple, !hidden, glow, headGlow, crashCell, crashFrom, crashAge);
      req = '{"application_name":"' + APP + '","priority":50,"elements":[{"id":"f","type":"xpmbitmap","x":0,"y":0,"align":"top_left","data":"' + data + '"}]}';
    }
    if (req) {
      busyDraw = true;
      draw(req).catch(() => {}).then(() => {
        busyDraw = false;
        idle();
      });
    } else idle();
  };

  /** Plan until the next frame is due, then sleep to it. */
  const idle = (): void => {
    if (stopped) return;
    const s = cur as Slot;
    const now = Date.now() + zoneS * 1000;
    const minute = Math.floor(now / 60000), ms = now - minute * 60000;
    let due = Math.min((Math.floor(ms / s.stepMs) + 1) * s.stepMs, 60000);
    const crashMs = (s.plan.crash + 1) * s.stepMs;
    if (ms >= crashMs) due = Math.min(60000, (Math.floor(ms / BLINK) + 1) * BLINK);
    const wake = Date.now() + (due - ms) + 3;
    // a plan well ahead of the snake gets a short slice, so a long one cannot push a frame back
    const ahead = s.plan.start + s.plan.heads.length - Math.floor(ms / s.stepMs);
    const until = Math.min(wake - MARGIN, s.plan.done || ahead > AHEAD ? Date.now() + CALM_SLICE : wake);
    if (until - Date.now() < 4) { /* no time to plan before this frame */ }
    else if (!s.plan.done) advance(s.plan, until);
    else if (s.minute === minute) {
      if (!next || next.minute !== minute + 1 || next.stepMs !== look.stepMs || next.plan.face.text !== timeText(minute + 1, look.hour24)) {
        next = { minute: minute + 1, stepMs: look.stepMs, plan: newPlan(timeText(minute + 1, look.hour24), look.stepMs, 0, Math.random) };
      }
      advance(next.plan, until);
    }
    timer = setTimeout(frame, Math.max(0, wake - Date.now()));
  };

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const poll = (): void => {
    if (stopped) return;
    Promise.all([readSettings(), readZone()]).then(([v]) => {
      if (v) applySettings(v);
      if (!stopped) pollTimer = setTimeout(poll, POLL_EVERY * 1000);
    });
  };

  const unbind = listen("input", (ev) => {
    if (stopped) return;
    if (ev.key === "back" && ev.action === "short") {
      // every timer goes, or the app would stay alive behind an empty screen
      stopped = true;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      // elements outlive the app unless they are cleared
      clear().catch(() => {}).then(() => unbind());
    }
  });

  Promise.all([readSettings(), readZone()]).then(([v]) => {
    if (stopped) return;
    if (v) applySettings(v);
    frame();
    pollTimer = setTimeout(poll, POLL_EVERY * 1000);
  });
}

main();
