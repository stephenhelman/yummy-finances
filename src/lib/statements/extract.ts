// A statement PDF as positioned pieces of text, in points from the bottom left of each page. No bank logic here: the parsers
// (and the masking script) work from these items.
import { getDocumentProxy } from "unpdf";

export type TextItem = { page: number; x: number; y: number; width: number; str: string };
export type Extracted = { pages: { width: number; height: number }[]; items: TextItem[] };

/** More pages than a statement has: refused before any page is read. */
export class TooManyPages extends Error {
  constructor(readonly pages: number) {
    super("too many pages");
    this.name = "TooManyPages";
  }
}

export async function extractItems(pdf: Uint8Array, maxPages = Infinity): Promise<Extracted> {
  // verbosity 0: the library's warnings can quote the document. A copy, because the library takes over the buffer.
  const doc = await getDocumentProxy(new Uint8Array(pdf), { verbosity: 0 });
  const out: Extracted = { pages: [], items: [] };
  try {
    if (doc.numPages > maxPages) throw new TooManyPages(doc.numPages);
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const { width, height } = page.getViewport({ scale: 1 });
      out.pages.push({ width, height });
      for (const item of (await page.getTextContent()).items) {
        if (!("str" in item) || !item.str.trim()) continue;
        out.items.push({ page: n, x: item.transform[4], y: item.transform[5], width: item.width, str: item.str });
      }
    }
  } finally {
    await doc.cleanup();
  }
  return out;
}

/** Items on the same baseline, left to right; lines top to bottom, page by page. */
export function toLines(items: readonly TextItem[], tolerance = 2): TextItem[][] {
  const sorted = [...items].sort((a, b) => a.page - b.page || b.y - a.y || a.x - b.x);
  const lines: TextItem[][] = [];
  for (const item of sorted) {
    const line = lines.at(-1);
    if (line && line[0].page === item.page && Math.abs(line[0].y - item.y) <= tolerance) line.push(item);
    else lines.push([item]);
  }
  return lines.map((l) => l.sort((a, b) => a.x - b.x));
}
