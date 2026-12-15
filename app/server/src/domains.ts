import type { Config } from "./config.js";
import { shifted } from "./demoClock.js";

/**
 * Domain profiles: everything that differs between the hospital-operations room
 * (provider) and the health-plan QBR (payer). Metrics, charts, chart authoring,
 * the persona and the room all read their constants from here.
 */

export type DomainId = "provider" | "payer";
export const DOMAIN_IDS: DomainId[] = ["provider", "payer"];

/** "num": a catalog metric with a unit the app has no format for. */
export type MetricKind = "hours" | "pct" | "usd" | "usd_unit" | "count" | "per1000" | "members" | "score" | "seconds" | "num";
export type MetricInfo = {
  label: string;
  kind: MetricKind;
  /** Summed across entities and days (spend, hours, events). */
  additive: boolean;
  /** Summed across entities, a level over time (membership). */
  stock?: boolean;
  words: RegExp;
  higherIsWorse: boolean;
  perDay?: boolean;
  /** METRIC_CATALOG label + synonyms only: breaks ties when two metrics claim the same words. */
  catalogWords?: RegExp;
};

/**
 * Metrics named in `q`, earliest first. A match inside a longer one ("GLP-1" in
 * "GLP-1 utilizers") yields to it; on an identical span the catalog phrase wins.
 */
export function metricsIn(metrics: Record<string, MetricInfo>, q: string): { metric: string; at: number }[] {
  const hits: { metric: string; at: number; end: number; cat: boolean }[] = [];
  for (const [metric, info] of Object.entries(metrics)) {
    let best: { at: number; end: number } | null = null;
    for (const m of q.matchAll(new RegExp(info.words.source, info.words.flags.includes("g") ? info.words.flags : `${info.words.flags}g`))) {
      if (!m[0]) continue;
      const at = m.index ?? 0;
      if (!best || m[0].length > best.end - best.at) best = { at, end: at + m[0].length };
    }
    if (!best) continue;
    const span = q.slice(best.at, best.end);
    hits.push({ metric, ...best, cat: Boolean(info.catalogWords && new RegExp(`^(?:${info.catalogWords.source})$`).test(span)) });
  }
  return hits
    .filter((h) => !hits.some((o) => o !== h && o.at <= h.at && o.end >= h.end && (o.end - o.at > h.end - h.at || (o.at === h.at && o.end === h.end && o.cat && !h.cat))))
    .sort((a, b) => a.at - b.at)
    .map(({ metric, at }) => ({ metric, at }));
}

export type UnitMode = "fast" | "command" | "question";
/** Unit named in the text; `q` has it removed so it doesn't read as a facility. undefined: none named. */
export type UnitHit = { unit: string | null | undefined; q: string };
export type Range = { from: string; to: string };

export type Domain = {
  id: DomainId;
  title: string;
  subtitle: string;
  /** DB.SCHEMA with METRIC_DAILY and DAY_BRIEF. */
  schema: string;
  briefView: string;
  semanticView: string;
  agentSchema: string;
  agentName: string;
  facilityLabel: string;
  facilityPlural: string;
  unitLabel: string;
  unitPlural: string;
  FACILITIES: string[];
  UNITS: string[];
  METRICS: Record<string, MetricInfo>;
  defaultMetric: string;
  /** Scope of the opening chart; matches the briefing's headline so screen and speech agree. */
  defaultFacility: string | null;
  defaultUnit: string | null;
  windowMax: number;
  windowOptions: number[];
  /** Quarter-to-date and last quarter, payer only. */
  quarters?: { qtd: Range; last: Range };
  parseUnit: (q: string, mode: UnitMode) => UnitHit;
  /** "at West campus" / "in the South region". */
  where: (facility: string | null, unit: string | null) => string;
  rx: {
    command: RegExp;
    strong: RegExp;
    allFacilities: RegExp;
    byFacility: RegExp;
    byUnit: RegExp;
    full: RegExp;
  };
  /** Extra "new chart shape" words for chart authoring. */
  newShape: RegExp;
  /** Sub-measures METRIC_DAILY doesn't hold (one screening measure, one PA category): the agent answers. */
  detail?: RegExp;
  /** Definitions added to every chart-authoring request. */
  authorHint?: string;
  /** Who the room is and who owns actions, for prompts. */
  audience: string;
  owners: string;
  ownerExample: string;
};

