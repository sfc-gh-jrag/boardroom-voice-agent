/**
 * Live refinement chain against a running server: each step must change what is on screen the way it
 * asked. Run: BASE=http://localhost:3099 npx tsx server/test/refine.live.ts
 */
const BASE = process.env.BASE ?? "http://localhost:3099";

type Block = { kind: string; title?: string; describe?: string; spec?: Record<string, unknown> };
type Answer = { source?: string; text: string; canvas?: { layout: string; blocks: Block[] }; spec?: Record<string, unknown>; chart?: { title?: string; spec?: Record<string, unknown> } };
type Step = { say: string; turns?: { role: "user" | "assistant"; text: string }[]; expect: (a: Answer) => string | null };

const focus = (a: Answer): Block | undefined => a.canvas?.blocks.filter((b) => b.kind === "chart").at(-1);
const has = (a: Answer, re: RegExp) => re.test(`${focus(a)?.describe ?? ""} ${focus(a)?.title ?? ""} ${a.chart?.title ?? ""}`.toLowerCase());
const spec = (a: Answer) => (focus(a)?.spec ?? a.spec ?? a.chart?.spec ?? {}) as Record<string, unknown>;
const changed = (a: Answer) => (/nothing changed|can't|cannot|not able/i.test(a.text) ? `Snowy said: ${a.text}` : null);

async function ask(sessionId: string, domain: string, q: string): Promise<Answer> {
  const r = await fetch(`${BASE}/api/ask`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q, sessionId, domain, turns: [] }) });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return (await r.json()) as Answer;
}

