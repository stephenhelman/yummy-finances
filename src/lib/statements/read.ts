// A statement PDF, read by whichever parser recognises it.
import { isBoaChecking, parseBoaChecking } from "@/lib/statements/boa";
import { extractItems } from "@/lib/statements/extract";
import { UnknownFormat, type ParsedStatement } from "@/lib/statements/types";

export async function readStatement(pdf: Uint8Array): Promise<ParsedStatement> {
  const doc = await extractItems(pdf);
  if (!doc.items.length) throw new UnknownFormat("No text in this PDF: it looks like a scan.");
  if (isBoaChecking(doc)) return parseBoaChecking(doc);
  throw new UnknownFormat("Not a statement format this app can read.");
}