/**
 * "Split by regions", "break it out by campus", "per LOB", "each of the regions", "region by region",
 * "region-wise": a grouping request, singular or plural. `breakdown` also counts a bare "break it down".
 */
function groupBy(words: string, singular: string, breakdown = false): RegExp {
  const lead = "(?:by|per|across(?: the)?|into|among(?: the)?|between(?: the)?|for (?:each|every)(?: of the)?|each(?: of the)?|every)";
  const parts = [
    `\\b${lead} (?:${words})\\b`,
    `\\b(?:${singular})[- ](?:by[- ](?:${singular})|wise|level)\\b`,
    // "Does it have a region affinity?", "which regions", "a regional cut", "specific to one region".
    `\\b(?:${singular})(?:al)? (?:affinity|mix|split|breakdown|view|cut|comparison|differences?|pattern|skew)\\b`,
    `\\bwhich (?:${words})\\b`,
    `\\b(?:specific|particular|certain|one) (?:${words})\\b`,
  ];
  if (breakdown) parts.push("\\bbreak(?:s|ing)? (?:it |that |this )?down\\b", "\\bbreakdown\\b");
  return new RegExp(parts.join("|"));
}

// ---------- provider ----------

const PROVIDER_METRICS: Record<string, MetricInfo> = {
  ed_boarding_hours: { label: "ED boarding", kind: "hours", additive: true, words: /\bboard(ing|ed|ers)?\b/, higherIsWorse: true },
  ed_los_hours: { label: "ED length of stay", kind: "hours", additive: false, words: /length of stay|\blos\b|throughput/, higherIsWorse: true },
  discharges_before_noon_pct: { label: "Discharges before noon", kind: "pct", additive: false, words: /discharg\w*|before noon|\bdbn\b/, higherIsWorse: false },
  occupancy_pct: { label: "Occupancy", kind: "pct", additive: false, words: /occupan\w*|census|\bbeds?\b|capacity/, higherIsWorse: true },
  agency_spend_usd: { label: "Agency spend", kind: "usd", additive: true, words: /agency|overspend|contract labor|travel(er)? nurs/, higherIsWorse: true },
  rn_vacancy_pct: { label: "RN vacancy", kind: "pct", additive: false, words: /vacanc\w*|open positions|\bstaffing\b|\bstaffed\b/, higherIsWorse: true },
  falls: { label: "Falls", kind: "count", additive: true, words: /\bfalls?\b|\bfell\b/, higherIsWorse: true },
  or_first_case_on_time_pct: { label: "OR first-case on-time starts", kind: "pct", additive: false, words: /first[- ]case|on[- ]time start|or start|case start/, higherIsWorse: false },
};

function providerUnit(question: string, mode: UnitMode): UnitHit {
  let q = question;
  let unit: string | null | undefined;
  // "4 West" first: it would otherwise read as the West facility.
  if (/\b(4|four) west\b/.test(q)) {
    unit = "4 West";
    q = q.replace(/\b(4|four) west\b/g, " ");
  } else if (mode === "question") {
    if (/\btele(metry)?\b/.test(q)) unit = "Tele";
    else if (/\bicu\b/.test(q)) unit = "ICU";
    else if (/med[- ]?surg/.test(q)) unit = "Med-Surg";
    else unit = null;
  } else if (/\bicu\b|intensive care/.test(q)) unit = "ICU";
  else if (/\btele(metry)?\b/.test(q)) unit = "Tele";
  else if (/med[- ]?surg/.test(q)) unit = "Med-Surg";
  else if (/operating room|\bthe or\b|\bor (suite|unit)\b/.test(q)) unit = "OR";
  else if (mode === "fast") {
    unit = /\bed\b|emergency/.test(q) && !/\bed (boarding|los|length)/.test(q) ? "ED" : null;
  } else if (/\bthe ed unit\b|\bed unit\b|\bemergency department\b/.test(q)) unit = "ED";
  else if (/\ball units\b|\bwhole campus\b|\bcampus level\b|\bno unit\b|\bdrop the unit\b/.test(q)) unit = null;
  return { unit, q };
}