/** The voice path: SSE from /api/delegate, with the room's turns as they were heard. */
async function delegate(sessionId: string, domain: string, turns: { role: string; text: string }[]): Promise<Answer> {
  const r = await fetch(`${BASE}/api/delegate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delegationId: `t-${Date.now()}`, sessionId, domain, turns }) });
  const body = await r.text();
  const events = body.split("\n\n").filter((e) => e.startsWith("event: answer"));
  const last = events.at(-1);
  if (!last) throw new Error(`no answer: ${body.slice(0, 300)}`);
  return JSON.parse(last.slice(last.indexOf("data: ") + 6)) as Answer;
}

const payer: Step[] = [
  { say: "Hey Snowy, show me Medicare Advantage MLR on the screen", expect: (a) => (focus(a) || a.chart ? null : "no chart on screen") },
  { say: "Hey Snowy, can you show this split by regions", expect: (a) => changed(a) ?? (spec(a).groupBy === "campus" ? null : `groupBy ${spec(a).groupBy}`) },
  { say: "Snowy, just South", expect: (a) => changed(a) ?? (JSON.stringify(spec(a).facilities) === '["South"]' ? null : `facilities ${JSON.stringify(spec(a).facilities)}`) },
  { say: "Snowy, last 30 days", expect: (a) => changed(a) ?? (spec(a).window === 30 ? null : `window ${spec(a).window}`) },
  { say: "Snowy, make it weekly", expect: (a) => changed(a) ?? (spec(a).grain === "week" ? null : `grain ${spec(a).grain}`) },
  { say: "Snowy, make it a bar chart", expect: (a) => changed(a) ?? (spec(a).type === "bar" ? null : `type ${spec(a).type}`) },
  { say: "Snowy, add labels", expect: (a) => changed(a) ?? (spec(a).labels ? null : "no labels") },
  { say: "Snowy, add a legend", expect: (a) => changed(a) ?? (spec(a).legend ? null : "no legend") },
  { say: "Snowy, break it out by regions again", expect: (a) => changed(a) ?? (spec(a).groupBy === "campus" && !(spec(a).facilities as string[])?.length ? null : `groupBy ${spec(a).groupBy} facilities ${JSON.stringify(spec(a).facilities)}`) },
  { say: "Snowy, break it down by line of business", expect: (a) => changed(a) ?? (spec(a).groupBy === "unit" ? null : `groupBy ${spec(a).groupBy}`) },
  { say: "Snowy, show it as a line again", expect: (a) => changed(a) ?? (spec(a).type === "line" ? null : `type ${spec(a).type}`) },
];

const provider: Step[] = [
  { say: "Hey Snowy, show ED boarding on the screen", expect: (a) => (focus(a) || a.chart ? null : "no chart on screen") },
  { say: "Hey Snowy, split this by campuses", expect: (a) => changed(a) ?? (spec(a).groupBy === "campus" ? null : `groupBy ${spec(a).groupBy}`) },
  { say: "Snowy, only West", expect: (a) => changed(a) ?? (JSON.stringify(spec(a).facilities) === '["West"]' ? null : `facilities ${JSON.stringify(spec(a).facilities)}`) },
  // ED boarding has no unit series: Snowy must say so, not pretend.
  { say: "Snowy, break it down by unit", expect: (a) => (/tracked by campus, not by unit/.test(a.text) ? null : `no honest note: ${a.text}`) },
  { say: "Snowy, show falls broken down by unit", expect: (a) => changed(a) ?? (spec(a).groupBy === "unit" && spec(a).metric === "falls" ? null : `groupBy ${spec(a).groupBy} metric ${spec(a).metric}`) },
  { say: "Snowy, last 14 days as weekly bars", expect: (a) => changed(a) ?? (spec(a).type === "bar" && spec(a).grain === "week" ? null : `type ${spec(a).type} grain ${spec(a).grain}`) },
  { say: "Snowy, show it per campus", expect: (a) => changed(a) ?? (spec(a).groupBy === "campus" ? null : `groupBy ${spec(a).groupBy}`) },
];

async function run(domain: string, steps: Step[]): Promise<number> {
  const sessionId = `tt-refine-${domain}-${Date.now()}`;
  let failed = 0;
  for (const step of steps) {
    await new Promise((r) => setTimeout(r, 3500)); // a room pace, inside the 20 a minute limit
    const t = Date.now();
    const a = await ask(sessionId, domain, step.say).catch((e) => ({ text: `ERROR ${e}` }) as Answer);
    const why = a.text.startsWith("ERROR") ? a.text : step.expect(a);
    if (why) failed += 1;
    console.log(`${why ? "FAIL" : "PASS"}  [${domain}] ${step.say}  (${a.source}, ${Date.now() - t} ms)\n      Snowy: ${a.text.slice(0, 160)}${why ? `\n      -> ${why}` : ""}`);
  }
  return failed;
}

async function fragments(): Promise<number> {
  // The 12-14 voice failure: the request arrived as two fragments.
  const sessionId = `tt-refine-frag-${Date.now()}`;
  await ask(sessionId, "payer", "Hey Snowy, show me Medicare Advantage MLR on the screen");
  const a = await delegate(sessionId, "payer", [
    { role: "assistant", text: "On screen: Medicare Advantage MLR." },
    { role: "user", text: "Hey Snowy, can you- can you show the split by" },
    { role: "user", text: "regions" },
  ]);
  const why = changed(a) ?? (spec(a).groupBy === "campus" ? null : `groupBy ${spec(a).groupBy}`);
  console.log(`${why ? "FAIL" : "PASS"}  [voice fragments] "...show the split by" + "regions"  (${a.source})\n      Snowy: ${a.text.slice(0, 160)}${why ? `\n      -> ${why}` : ""}`);
  return why ? 1 : 0;
}

// The 12-14 room session, verbatim: each turn must leave the screen the way it asked.
const session1214: Step[] = [
  { say: "I was curious on how are we doing on our MLR", expect: (a) => (a.source !== "canvas" && /loss ratio|mlr/i.test(`${focus(a)?.title} ${a.text}`) ? null : `source ${a.source}: ${a.text.slice(0, 100)}`) },
  { say: "Can we dig deeper into this MLR and tell me whether, does it have a specific region affinity in that increase", expect: (a) => (spec(a).groupBy === "campus" ? null : `groupBy ${spec(a).groupBy}`) },
  { say: "Can you slice this by region and then show it to me", expect: (a) => (spec(a).groupBy === "campus" ? null : `groupBy ${spec(a).groupBy}`) },
  { say: "Mmm, can you stack it more like, bar graphs by region, and just focus on the latest quarter", expect: (a) => (spec(a).type === "bar" && spec(a).groupBy === "campus" && spec(a).period === "qtd" ? null : `type ${spec(a).type} groupBy ${spec(a).groupBy} period ${spec(a).period} (${a.source})`) },
  { say: "That is not a bar graph, Snowy. I asked for a bar graph", expect: (a) => (spec(a).type === "bar" ? null : `type ${spec(a).type}`) },
];

const failed = (await run("payer", session1214)) + (await run("payer", payer)) + (await run("provider", provider)) + (await fragments());
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
