// Benchmark: how good are the published scholarships?
// Draws the same random sample every time (by --seed), the same number from each reach
// (school, college, local, anyone). For each one it fetches the live page again and asks a
// stronger model than the one that read it to grade our record against two things:
//   the text we saved (did we read it right?) and the live page (what did we never save?).
// Writes data/records/benchmark.jsonl (one graded scholarship per line; finished ones are
// not graded again) and prints the tally. Spending is added to data/records/spend.json.
// Usage: node scripts/benchmark-quality.mjs [--per 75] [--seed b1] [--concurrency 6] [--tally]
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { cleanLines } from "../crawler/lib/clean.mjs";
import { fetchPage, USER_AGENT } from "../crawler/lib/fetcher.mjs";
import { parseRobots } from "../crawler/lib/robots.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const records = join(root, "data", "records");
const arg = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index >= 0 ? process.argv[index + 1] : fallback; };
const PER = Number(arg("per", 75));
const SEED = arg("seed", "b1");
const MODEL = arg("model", "claude-sonnet-5-5");
// List prices per million tokens, assumed for the ledger; override if they differ.
const PRICE = { in: Number(arg("price-in", 3)), out: Number(arg("price-out", 15)) };
const REACHES = ["school", "college", "local", "anyone"];
const PAGE_CHARS = 9000;

async function* jsonLines(path) {
  if (!existsSync(path)) return;
  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) if (line.trim()) { try { yield JSON.parse(line); } catch { /* a cut-off line */ } }
}
const pct = (part, whole) => (whole ? `${Math.round((100 * part) / whole)}%` : "-");

const PROMPT = `You are auditing one record in a scholarship database. You get:
OUR RECORD: what the database says about the scholarship.
SAVED TEXT: the text we stored and read the record from.
LIVE PAGE: text fetched just now from the record's address (may be missing, or a list of many scholarships; look only at the part about this scholarship).

Grade strictly from what the texts say. Reply with one JSON object and nothing else:
{
 "is_scholarship": true|false,          // money an individual student can get for study (not a loan, a fund to donate to, a research grant for faculty, a heading, a program)
 "on_live_page": "yes"|"no"|"no_page",  // is this scholarship described on the live page
 "discontinued": true|false,            // the live page says it has ended, or shows only years before 2026
 "rules": [ {"i": 0, "verdict": "correct"|"wrong"|"unsupported"} ],  // one per rule in OUR RECORD, by index; skip rules marked inferred. correct = a text supports it, including whether it is required or preferred; wrong = a text contradicts it; unsupported = no text says it
 "missed_in_saved": ["short phrase"],   // eligibility rules stated in SAVED TEXT that OUR RECORD lacks
 "missed_on_page": ["short phrase"],    // eligibility rules stated only on LIVE PAGE that OUR RECORD lacks
 "amount": {"ours": "correct"|"wrong"|"none", "in_saved": true|false, "on_page": true|false},   // ours: is our amount right; in_saved/on_page: does that text state a dollar amount for this scholarship
 "deadline": {"ours": "correct"|"wrong"|"none", "in_saved": true|false, "on_page": true|false}, // same for the application deadline; a deadline whose year differs but month and day match counts as correct
 "apply_on_page": true|false,           // the live page gives a link or clear instructions to apply
 "reach": "school"|"college"|"local"|"anyone",  // school = only students of the one college that gives it; college = must attend one named college but given by an outside group; local = must live in or come from a city, county, high school or state; anyone = none of these
 "summary_ok": true|false,              // our summary is accurate
 "provider_ok": true|false,             // the provider in OUR RECORD is the organization that actually gives this scholarship (not a page that merely lists it)
 "text_bleed": true|false,              // SAVED TEXT includes material about other scholarships that are not this one
 "note": "one short sentence on the biggest problem, or empty"
}`;

function question(row, saved, live) {
  const ours = {
    name: row.name, provider: row.provider_name, reach: row.reach, summary: row.summary,
    amount: row.award_min == null && row.award_max == null ? null : { min: row.award_min, max: row.award_max, per_year: row.award_per_year },
    deadline: row.deadline, deadline_note: row.deadline_note,
    rules: (row.criteria || []).map((c, i) => ({ i, kind: c.kind, strength: c.strength, values: c.values, state: c.state, ...(c.inferred ? { inferred: true } : {}) })),
  };
  return `OUR RECORD:\n${JSON.stringify(ours, null, 1)}\n\nSAVED TEXT:\n${saved || "(none)"}\n\nLIVE PAGE (${row.url}):\n${live || "(could not be fetched)"}`;
}

