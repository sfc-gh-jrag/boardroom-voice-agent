import type { Config } from "./config.js";
import { binds, runSql, type AuthFn } from "./snowflake.js";

/**
 * Citations for answers drawn from documents. The Cortex Agent's search tool streams a citation for each
 * passage it used (chunk id, title, the passage text). Here each one is resolved to its document and page
 * from DOC_CHUNKS, then the lines of that page that make up the passage are found by matching the passage
 * against the page's measured lines (DOC_LINES), so the browser can highlight them on the page image.
 */

export type AgentCitation = { chunkId: string; title: string; text: string };

export type Highlight = { x: number; y: number; w: number; h: number };
export type Citation = {
  chunkId: string;
  docId: string;
  title: string;
  page: number;
  pageCount: number;
  /** Rectangles as fractions of the page (0 to 1), one per matching line. */
  highlights: Highlight[];
  /** The cited passage, as plain text. */
  snippet: string;
};

export const MAX_CITATIONS = 4;
const DOCS = "VOICE_EXEC_ROOM.DOCS";

/** Lowercase letters and digits only: markdown marks, table bars and spacing don't matter when matching. */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
/** The passage as readable text: markdown headings, table bars and list marks removed. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/^\s*\|?\s*-{3,}.*$/gm, " ")
    .replace(/[|#*]/g, " ")
    .replace(/^\s*[-\d]+[.)]?\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

type Line = { no: number; text: string; x0: number; y0: number; x1: number; y1: number; w: number; h: number };

/**
 * The lines of a page that belong to a passage. A line matches when its letters and digits appear in the
 * passage as one run. Running headers and footers are ignored. A short line (a table label such as "Red")
 * is added when it sits on the same row as a matching line.
 */
export function matchLines(passage: string, lines: Line[]): Line[] {
  const hay = squash(passage);
  if (!hay) return [];
  const body = lines.filter((l) => l.y0 > l.h * 0.075 && l.y1 < l.h * 0.925);
  const hit = new Set<number>();
  for (const l of body) {
    const needle = squash(l.text);
    if (needle.length >= 12 && hay.includes(needle)) hit.add(l.no);
  }
  const rows = body.filter((l) => hit.has(l.no));
  for (const l of body) {
    if (hit.has(l.no)) continue;
    const needle = squash(l.text);
    if (needle.length < 1 || !hay.includes(needle)) continue;
    const sameRow = rows.some((r) => Math.min(r.y1, l.y1) - Math.max(r.y0, l.y0) > 0.5 * (l.y1 - l.y0));
    if (sameRow) hit.add(l.no);
  }
  return body.filter((l) => hit.has(l.no));
}

/** Resolve the agent's citations to documents, pages and highlight rectangles. Never throws: no citations on failure. */
export async function resolveCitations(config: Config, auth: AuthFn, cited: AgentCitation[]): Promise<Citation[]> {
  const unique: AgentCitation[] = [];
  for (const c of cited) if (c.chunkId && !unique.some((u) => u.chunkId === c.chunkId)) unique.push(c);
  const picked = unique.slice(0, MAX_CITATIONS);
  if (!picked.length) return [];
  const marks = picked.map(() => "?").join(",");
  const chunkRows = await runSql(
    config,
    auth,
    `SELECT ch.CHUNK_ID, ch.DOC_ID, ch.PAGE_NO, ch.TITLE, cat.PAGE_COUNT FROM ${DOCS}.DOC_CHUNKS ch JOIN ${DOCS}.DOC_CATALOG cat USING (DOC_ID) WHERE ch.CHUNK_ID IN (${marks})`,
    binds(...picked.map((c) => c.chunkId)),
  );
  const byChunk = new Map(chunkRows.map((r) => [String(r[0]), { docId: String(r[1]), page: Number(r[2]), title: String(r[3]), pageCount: Number(r[4]) }]));
  const pages = [...new Set(picked.map((c) => byChunk.get(c.chunkId)).filter(Boolean).map((p) => `${p!.docId}|${p!.page}`))];
  const lineRows = pages.length
    ? await runSql(
        config,
        auth,
        `SELECT DOC_ID, PAGE_NO, LINE_NO, TEXT, X0, Y0, X1, Y1, PAGE_W, PAGE_H FROM ${DOCS}.DOC_LINES WHERE ${pages.map(() => "(DOC_ID = ? AND PAGE_NO = TO_NUMBER(?))").join(" OR ")} ORDER BY DOC_ID, PAGE_NO, LINE_NO`,
        binds(...pages.flatMap((p) => p.split("|"))),
      )
    : [];
  const linesBy = new Map<string, Line[]>();
  for (const r of lineRows) {
    const key = `${r[0]}|${r[1]}`;
    const list = linesBy.get(key) ?? [];
    list.push({ no: Number(r[2]), text: String(r[3]), x0: Number(r[4]), y0: Number(r[5]), x1: Number(r[6]), y1: Number(r[7]), w: Number(r[8]), h: Number(r[9]) });
    linesBy.set(key, list);
  }
  const out: Citation[] = [];
  for (const c of picked) {
    const at = byChunk.get(c.chunkId);
    if (!at) continue;
    const lines = linesBy.get(`${at.docId}|${at.page}`) ?? [];
    const matched = matchLines(c.text, lines);
    const highlights = matched.map((l) => ({ x: Math.max(0, (l.x0 - 3) / l.w), y: Math.max(0, (l.y0 - 1.5) / l.h), w: Math.min(1, (l.x1 - l.x0 + 6) / l.w), h: (l.y1 - l.y0 + 3) / l.h }));
    out.push({ chunkId: c.chunkId, docId: at.docId, title: at.title, page: at.page, pageCount: at.pageCount, highlights, snippet: plainText(c.text).slice(0, 400) });
  }
  return out;
}

/** One page image (PNG bytes), or undefined. Names are checked so nothing but a document id and page number reach SQL. */
export async function pageImage(config: Config, auth: AuthFn, docId: string, page: number): Promise<Buffer | undefined> {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(docId) || !Number.isInteger(page) || page < 1 || page > 500) return undefined;
  const rows = await runSql(config, auth, `SELECT PNG_BASE64 FROM ${DOCS}.DOC_PAGE_IMAGES WHERE DOC_ID = ? AND PAGE_NO = TO_NUMBER(?)`, binds(docId, String(page)));
  const b64 = rows[0]?.[0];
  return b64 ? Buffer.from(b64, "base64") : undefined;
}
