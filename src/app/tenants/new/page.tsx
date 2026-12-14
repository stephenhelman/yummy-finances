import type { Metadata } from "next";
import Link from "next/link";
import { Notice } from "@/components/review/txn-card";
import { TREATMENT_LABEL } from "@/lib/review/category-rules";
import type { CategoryTreatment } from "@/lib/report/template";
import { copyChoices, mayCreateTenants } from "@/lib/system/create-tenant";
import { requireUser } from "@/lib/system/request-user";
import { INCOME_LABELS } from "@/lib/tenants/input";
import { createTenantAction } from "./actions";

export const metadata: Metadata = { title: "New business or account" };

type Params = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

export default async function NewTenantPage({ searchParams }: { searchParams: Params }) {
  const user = await requireUser();
  const sp = await searchParams;
  if (!user || !(await mayCreateTenants(user.who.userId))) {
    return (
      <section className="card">
        <h1>New business or account</h1>
        <p>Only the platform admin, or someone who already owns a business here, can create one.</p>
      </section>
    );
  }
  const memberships = await user.tenants();
  const from = one(sp.from);
  const choices = from ? await copyChoices(user.who.userId, from) : null;
  const zones = Intl.supportedValuesOf("timeZone");
  const groups = [...new Set((choices?.categories ?? []).map((c) => c.group))];

  return (
    <>
      <h1>New business or account</h1>
      <Notice notice={one(sp.notice)} error={one(sp.error) ?? (from && !choices ? "You can only copy from one you belong to." : undefined)} />

      <form method="get" className="card stack">
        <div className="field">
          <label htmlFor="from">Start from</label>
          <select id="from" name="from" className="input" defaultValue={choices?.slug ?? ""}>
            <option value="">Blank (only the categories every one has)</option>
            {memberships.map((m) => <option key={m.business.slug} value={m.business.slug}>Copy structure from {m.business.name}</option>)}
          </select>
        </div>
        <button type="submit" className="btn btn-secondary">{choices ? "Change" : "Choose"}</button>
        <p className="small muted">Copying takes categories and rules only. Bank accounts, transactions, connections and reports are never copied.</p>
      </form>

      <form key={choices?.slug ?? "blank"} action={createTenantAction} className="stack">
        <input type="hidden" name="from" value={choices?.slug ?? ""} />
        <section className="card stack" aria-labelledby="about-h">
          <h2 id="about-h">About it</h2>
          <div className="field"><label htmlFor="name">Name</label><input id="name" name="name" className="input" required maxLength={80} /></div>
          <div className="field">
            <label htmlFor="slug">Web address name</label>
            <input id="slug" name="slug" className="input" required maxLength={40} pattern="[a-z0-9]+(-[a-z0-9]+)*" autoCapitalize="none" autoCorrect="off" placeholder="my-llc" />
            <p className="small muted">Lowercase letters, numbers and dashes. It can&rsquo;t be changed later.</p>
          </div>
          <div className="field">
            <label htmlFor="type">Type</label>
            <select id="type" name="type" className="input" defaultValue="BUSINESS">
              <option value="BUSINESS">Business</option>
              <option value="PERSONAL">Personal (in the app and CSV only)</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="incomeSource">Where does income come from?</label>
            <select id="incomeSource" name="incomeSource" className="input" defaultValue="BANK">
              {(["BANK", "POS", "NONE"] as const).map((s) => <option key={s} value={s}>{INCOME_LABELS[s]}{s === "POS" ? ", businesses only" : ""}</option>)}
            </select>
          </div>
          <div className="field">
            <label htmlFor="timezone">Timezone</label>
            <select id="timezone" name="timezone" className="input" defaultValue="America/Denver">
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
          </div>
        </section>

        {choices ? (
          <>
            <section className="card stack" aria-labelledby="cats-h">
              <h2 id="cats-h">Categories from {choices.name}</h2>
              {groups.map((g) => (
                <fieldset key={g ?? "top"} className="checks">
                  <legend>{g ?? "Top level"}</legend>
                  {choices.categories.filter((c) => c.group === g).map((c) => (
                    <label key={c.id} className="toggle">
                      <input type="checkbox" name="category" value={c.id} defaultChecked />
                      <span>{c.name} <span className="small muted">{TREATMENT_LABEL[c.treatment as CategoryTreatment]}{c.quickPick ? " · quick pick" : ""}</span></span>
                    </label>
                  ))}
                </fieldset>
              ))}
              <label className="toggle">
                <input type="checkbox" name="quickPicks" value="1" defaultChecked />
                <span>Keep the quick picks</span>
              </label>
            </section>

            <section className="card stack" aria-labelledby="rules-h">
              <h2 id="rules-h">Rules from {choices.name}</h2>
              <p className="small muted">Rules tied to a bank account or a person aren&rsquo;t offered. A ticked rule brings its category. Income rules are copied only if income comes from the bank.</p>
              {choices.rules.length ? choices.rules.map((r) => (
                <label key={r.id} className="toggle">
                  <input type="checkbox" name="rule" value={r.id} defaultChecked />
                  <span>{r.name}</span>
                </label>
              )) : <p className="muted">None.</p>}
            </section>
          </>
        ) : null}

        <button type="submit" className="btn btn-primary">Create</button>
        <Link href="/" className="btn btn-ghost">Cancel</Link>
      </form>
    </>
  );
}