// The part of a page about one scholarship: around its name when the page is long.
function pagePart(lines, name) {
  const text = lines.join("\n");
  if (text.length <= PAGE_CHARS) return text;
  const words = name.toLowerCase().split(/\s+/).filter((w) => w.length > 3).slice(0, 4);
  let at = text.toLowerCase().indexOf(name.toLowerCase());
  if (at < 0 && words.length) at = text.toLowerCase().indexOf(words.join(" "));
  if (at < 0) return `${text.slice(0, PAGE_CHARS)}\n[page cut: ${text.length} characters; the name was not found on it]`;
  const start = Math.max(0, at - 1500);
  return `${start ? "[...]\n" : ""}${text.slice(start, start + PAGE_CHARS)}\n[...]`;
}

const robotsCache = new Map();
async function livePage(row) {
  try {
    const url = new URL(row.url);
    if (!robotsCache.has(url.origin)) {
      robotsCache.set(url.origin, (async () => {
        try { const response = await fetch(`${url.origin}/robots.txt`, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(15000) }); return parseRobots(response.ok ? await response.text() : ""); } catch { return parseRobots(""); }
      })());
    }
    if (!(await robotsCache.get(url.origin)).allowed(`${url.pathname}${url.search}`)) return { why: "robots" };
    const page = await fetchPage(row.url, { render: "auto" });
    if (page.status >= 400) return { why: `HTTP ${page.status}` };
    const lines = cleanLines(page.html || "");
    if (lines.join(" ").length < 200) return { why: "empty page" };
    return { text: pagePart(lines, row.name) };
  } catch (error) { return { why: String(error.message || error).slice(0, 80) }; }
}

function answerFrom(message) {
  const text = message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end < 0) throw new Error("the reply was not JSON");
  return JSON.parse(text.slice(start, end + 1));
}