export const PROVIDER: Domain = {
  id: "provider",
  title: "Executive Operations Room",
  subtitle: "Executive operations room",
  schema: "VOICE_EXEC_ROOM.OPS",
  briefView: "VOICE_EXEC_ROOM.OPS.DAY_BRIEF",
  semanticView: "VOICE_EXEC_ROOM.OPS.HOSPITAL_OPS_SV",
  agentSchema: "OPS",
  agentName: "HOSPITAL_OPS_AGENT",
  facilityLabel: "campus",
  facilityPlural: "campuses",
  unitLabel: "unit",
  unitPlural: "units",
  FACILITIES: ["Central", "West", "North"],
  UNITS: ["ED", "4 West", "Tele", "ICU", "Med-Surg", "OR"],
  METRICS: PROVIDER_METRICS,
  defaultMetric: "ed_boarding_hours",
  defaultFacility: "West",
  defaultUnit: null,
  windowMax: 90,
  windowOptions: [7, 14, 30, 60, 90],
  parseUnit: providerUnit,
  where: (facility, unit) => {
    const campus = facility ? `at ${facility} campus` : "across all campuses";
    return unit ? `on ${unit} ${campus}` : campus;
  },
  rx: {
    command:
      /\b(show|display|chart|graph|plot|put|pull up|break(s|ing)? (it |that |this )?down|breakdown|split|by (campus(es)?|facilit(y|ies)|sites?|units?|week|day)|per (campus|unit)|each (campus|unit)|compare|comparison|versus|vs|side by side|just|only|all (campuses|units|sites)|whole system|system[- ]wide|(last|past) \w+ (days?|weeks?|months?)|full|weekly|daily|monthly|by (the )?month|month by month|bars?|column|line chart|line|switch|instead|swap|change|reset|zoom|back to)\b/,
    strong: /\b(show|display|chart|graph|plot|put|pull up|break(s|ing)? (it |that |this )?down|by (campus(es)?|units?)|compare|bar|line chart|switch|reset)\b/,
    allFacilities: /\ball (the )?(campuses|sites|facilities|three)\b|\bwhole system\b|\bsystem[- ]?wide\b|\bevery campus\b|\ball of them\b/,
    byFacility: groupBy("campus(?:es)?|facilit(?:y|ies)|sites?|hospitals?|locations?", "campus|facility|site|hospital"),
    byUnit: groupBy("units?|departments?", "unit|department", true),
    full: /\bfull\b|\ball (the )?(data|history|time)\b|\bquarter\b|\bninety\b|\beverything\b/,
  },
  newShape:
    /\b(top|bottom) (\d+|three|five|ten)\b|\bhour of (the )?day\b|\bby hour\b|\bper hour\b|\bhourly\b|\barrivals?\b|\bvisits?\b|\bencounters?\b|\bcensus\b|\bby shift\b|\bstaff type\b|\bseverity\b|\bdisposition\b|\bon[- ]time status\b|\bevent type\b|\bday of (the )?week\b|\bweekday\b|\bby room\b|\bdistribution\b|\bcorrelat|\brelationship\b/,
  audience: "a hospital system's executive meeting",
  owners: 'one of CEO, CFO, CMO, CNO, COO, or a person\'s name if one is given. "Chief nursing officer" is CNO, and so on.',
  ownerExample: "Run a falls huddle on 4 West",
};

