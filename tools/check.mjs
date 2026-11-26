// Runs the planner from src/main.ts on the Mac and checks every plan it makes.
// node tools/check.mjs [minutes] [seed]
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const src = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const a = src.indexOf("// ---- planner"), b = src.indexOf("// ---- end planner");
const js = stripTypeScriptTypes(src.slice(a, b));
const { newPlan, advance, W, H, N, NB, CRASH_AT } = new Function(js + "\nreturn { newPlan, advance, W, H, N, NB, CRASH_AT };")();

const minutes = +(process.argv[2] ?? 2000);
let seed = +(process.argv[3] ?? 1);
// sliced: every advance() call is out of time at once, as on a busy bar
const sliced = process.argv[4] !== "whole";
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

const fail = (m, i, why) => { console.log(`minute ${m}: ${why} (step ${i})`); process.exitCode = 1; };
const offBy = []; let late = 0, maxLen = 0, sumLen = 0, sumEaten = 0, chunks = 0, maxChunkMs = 0, totalMs = 0, noSnake = 0;
for (let m = 0; m < minutes; m++) {
  const stepMs = [80, 100, 150][m % 3];
  const h = (m * 7) % 24, mi = (m * 13) % 60;
  const text = m % 5 === 4 ? `${h % 12 || 12}:${String(mi).padStart(2, "0")}` : `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
  const start = m % 11 === 10 ? Math.floor(rnd() * 600) : 0;
  const t0 = performance.now();
  const p = newPlan(text, stepMs, start, rnd);
  while (!p.done) {
    const c0 = performance.now();
    advance(p, sliced ? 0 : Infinity);
    const dt = performance.now() - c0;
    chunks++;
    maxChunkMs = Math.max(maxChunkMs, dt);
  }
  totalMs += performance.now() - t0;
  if (!p.body0.length) { noSnake++; continue; }
  // replay and check
  const body = p.body0.slice(), f = p.face;
  let ai = 0;
  for (let i = 0; i < p.heads.length; i++) {
    const c = p.heads[i], head = body[body.length - 1];
    if (![0, 1, 2, 3].some((d) => NB[head * 4 + d] === c)) { fail(m, i, "not a neighbour"); break; }
    const last = i === p.heads.length - 1;
    if (last) { if (!f.lit[c]) fail(m, i, "last step is not into a digit"); break; }
    if (f.box[c]) { fail(m, i, "into the digits early"); break; }
    const eat = c === p.apples[ai];
    if (body.indexOf(c) >= 0 && !(c === body[0] && !eat)) { fail(m, i, "into itself"); break; }
    body.push(c);
    if (eat) { ai++; } else body.shift();
  }
  const want = Math.floor(CRASH_AT / stepMs);
  if (p.crash !== want) { late++; offBy.push(want - p.crash); }
  if (p.start + p.heads.length - 1 !== p.crash) fail(m, 0, "crash step mismatch");
  maxLen = Math.max(maxLen, body.length);
  sumLen += body.length;
  sumEaten += ai;
}
const n = minutes - noSnake;
console.log(`${minutes} minutes, ${noSnake} without a snake, ${late} crashed off time`);
if (offBy.length) console.log(`off by steps (early > 0): ${offBy.sort((a, b) => a - b).join(" ")}`);
console.log(`apples per minute ${(sumEaten / n).toFixed(1)}, length at the end avg ${(sumLen / n).toFixed(1)} max ${maxLen}`);
console.log(`planning per minute ${(totalMs / minutes).toFixed(1)} ms, ${(chunks / minutes).toFixed(0)} slices, longest slice ${maxChunkMs.toFixed(2)} ms`);
