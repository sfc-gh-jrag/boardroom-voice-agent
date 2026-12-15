/**
 * Refinement phrase matrix: every way a room asks to revise the chart on screen must change the spec
 * the way it asked, first time. Run: npx tsx server/test/refine.test.ts
 */
import { defaultSpec, parseChartCommand, type ChartSpec } from "../src/chart.js";
import { PAYER, PROVIDER, type Domain } from "../src/domains.js";

type Want = Partial<Pick<ChartSpec, "groupBy" | "window" | "grain" | "type" | "unit" | "period">> & { facilities?: string[]; metric?: string };
type Case = [phrase: string, want: Want | null];

const payerBase: ChartSpec = { ...defaultSpec(PAYER) }; // MA MLR, all regions, 180 days
const providerBase: ChartSpec = { ...defaultSpec(PROVIDER) }; // ED boarding, all campuses, 90 days

const payer: Case[] = [
  // Grouping by region: the 12-14 failure and its cousins.
  ["show this split by regions", { groupBy: "campus", facilities: [] }],
  ["can you show the split by regions", { groupBy: "campus" }],
  ["split by region", { groupBy: "campus" }],
  ["break it out by regions", { groupBy: "campus" }],
  ["break this down by region", { groupBy: "campus" }],
  ["show it per region", { groupBy: "campus" }],
  ["show each of the regions", { groupBy: "campus" }],
  ["show it region by region", { groupBy: "campus" }],
  ["compare the regions", { groupBy: "campus" }],
  ["show North versus South", { groupBy: "campus", facilities: ["North", "South"] }],
  ["dissect this data by regions", { groupBy: "campus" }],
  ["show by markets", { groupBy: "campus" }],
  // Grouping by line of business.
  ["break it down", { groupBy: "unit" }],
  ["split by line of business", { groupBy: "unit" }],
  ["show it by lines of business", { groupBy: "unit" }],
  ["show per LOB", { groupBy: "unit" }],
  ["break it out by products", { groupBy: "unit" }],
  // Scope.
  ["just South", { facilities: ["South"], groupBy: "none" }],
  ["only the North region", { facilities: ["North"] }],
  ["show all regions", { facilities: [], groupBy: "none" }],
  ["show Medicaid instead", { unit: "Medicaid" }],
  // Period and grain.
  ["last 30 days", { window: 30 }],
  ["show the past two weeks", { window: 14 }],
  ["make it weekly", { grain: "week" }],
  ["switch to daily", { grain: "day" }],
  ["make it monthly", { grain: "month" }],
  ["change this into a monthly bar chart", { grain: "month", type: "bar" }],
  ["I asked you to show it by month", { grain: "month" }],
  ["show it month by month as bars", { grain: "month", type: "bar" }],
  ["show this quarter", { period: "qtd" }],
  // Type.
  ["make it a bar chart", { type: "bar" }],
  ["as a line chart", { type: "line" }],
  // Metric swap keeps the request a chart edit.
  ["show PMPM cost by region", { metric: "pmpm_cost_usd", groupBy: "campus" }],
  // Not chart edits: stay with the agent.
  ["why is South so high", null],
  ["what is driving the increase", null],
  // 12-14 session, verbatim.
  ["Can we dig deeper into this MLR and tell me whether, does it have a specific region affinity in that increase", { groupBy: "campus" }],
  ["Can you slice this by region and then show it to me", { groupBy: "campus" }],
  ["Mmm, can you stack it more like, bar graphs by region, and just focus on the latest quarter", { groupBy: "campus", type: "bar", period: "qtd" }],
  ["That is not a bar graph, Snowy. I asked for a bar graph", { type: "bar" }],
  ["which region is worst", { groupBy: "campus" }],
  ["show bars by region", { groupBy: "campus", type: "bar" }],
  ["not a line, a bar chart", { type: "bar" }],
  ["back to a line chart", { type: "line" }],
  ["make the bar chart weekly", { grain: "week", type: "line" }],
];

const provider: Case[] = [
  ["show this split by campuses", { groupBy: "campus" }],
  ["split by campus", { groupBy: "campus" }],
  ["break it out by campuses", { groupBy: "campus" }],
  ["show each campus", { groupBy: "campus" }],
  ["show it per hospital", { groupBy: "campus" }],
  ["compare the campuses", { groupBy: "campus" }],
  ["show West versus Central", { groupBy: "campus", facilities: ["West", "Central"] }],
  ["break it down", { groupBy: "unit" }],
  ["split by units", { groupBy: "unit" }],
  ["show it by unit", { groupBy: "unit" }],
  ["just West", { facilities: ["West"] }],
  ["only North campus", { facilities: ["North"] }],
  ["last 14 days", { window: 14 }],
  ["make it weekly bars", { grain: "week", type: "bar" }],
  ["show discharges before noon by campus", { metric: "discharges_before_noon_pct", groupBy: "campus" }],
  ["why is West boarding up", null],
];

function check(domain: Domain, base: ChartSpec, cases: Case[]): number {
  let failed = 0;
  for (const [phrase, want] of cases) {
    const got = parseChartCommand(phrase, base, domain);
    let ok: boolean;
    let why = "";
    if (want === null) {
      ok = got === null;
      why = ok ? "" : `expected no chart edit, got ${JSON.stringify(got)}`;
    } else if (!got) {
      ok = false;
      why = "not recognised as a chart edit";
    } else {
      const norm = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].sort() : v);
      const bad = Object.entries(want).filter(([k, v]) => norm((got as Record<string, unknown>)[k]) !== norm(v));
      ok = bad.length === 0;
      why = bad.map(([k, v]) => `${k}: want ${JSON.stringify(v)} got ${JSON.stringify((got as Record<string, unknown>)[k])}`).join("; ");
      // A revision that changes nothing on screen is a failure too.
      if (ok && JSON.stringify(got) === JSON.stringify(base) && Object.keys(want).some((k) => JSON.stringify((base as Record<string, unknown>)[k]) !== JSON.stringify((want as Record<string, unknown>)[k]))) {
        ok = false;
        why = "spec unchanged";
      }
    }
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  [${domain.id}] ${phrase}${ok ? "" : `  -> ${why}`}`);
  }
  return failed;
}

const failed = check(PAYER, payerBase, payer) + check(PROVIDER, providerBase, provider);
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
