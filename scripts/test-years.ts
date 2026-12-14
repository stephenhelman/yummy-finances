// Year selection: which years the pickers offer, and the Review screen's one-year queue. Pure; no database.
import assert from "node:assert/strict";
import { monthsStarted, pickYear, yearList } from "../src/lib/dates";
import { reviewYear, type TxnView } from "../src/lib/review/view";

assert.deepEqual(yearList(null, "2026-12"), ["2026"]);
assert.deepEqual(yearList("2024-03", "2026-12"), ["2026", "2025", "2024"]);
assert.deepEqual(yearList("2027-01", "2026-12"), ["2026"], "data dated ahead adds no year");
assert.equal(yearList("0001-01", "2026-12").at(-1), "2000", "a stray date makes no list of centuries");
assert.equal(pickYear("2025", ["2026", "2025"]), "2025");
assert.equal(pickYear("2019", ["2026", "2025"]), "2026");
assert.equal(pickYear(undefined, ["2026"]), "2026");
assert.deepEqual(monthsStarted("2026", "2026-03"), ["2026-03", "2026-02", "2026-01"]);
assert.equal(monthsStarted("2025", "2026-03").length, 12);
assert.equal(monthsStarted("2025", "2026-03")[0], "2025-12");

const row = (month: string) => ({ id: month, month }) as TxnView;
const all = [row("2026-02"), row("2024-05"), row("2024-06")];
const pick = (asked: { year?: string; month?: string }) => reviewYear(all, asked, "2026-12");

assert.equal(pick({}).year, "2026");
assert.deepEqual(pick({}).years, [{ year: "2026", count: 1 }, { year: "2024", count: 2 }]);
assert.deepEqual(pick({ year: "2024" }).queue.map((t) => t.month), ["2024-05", "2024-06"]);
assert.equal(pick({ month: "2024-05", year: "2026" }).year, "2024", "the month decides");
assert.equal(pick({ month: "2025-01" }).year, "2025", "a finished past year stays selected");
assert.equal(pick({ year: "2030" }).year, "2026");
assert.equal(pick({ year: "nonsense" }).year, "2026");

console.log("ok  years: pickers and the one-year review queue");