function tally(graded) {
  const by = (reach) => graded.filter((g) => reach === "all" || g.reach === reach);
  const cols = ["all", ...REACHES];
  const line = (label, fn) => console.log(`${label.padEnd(52)}${cols.map((c) => String(fn(by(c))).padStart(9)).join("")}`);
  console.log(`\n${"".padEnd(52)}${cols.map((c) => c.padStart(9)).join("")}`);
  line("graded", (g) => g.length);
  line("really a scholarship", (g) => pct(g.filter((x) => x.a.is_scholarship).length, g.length));
  line("live page fetched", (g) => pct(g.filter((x) => x.live).length, g.length));
  line("  of those: scholarship still on the page", (g) => pct(g.filter((x) => x.live && x.a.on_live_page === "yes").length, g.filter((x) => x.live).length));
  line("  of those: page says it has ended", (g) => pct(g.filter((x) => x.live && x.a.discontinued).length, g.filter((x) => x.live).length));
  const rules = (g, verdict) => g.flatMap((x) => x.a.rules || []).filter((r) => !verdict || r.verdict === verdict).length;
  line("rules checked", (g) => rules(g));
  line("  rules correct", (g) => pct(rules(g, "correct"), rules(g)));
  line("  rules wrong", (g) => pct(rules(g, "wrong"), rules(g)));
  line("  rules unsupported", (g) => pct(rules(g, "unsupported"), rules(g)));
  line("every rule correct", (g) => pct(g.filter((x) => (x.a.rules || []).every((r) => r.verdict === "correct")).length, g.length));
  line("missed a rule that was in our saved text", (g) => pct(g.filter((x) => (x.a.missed_in_saved || []).length).length, g.length));
  line("page has a rule we never saved", (g) => pct(g.filter((x) => x.live && (x.a.missed_on_page || []).length).length, g.filter((x) => x.live).length));
  for (const field of ["amount", "deadline"]) {
    line(`${field}: we have one`, (g) => pct(g.filter((x) => x.a[field]?.ours !== "none").length, g.length));
    line(`  ours is wrong`, (g) => pct(g.filter((x) => x.a[field]?.ours === "wrong").length, g.filter((x) => x.a[field]?.ours !== "none").length));
    line(`  missing, but our saved text states it`, (g) => pct(g.filter((x) => x.a[field]?.ours === "none" && x.a[field]?.in_saved).length, g.length));
    line(`  missing, but the live page states it`, (g) => pct(g.filter((x) => x.live && x.a[field]?.ours === "none" && !x.a[field]?.in_saved && x.a[field]?.on_page).length, g.filter((x) => x.live).length));
  }
  line("live page says how to apply", (g) => pct(g.filter((x) => x.live && x.a.apply_on_page).length, g.filter((x) => x.live).length));
  line("reach is right", (g) => pct(g.filter((x) => x.a.reach === x.reach).length, g.length));
  line("summary is accurate", (g) => pct(g.filter((x) => x.a.summary_ok).length, g.length));
  line("provider is right", (g) => pct(g.filter((x) => x.a.provider_ok).length, g.length));
  line("saved text mixes in other scholarships", (g) => pct(g.filter((x) => x.a.text_bleed).length, g.length));
  line("clean: scholarship, rules, amount, deadline, reach ok", (g) => pct(g.filter((x) => x.a.is_scholarship && (x.a.rules || []).every((r) => r.verdict === "correct") && x.a.amount?.ours !== "wrong" && x.a.deadline?.ours !== "wrong" && x.a.reach === x.reach && x.a.provider_ok).length, g.length));
  console.log("\nWhere the reach was wrong (ours -> judge):");
  const wrong = {};
  for (const x of graded) if (x.a.reach !== x.reach) wrong[`${x.reach} -> ${x.a.reach}`] = (wrong[`${x.reach} -> ${x.a.reach}`] || 0) + 1;
  console.log(Object.entries(wrong).sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${k}: ${v}`).join("\n"));
  const why = {};
  for (const x of graded) if (!x.live) why[x.why] = (why[x.why] || 0) + 1;
  console.log("\nLive page not fetched:", JSON.stringify(why));
}

async function main() {
  const outPath = join(records, "benchmark.jsonl");
  const done = new Map();
  for await (const g of jsonLines(outPath)) if (g.seed === SEED) done.set(g.id, g);
  if (process.argv.includes("--tally")) return tally([...done.values()]);

  const rank = (id) => createHash("sha1").update(`${SEED}:${id}`).digest("hex");
  const picked = Object.fromEntries(REACHES.map((r) => [r, []]));
  for await (const row of jsonLines(join(records, "scholarships.jsonl"))) {
    if (!row.criteria_read || !picked[row.reach]) continue;
    picked[row.reach].push({ rank: rank(row.id), row });
  }
  const sample = REACHES.flatMap((r) => picked[r].sort((a, b) => (a.rank < b.rank ? -1 : 1)).slice(0, PER).map((p) => p.row));
  const wanted = new Set(sample.map((row) => row.id));
  const texts = new Map();
  for await (const t of jsonLines(join(records, "texts.jsonl"))) if (wanted.has(t.id)) texts.set(t.id, (t.text || []).join("\n"));

  const env = Object.fromEntries((await readFile(join(root, ".env"), "utf8")).split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]));
  const client = new Anthropic({ apiKey: env.LLM_API_KEY, maxRetries: 4 });
  const spendPath = join(records, "spend.json");
  let spent = JSON.parse(await readFile(spendPath, "utf8")).dollars || 0;
  const started = spent;

  const todo = sample.filter((row) => !done.has(row.id));
  console.log(`${sample.length} in the sample, ${todo.length} to grade`);
  let next = 0;
  await Promise.all(Array.from({ length: Number(arg("concurrency", 6)) }, async () => {
    while (next < todo.length) {
      const row = todo[next++];
      try {
        const live = await livePage(row);
        const message = await client.messages.create({ model: MODEL, max_tokens: 2500, system: PROMPT, messages: [{ role: "user", content: question(row, texts.get(row.id), live.text) }] });
        spent += ((message.usage.input_tokens || 0) * PRICE.in + (message.usage.output_tokens || 0) * PRICE.out) / 1e6;
        const graded = { seed: SEED, id: row.id, reach: row.reach, source: row.source, name: row.name, url: row.url, live: Boolean(live.text), why: live.why || null, a: answerFrom(message) };
        done.set(row.id, graded);
        await appendFile(outPath, `${JSON.stringify(graded)}\n`);
      } catch (error) { console.log(`  skipped ${row.id}: ${String(error.message || error).slice(0, 100)}`); }
      if (done.size % 25 === 0) console.log(`  ${done.size} graded, $${(spent - started).toFixed(2)} so far`);
    }
  }));
  await writeFile(spendPath, `${JSON.stringify({ dollars: Math.round(spent * 10000) / 10000, updated: new Date().toISOString(), note: "Model spending so far, estimated from token counts and list prices." })}\n`);
  console.log(`Benchmark cost $${(spent - started).toFixed(2)}; total spend $${spent.toFixed(2)}`);
  tally([...done.values()].filter((g) => wanted.has(g.id)));
}
await main();
process.exit(0);
