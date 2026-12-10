// The command-line bootstrap refuses anything but the allowlisted endpoint, and for prod takes the database only from the shell.
// Every case here is refused before any connection; the hosts are made up. Runs in an empty folder with its own .env.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = (endpoint: string) => `postgresql://u:p@${endpoint}.region.aws.neon.tech/db`;
const PROD = url("ep-fake-prod-1111");
const DEV = url("ep-fake-dev-2222");

const dir = mkdtempSync(join(tmpdir(), "bootstrap-cli-"));
writeFileSync(join(dir, ".env"), `YUMMY_PROD_ENDPOINT=ep-fake-prod-1111\nYUMMY_DEV_ENDPOINT=ep-fake-dev-2222\nDIRECT_URL=${PROD}\nDATABASE_URL=${PROD}\n`);

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), join(process.cwd(), "scripts/bootstrap-tenants.ts"), ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH, TSX_TSCONFIG_PATH: join(process.cwd(), "tsconfig.json"), NODE_ENV: "test", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(r.status, 1, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
  assert.ok(!r.stdout.includes("DB endpoint:"), "got past the guard");
  return r.stderr;
}

try {
  assert.match(run([]), /Usage: .*--target dev\|prod/);
  // .env alone is never enough for prod, nor is one shell variable of the two
  assert.match(run(["--target", "prod"]), /must both be set in the shell for prod/);
  assert.match(run(["--target", "prod"], { DIRECT_URL: PROD }), /must both be set in the shell/);
  assert.match(run(["--target", "prod"], { DATABASE_URL: PROD }), /must both be set in the shell/);
  assert.match(run(["--target", "prod"], { DIRECT_URL: DEV, DATABASE_URL: DEV }), /that is the DEV endpoint/);
  assert.match(run(["--target", "prod"], { DIRECT_URL: PROD, DATABASE_URL: DEV }), /DATABASE_URL points at ep-fake-dev-2222/);
  assert.match(run(["--target", "dev"]), /that is the PROD endpoint/);
  console.log("ok  bootstrap command: guarded for dev and prod");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
