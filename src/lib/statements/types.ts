// What a parser makes of a statement. Money is cents. A row's amount is in OUR sign (positive = money out, as on
// BankTransaction); the summary and section totals keep the sign the statement PRINTS (deposits positive, the rest negative).

export type Section = "deposits" | "withdrawals" | "checks" | "fees";
export const SECTIONS: readonly Section[] = ["deposits", "withdrawals", "checks", "fees"];

export type StatementRow = {
  section: Section;
  page: number;
  date: string; // YYYY-MM-DD, the date the bank posted it
  description: string;
  amountCents: number; // positive = money out
  checkNumber?: string;
};

export type ParsedStatement = {
  format: "boa-checking";
  periodStart: string;
  periodEnd: string;
  last4: string;
  /** false when a page header names another account than the first page does */
  headersMatch: boolean;
  openingCents: number;
  closingCents: number;
  summary: Record<Section, number>;
  /** The "Total …" line under each section, where one is printed. */
  sectionTotals: Partial<Record<Section, number>>;
  /** Row counts the statement prints, where it does. */
  printedCounts: Partial<Record<Section, number>>;
  /** "# of withdrawals/debits": the bank counts checks and service fees in it too. */
  printedDebitCount?: number;
  /** Each card's "Subtotal" line beside the sum of the rows under its heading. */
  cardSubtotals: { page: number; printedCents: number; rowsCents: number }[];
  dailyBalances: { date: string; balanceCents: number }[];
  rows: StatementRow[];
  /** Lines the parser could not account for. Page and position only: never the text. */
  problems: string[];
};

/** The file is not a statement this code reads. The message never quotes the document. */
export class UnknownFormat extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnknownFormat";
  }
}
