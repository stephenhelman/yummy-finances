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

/** What every format has. Opening and closing are the balances as the statement prints them (on a card, the amount owed). */
type StatementBase = {
  periodStart: string;
  periodEnd: string;
  last4: string;
  /** false when a page header names another account than the first page does */
  headersMatch: boolean;
  openingCents: number;
  closingCents: number;
  /** Lines the parser could not account for. Page and position only: never the text. */
  problems: string[];
};

export type BoaStatement = StatementBase & {
  format: "boa-checking";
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
};

// A card statement's summary lines. "credits" is payments and credits together, printed negative: every figure on a card
// statement already has our sign.
export type CardType = "credits" | "purchases" | "cashAdvances" | "balanceTransfers" | "fees" | "interest";
export const CARD_TYPES: readonly CardType[] = ["credits", "purchases", "cashAdvances", "balanceTransfers", "fees", "interest"];

export type CardRow = {
  section: CardType;
  page: number;
  date: string; // YYYY-MM-DD, the date of the transaction
  description: string;
  amountCents: number; // positive = money out
  /** The statement marks some rows with a leading "&"; it is not part of the name. */
  marked: boolean;
};

export type ChaseStatement = StatementBase & {
  format: "chase-card";
  summary: Record<CardType, number>;
  /** Each cardholder's "TRANSACTIONS THIS CYCLE" line beside the sum of the rows in that block. */
  cardTotals: { page: number; cardLast4: string; printedCents: number; rowsCents: number }[];
  rows: CardRow[];
};

// Chase checking and savings. A file can hold several accounts: each is a statement of its own.
export type CheckingSection = "deposits" | "checks" | "card" | "electronic" | "other" | "fees";
export const CHECKING_SECTIONS: readonly CheckingSection[] = ["deposits", "checks", "card", "electronic", "other", "fees"];

export type CheckingRow = {
  /** "detail": a single "Transaction Detail" table with signed amounts and a running balance, as savings accounts print. */
  section: CheckingSection | "detail";
  page: number;
  date: string; // YYYY-MM-DD, the date the bank posted it
  /** A card purchase: the day it was made, printed in its description. */
  txnDate?: string;
  description: string;
  amountCents: number; // positive = money out
  checkNumber?: string;
  /** "detail" rows: the balance printed beside the row. */
  balanceCents?: number;
};

export type ChaseCheckingStatement = StatementBase & {
  format: "chase-checking";
  /** The product name from the first page's table, when there is one. */
  accountName: string;
  summary: Record<CheckingSection, number>;
  sectionTotals: Partial<Record<CheckingSection, number>>;
  /** This account's line in the table of accounts on page 1. */
  table?: { openingCents: number; closingCents: number };
  /** How far the table's accounts are from its Total line. */
  tableTotal?: { openingOffCents: number; closingOffCents: number };
  dailyBalances: { date: string; balanceCents: number }[];
  rows: CheckingRow[];
};

export type ParsedStatement = BoaStatement | ChaseStatement | ChaseCheckingStatement;

/** The file is not a statement this code reads. The message never quotes the document. */
export class UnknownFormat extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnknownFormat";
  }
}