// ---------- payer ----------

const PAYER_METRICS: Record<string, MetricInfo> = {
  mlr_pct: { label: "Medical loss ratio", kind: "pct", additive: false, words: /\bmlr\b|medical loss ratio|loss ratio|medical ratio|\bmbr\b/, higherIsWorse: true },
  pmpm_cost_usd: { label: "PMPM cost", kind: "usd_unit", additive: false, words: /\bpmpm\b|per member per month|medical cost|cost trend|cost per member/, higherIsWorse: true },
  members: { label: "Membership", kind: "members", additive: false, stock: true, words: /\bmembers(hip)?\b|\benroll(ment|ed|ees)?\b|\blives\b|redetermination|\bdisenroll\w*|\battrition\b/, higherIsWorse: false },
  pa_turnaround_hours: { label: "Prior auth turnaround", kind: "hours", additive: false, words: /prior auth\w*|\bpa\b|\bauthorization|\bturnaround\b|\btat\b|\bimaging\b/, higherIsWorse: true },
  claim_denial_rate_pct: { label: "Claim denial rate", kind: "pct", additive: false, words: /\bdenial|\bdenied\b|\bdenials\b/, higherIsWorse: true },
  er_visits_per_1000: { label: "ER visits per 1,000", kind: "per1000", additive: false, words: /\ber\b|\bed visits?\b|emergency|\ber visits?\b/, higherIsWorse: true },
  care_gap_closure_pct: { label: "Care gap closure", kind: "pct", additive: false, words: /care gaps?|gap closure|\bstars?\b|\bhedis\b|\bscreening\b|\bbreast\b|mammogra\w*|\bquality\b/, higherIsWorse: false },
  complaints_per_1000: { label: "Complaints per 1,000", kind: "per1000", additive: false, words: /complaint\w*|grievance\w*|\bcahps\b|\bappeals?\b/, higherIsWorse: true },
  specialty_rx_cost_usd: { label: "Specialty Rx cost", kind: "usd", additive: true, words: /specialty|\bglp[- ]?1s?\b|\bpharmacy\b|\brx\b|\bdrugs?\b|ozempic|wegovy|semaglutide|tirzepatide/, higherIsWorse: true },
};

function payerUnit(question: string, mode: UnitMode): UnitHit {
  const q = question;
  let unit: string | null | undefined;
  if (/medicare advantage|\bma\b|\bmedicare\b/.test(q)) unit = "Medicare Advantage";
  else if (/medicaid/.test(q)) unit = "Medicaid";
  else if (/\bcommercial\b|\bemployer\b/.test(q)) unit = "Commercial";
  else if (mode === "command" && /\ball (lines of business|lobs|products)\b|\btotal plan\b|\bwhole plan\b|\bdrop the (lob|line of business)\b/.test(q)) unit = null;
  else if (mode !== "command") unit = null;
  return { unit, q };
}

