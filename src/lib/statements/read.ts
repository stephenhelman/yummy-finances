// A statement PDF, read by whichever parser recognises it.
import { isBoaChecking, parseBoaChecking } from "@/lib/statements/boa";
import { isChaseCard, parseChaseCard } from "@/lib/statements/chase";
import { isChaseChecking, parseChaseChecking } from "@/lib/statements/chase-checking";
import { extractItems } from "@/lib/statements/extract";
import { UnknownFormat, type ParsedStatement } from "@/lib/statements/types";

/** For a file known to hold one account. */
export async function readStatement(pdf: Uint8Array): Promise<ParsedStatement> {
  const { statements } = await readStatementFile(pdf);
  if (statements.length !== 1) throw new UnknownFormat("This file holds several accounts.");
  return statements[0];
}

/** Every account in the file: one statement each. */
export async function readStatementFile(pdf: Uint8Array, maxPages?: number): Promise<{ statements: ParsedStatement[]; pageCount: number }> {
  const doc = await extractItems(pdf, maxPages);
  if (!doc.items.length) throw new UnknownFormat("No text in this PDF: it looks like a scan.");
  const parse = isBoaChecking(doc) ? (d: typeof doc) => [parseBoaChecking(d)] : isChaseCard(doc) ? (d: typeof doc) => [parseChaseCard(d)] : isChaseChecking(doc) ? parseChaseChecking : null;
  if (!parse) throw new UnknownFormat("Not a statement format this app can read.");
  return { statements: parse(doc), pageCount: doc.pages.length };
}
