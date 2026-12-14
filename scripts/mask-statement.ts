// npm run statements:mask -- private-statements/<file>.pdf [--pages 1-3]
// Writes the statement's layout with its contents masked (src/lib/statements/mask.ts) to private-statements/masked/, which is
// gitignored. Read the output before sharing it. Reads one file; no database, no network. Never prints what the PDF says.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { extractItems } from "../src/lib/statements/extract";
import { maskedReport } from "../src/lib/statements/mask";

const PRIVATE = "private-statements";

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--pages");
  const range = at >= 0 ? /^(\d+)(?:-(\d+))?$/.exec(args[at + 1] ?? "") : null;
  if (at >= 0 && !range) stop("--pages takes a page or a range, like 2 or 1-3");
  const input = args.find((a, i) => !a.startsWith("--") && !(at >= 0 && i === at + 1));
  if (!input) stop(`usage: npm run statements:mask -- ${PRIVATE}/<file>.pdf [--pages 1-3]`);

  // a real statement inside the repo must be in the ignored folder, so it can't be committed by accident
  const inRepo = relative(process.cwd(), resolve(input));
  if (!inRepo.startsWith("..") && !inRepo.startsWith(PRIVATE + sep)) stop(`Put the statement in ${PRIVATE}/ (gitignored) or keep it outside the repository.`);

  let bytes: Buffer;
  try {
    bytes = readFileSync(input);
  } catch {
    stop("Could not open that file.");
  }
  let doc;
  try {
    doc = await extractItems(bytes);
  } catch (e) {
    stop(`Could not read the PDF (${e instanceof Error ? e.name : "unknown error"}).`);
  }
  if (!doc.items.length) stop("No text in this PDF: it looks like a scan. Download the statement from the bank's site instead.");

  const dir = join(PRIVATE, "masked");
  mkdirSync(dir, { recursive: true });
  // named by content, not by the input's name, which may hold an account number
  const out = join(dir, `${createHash("sha256").update(bytes).digest("hex").slice(0, 8)}.txt`);
  writeFileSync(out, maskedReport(doc, range ? { from: Number(range[1]), to: Number(range[2] ?? range[1]) } : undefined));
  console.log(`Wrote ${out} (${doc.pages.length} pages, ${doc.items.length} text items). Read it before you share it.`);
}

main();
