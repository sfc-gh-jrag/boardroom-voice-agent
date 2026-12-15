#!/usr/bin/env python3
"""Turn the markdown sources in documents/src into formatted PDFs in documents/pdf.

General-purpose: a small markdown subset (front matter, #/## headings, paragraphs, bullet and numbered
lists, pipe tables) becomes a letter-size document with a running header and page numbers.
"""
import re
import sys
from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import inch
from reportlab.platypus import BaseDocTemplate, Frame, ListFlowable, ListItem, PageTemplate, Paragraph, Spacer, Table, TableStyle

ROOT = Path(__file__).parent
SRC, OUT = ROOT / "src", ROOT / "pdf"
INK, MUTED, ACCENT, LINE = colors.HexColor("#1b2a41"), colors.HexColor("#5b6b82"), colors.HexColor("#1f6fb2"), colors.HexColor("#c9d3e0")

BODY = ParagraphStyle("body", fontName="Helvetica", fontSize=10.5, leading=15.5, textColor=INK, spaceAfter=7, alignment=TA_LEFT)
H1 = ParagraphStyle("h1", parent=BODY, fontName="Helvetica-Bold", fontSize=14, leading=18, textColor=ACCENT, spaceBefore=12, spaceAfter=7)
H2 = ParagraphStyle("h2", parent=BODY, fontName="Helvetica-Bold", fontSize=11.5, leading=15, spaceBefore=8, spaceAfter=5)
CELL = ParagraphStyle("cell", parent=BODY, fontSize=9.5, leading=13, spaceAfter=0)
CELL_H = ParagraphStyle("cellh", parent=CELL, fontName="Helvetica-Bold")
TITLE = ParagraphStyle("title", parent=BODY, fontName="Helvetica-Bold", fontSize=22, leading=27, spaceAfter=6)
SUB = ParagraphStyle("sub", parent=BODY, fontSize=12.5, leading=17, textColor=MUTED, spaceAfter=3)


def esc(text: str) -> str:
    text = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    text = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", text)
    return re.sub(r"(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)", r"<i>\1</i>", text)


def parse(text: str):
    meta = {}
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if m:
        for line in m.group(1).splitlines():
            k, _, v = line.partition(":")
            meta[k.strip()] = v.strip()
        text = text[m.end():]
    blocks, lines, i = [], text.splitlines(), 0
    while i < len(lines):
        line = lines[i].rstrip()
        if not line.strip():
            i += 1
        elif line.startswith("## "):
            blocks.append(("h2", line[3:])); i += 1
        elif line.startswith("# "):
            blocks.append(("h1", line[2:])); i += 1
        elif line.startswith("|"):
            rows = []
            while i < len(lines) and lines[i].startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                if not all(re.fullmatch(r":?-{2,}:?", c) for c in cells):
                    rows.append(cells)
                i += 1
            blocks.append(("table", rows))
        elif re.match(r"^(- |\d+\. )", line):
            ordered = bool(re.match(r"^\d+\. ", line))
            items = []
            while i < len(lines) and re.match(r"^(- |\d+\. )", lines[i]):
                items.append(re.sub(r"^(- |\d+\. )", "", lines[i].rstrip())); i += 1
            blocks.append(("ol" if ordered else "ul", items))
        else:
            para = [line]; i += 1
            while i < len(lines) and lines[i].strip() and not re.match(r"^(#|\||- |\d+\. )", lines[i]):
                para.append(lines[i].rstrip()); i += 1
            blocks.append(("p", " ".join(para)))
    return meta, blocks


def build(path: Path) -> Path:
    meta, blocks = parse(path.read_text())
    out = OUT / f"{meta['id']}.pdf"
    width, height = letter

    def chrome(canvas, doc):
        canvas.saveState()
        canvas.setFont("Helvetica", 8.5)
        canvas.setFillColor(MUTED)
        canvas.drawString(inch, height - 0.6 * inch, f"{meta['id']}  |  {meta['title']}")
        canvas.drawRightString(width - inch, height - 0.6 * inch, f"Version {meta['version']}")
        canvas.setStrokeColor(LINE)
        canvas.line(inch, height - 0.67 * inch, width - inch, height - 0.67 * inch)
        canvas.drawString(inch, 0.55 * inch, "Cascadia synthetic demo document. Not real policy.")
        canvas.drawRightString(width - inch, 0.55 * inch, f"Page {doc.page}")
        canvas.restoreState()

    doc = BaseDocTemplate(str(out), pagesize=letter, leftMargin=inch, rightMargin=inch, topMargin=inch, bottomMargin=0.9 * inch, title=meta["title"], author="Cascadia")
    doc.addPageTemplates([PageTemplate(id="p", frames=[Frame(inch, 0.9 * inch, width - 2 * inch, height - 1.9 * inch, id="f")], onPage=chrome)])
    story = [Spacer(1, 0.25 * inch), Paragraph(esc(meta["title"]), TITLE), Paragraph(esc(meta.get("subtitle", "")), SUB), Paragraph(f"Document {meta['id']}  |  Version {meta['version']}", SUB), Spacer(1, 0.2 * inch)]
    avail = width - 2 * inch
    for kind, val in blocks:
        if kind == "h1":
            story.append(Paragraph(esc(val), H1))
        elif kind == "h2":
            story.append(Paragraph(esc(val), H2))
        elif kind == "p":
            story.append(Paragraph(esc(val), BODY))
        elif kind in ("ul", "ol"):
            story.append(ListFlowable([ListItem(Paragraph(esc(t), BODY), leftIndent=14) for t in val], bulletType="bullet" if kind == "ul" else "1", bulletFontSize=9, leftIndent=16, spaceAfter=4))
        elif kind == "table":
            data = [[Paragraph(esc(c), CELL_H if r == 0 else CELL) for c in row] for r, row in enumerate(val)]
            t = Table(data, colWidths=[avail / len(val[0])] * len(val[0]), repeatRows=1)
            t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e8f1fa")), ("GRID", (0, 0), (-1, -1), 0.5, LINE), ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4)]))
            story += [t, Spacer(1, 8)]
    doc.build(story)
    return out


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    for md in sorted(SRC.glob("*.md")):
        print("built", build(md).name)
