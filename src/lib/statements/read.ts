// A statement PDF, read by whichever parser recognises it.
import { isBoaChecking, parseBoaChecking } from "@/lib/statements/boa";
import { isChaseCard, parseChaseCard } from "@/lib/statements/chase";
import { extractItems } from "@/lib/statements/extract";
import { UnknownFormat, type ParsedStatement } from "@/lib/statements/types";

export async function readStatement(pdf: Uint8Array): Promise<ParsedStatement> {
  return (await readStatementFile(pdf)).statement;
}

export async function readStatementFile(pdf: Uint8Array, maxPages?: number): Promise<{ statement: ParsedStatement; pageCount: number }> {
  const doc = await extractItems(pdf, maxPages);
  if (!doc.items.length) throw new UnknownFormat("No text in this PDF: it looks like a scan.");
  const parse = isBoaChecking(doc) ? parseBoaChecking : isChaseCard(doc) ? parseChaseCard : null;
  if (!parse) throw new UnknownFormat("Not a statement format this app can read.");
  return { statement: parse(doc), pageCount: doc.pages.length };
}
