#!/usr/bin/env python3
"""Load the PDFs in documents/pdf into Snowflake and index them for Cortex Search.

Nothing here knows about a particular document: the catalog comes from each source file's front matter,
page text comes from AI_PARSE_DOCUMENT, chunks from SPLIT_TEXT_RECURSIVE_CHARACTER, and every line's position
(for highlighting a cited passage in the page image) is measured from the PDF itself.

    python3 load_documents.py [--connection hcls_demo]
"""
import argparse
import base64
import os
import re
from pathlib import Path

import fitz  # PyMuPDF
import snowflake.connector

ROOT = Path(__file__).parent
DB, SCHEMA = "VOICE_EXEC_ROOM", "DOCS"
APP_ROLE, WAREHOUSE = "VOICE_ROOM_ROLE", "VOICE_ROOM_WH"
# NO_ADMIN=1: run as the connection's own role (it owns everything it creates), no grants.
NO_ADMIN = os.environ.get("NO_ADMIN") == "1"
DPI = 110


def front_matter(path: Path) -> dict:
    m = re.match(r"^---\n(.*?)\n---\n", path.read_text(), re.S)
    meta = {}
    for line in (m.group(1) if m else "").splitlines():
        k, _, v = line.partition(":")
        meta[k.strip()] = v.strip()
    return meta