export const PAYER: Domain = {
  id: "payer",
  title: "Health Plan Executive QBR",
  subtitle: "Cascadia Health Plan · Executive QBR",
  schema: "VOICE_EXEC_ROOM.PAYER",
  briefView: "VOICE_EXEC_ROOM.PAYER.DAY_BRIEF",
  semanticView: "VOICE_EXEC_ROOM.PAYER.PAYER_OPS_SV",
  agentSchema: "PAYER",
  agentName: "PAYER_EXEC_AGENT",
  facilityLabel: "region",
  facilityPlural: "regions",
  unitLabel: "line of business",
  unitPlural: "lines of business",
  FACILITIES: ["North", "Central", "South"],
  UNITS: ["Commercial", "Medicare Advantage", "Medicaid"],
  METRICS: PAYER_METRICS,
  defaultMetric: "mlr_pct",
  defaultFacility: null,
  defaultUnit: "Medicare Advantage",
  windowMax: 180,
  windowOptions: [7, 14, 30, 60, 90, 180],
  get quarters() { return { qtd: { from: shifted("2026-10-01"), to: shifted("2026-12-04") }, last: { from: shifted("2026-07-01"), to: shifted("2026-09-30") } }; },
  parseUnit: payerUnit,
  where: (facility, unit) => {
    const region = facility ? `in the ${facility} region` : "across all regions";
    return unit ? `for ${unit} ${region}` : region;
  },
  rx: {
    command:
      /\b(show|display|chart|graph|plot|put|pull up|break(s|ing)? (it |that |this )?down|breakdown|split|by (regions?|markets?|lines? of business|lobs?|products?|segments?|week|day)|per (region|lob|line of business)|each (region|lob|line of business)|compare|comparison|versus|vs|side by side|just|only|all (regions|lines of business|lobs|products)|whole plan|plan[- ]wide|enterprise|(last|past) \w+ (days?|weeks?|months?)|full|weekly|daily|monthly|by (the )?month|month by month|bars?|column|line chart|line|switch|instead|swap|change|reset|zoom|back to|(this|last|prior|previous) quarter|qtd|quarter to date)\b/,
    strong: /\b(show|display|chart|graph|plot|put|pull up|break(s|ing)? (it |that |this )?down|by (regions?|lobs?|lines? of business|products?)|compare|bar|line chart|switch|reset)\b/,
    allFacilities: /\ball (the )?(regions|markets|three)\b|\bwhole plan\b|\bplan[- ]?wide\b|\benterprise\b|\bevery region\b|\ball of them\b/,
    byFacility: groupBy("regions?|markets?|geograph(?:y|ies)|states?|areas?", "region|market|state|area"),
    byUnit: groupBy("lines? of business|lobs?|products?|segments?|business lines?", "line of business|lob|product|segment", true),
    full: /\bfull\b|\ball (the )?(data|history|time)\b|\bsix months\b|\bhalf( a)? year\b|\beverything\b/,
  },
  newShape:
    /\b(top|bottom) (\d+|three|five|ten)\b|\bservice categor\w*|\bby categor\w*|\bcategory\b|\bdrug class\b|\bby (drug|therapy|provider|specialty|measure|plan|service|setting|reason)\b|\bby week and\b|\bday of (the )?week\b|\bdistribution\b|\bcorrelat|\brelationship\b/,
  detail: /\bbreast\b|mammogra\w*|\bcolorectal\b|\bdiabet\w*|\ba1c\b|\bimaging\b|\bmri\b|\bglp[- ]?1s?\b|ozempic|wegovy|semaglutide|tirzepatide|\binpatient\b|\bradiology\b/,
  authorHint:
    "PMPM (per member per month) means paid claim dollars divided by member months: for a breakdown such as by service category, divide each category's paid dollars by the average monthly membership of the same line of business and region times the number of months in the period; never show raw paid totals as PMPM. MA means Medicare Advantage; LOB means line of business.",
  audience: "a health plan's executive quarterly business review (QBR)",
  owners:
    'one of CEO, CFO, CMO, COO, VP Stars, VP Network, VP Pharmacy, or a person\'s name if one is given. "VP of Stars", "Stars lead" or "VP Quality" is VP Stars; "VP of Network" is VP Network; and so on.',
  ownerExample: "Launch breast cancer screening outreach for Medicare Advantage",
};

export const DOMAINS: Record<DomainId, Domain> = { provider: PROVIDER, payer: PAYER };

/** `domain` from a request: provider unless it is exactly "payer". */
export function domainOf(value: unknown): DomainId {
  return typeof value === "string" && value.trim().toLowerCase() === "payer" ? "payer" : "provider";
}

/** The config for one domain: its agent, briefing and schema. */
export function configFor(config: Config, domain: Domain): Config {
  if (domain.id === "provider") return config;
  return { ...config, agentSchema: domain.agentSchema, agentName: domain.agentName, briefView: domain.briefView };
}