def page_lines(page: "fitz.Page"):
    """Every text line on the page with its bounding box (PDF points, origin top-left)."""
    out = []
    for block in page.get_text("dict")["blocks"]:
        for line in block.get("lines", []):
            text = "".join(span["text"] for span in line["spans"]).strip()
            if text:
                x0, y0, x1, y1 = line["bbox"]
                out.append((text, x0, y0, x1, y1))
    out.sort(key=lambda r: (round(r[2]), r[1]))
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--connection", default="hcls_demo")
    args = ap.parse_args()
    con = snowflake.connector.connect(connection_name=args.connection)
    cur = con.cursor()
    run = lambda sql, *b: cur.execute(sql, *b)

    run(f"USE ROLE {APP_ROLE}" if NO_ADMIN else "USE ROLE ACCOUNTADMIN")
    run(f"USE WAREHOUSE {WAREHOUSE}")
    run(f"CREATE SCHEMA IF NOT EXISTS {DB}.{SCHEMA}")
    run(f"USE SCHEMA {DB}.{SCHEMA}")
    run("CREATE STAGE IF NOT EXISTS DOCS_STAGE DIRECTORY = (ENABLE = TRUE) ENCRYPTION = (TYPE = 'SNOWFLAKE_SSE')")
    run("CREATE OR REPLACE TABLE DOC_CATALOG (DOC_ID VARCHAR, DOMAIN VARCHAR, TITLE VARCHAR, SUBTITLE VARCHAR, VERSION VARCHAR, FILE_NAME VARCHAR, PAGE_COUNT NUMBER)")
    run("CREATE OR REPLACE TABLE DOC_LINES (DOC_ID VARCHAR, PAGE_NO NUMBER, LINE_NO NUMBER, TEXT VARCHAR, X0 FLOAT, Y0 FLOAT, X1 FLOAT, Y1 FLOAT, PAGE_W FLOAT, PAGE_H FLOAT)")
    run("CREATE OR REPLACE TABLE DOC_PAGE_IMAGES (DOC_ID VARCHAR, PAGE_NO NUMBER, WIDTH NUMBER, HEIGHT NUMBER, PNG_BASE64 VARCHAR)")

    for md in sorted((ROOT / "src").glob("*.md")):
        meta = front_matter(md)
        pdf = ROOT / "pdf" / f"{meta['id']}.pdf"
        doc = fitz.open(pdf)
        run(f"PUT 'file://{pdf}' @DOCS_STAGE/pdf/ AUTO_COMPRESS = FALSE OVERWRITE = TRUE")
        run("INSERT INTO DOC_CATALOG VALUES (%s,%s,%s,%s,%s,%s,%s)", (meta["id"], meta.get("domain", ""), meta["title"], meta.get("subtitle", ""), meta.get("version", ""), pdf.name, doc.page_count))
        lines, images = [], []
        for i, page in enumerate(doc, start=1):
            w, h = page.rect.width, page.rect.height
            for n, (text, x0, y0, x1, y1) in enumerate(page_lines(page), start=1):
                lines.append((meta["id"], i, n, text, x0, y0, x1, y1, w, h))
            pix = page.get_pixmap(dpi=DPI)
            images.append((meta["id"], i, pix.width, pix.height, base64.b64encode(pix.tobytes("png")).decode()))
        cur.executemany("INSERT INTO DOC_LINES VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)", lines)
        cur.executemany("INSERT INTO DOC_PAGE_IMAGES VALUES (%s,%s,%s,%s,%s)", images)
        print(f"loaded {meta['id']}: {doc.page_count} pages, {len(lines)} lines")

    # Page text by AI_PARSE_DOCUMENT (layout mode keeps tables and headings), then chunks within each page.
    run("CREATE OR REPLACE TABLE DOC_PAGES AS SELECT c.DOC_ID, p.value:index::NUMBER + 1 AS PAGE_NO, p.value:content::VARCHAR AS CONTENT "
        "FROM DOC_CATALOG c, LATERAL FLATTEN(AI_PARSE_DOCUMENT(TO_FILE('@DOCS_STAGE', 'pdf/' || c.FILE_NAME), {'mode': 'LAYOUT', 'page_split': TRUE}):pages) p")
    run("CREATE OR REPLACE TABLE DOC_CHUNKS CHANGE_TRACKING = TRUE AS "
        "SELECT c.DOC_ID || '-p' || p.PAGE_NO || '-' || ch.index AS CHUNK_ID, c.DOC_ID, c.DOMAIN, c.TITLE, p.PAGE_NO, ch.index AS CHUNK_NO, ch.value::VARCHAR AS CHUNK_TEXT "
        "FROM DOC_PAGES p JOIN DOC_CATALOG c USING (DOC_ID), "
        "LATERAL FLATTEN(SNOWFLAKE.CORTEX.SPLIT_TEXT_RECURSIVE_CHARACTER(p.CONTENT, 'markdown', 700, 100)) ch")
    run("SELECT COUNT(*) FROM DOC_CHUNKS")
    print("chunks:", cur.fetchone()[0])

    for domain in ("provider", "payer"):
        run(f"CREATE OR REPLACE CORTEX SEARCH SERVICE DOCS_SEARCH_{domain.upper()} ON CHUNK_TEXT ATTRIBUTES DOC_ID, TITLE, PAGE_NO "
            f"WAREHOUSE = {WAREHOUSE} TARGET_LAG = '1 day' AS SELECT CHUNK_ID, DOC_ID, TITLE, PAGE_NO, CHUNK_TEXT FROM DOC_CHUNKS WHERE DOMAIN = '{domain}'")
        print("search service ready:", f"DOCS_SEARCH_{domain.upper()}")

    for sql in () if NO_ADMIN else (f"GRANT USAGE ON SCHEMA {DB}.{SCHEMA} TO ROLE {APP_ROLE}",
                f"GRANT SELECT ON ALL TABLES IN SCHEMA {DB}.{SCHEMA} TO ROLE {APP_ROLE}",
                f"GRANT USAGE ON CORTEX SEARCH SERVICE {DB}.{SCHEMA}.DOCS_SEARCH_PROVIDER TO ROLE {APP_ROLE}",
                f"GRANT USAGE ON CORTEX SEARCH SERVICE {DB}.{SCHEMA}.DOCS_SEARCH_PAYER TO ROLE {APP_ROLE}"):
        run(sql)
    con.close()


if __name__ == "__main__":
    main()
