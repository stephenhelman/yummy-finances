"use client";

import { startTransition, useActionState, useState } from "react";
import { cloverAction, type CloverState } from "./actions";

/** The token is only ever sent, never shown: a saved one stays on the server, and a blank box means "keep it". */
export function CloverForm({ slug, merchantId, saved }: { slug: string; merchantId: string; saved: boolean }) {
  const [state, run, pending] = useActionState<CloverState, FormData>(cloverAction.bind(null, slug), null);
  const [merchant, setMerchant] = useState(merchantId);
  const [token, setToken] = useState("");

  const submit = (intent: "test" | "save") => {
    const data = new FormData();
    data.set("merchantId", merchant);
    data.set("token", token);
    data.set("intent", intent);
    startTransition(() => run(data));
  };

  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); submit("save"); }}>
      <div className="field">
        <label htmlFor="c-merchant">Merchant id</label>
        <input id="c-merchant" className="input" value={merchant} onChange={(e) => setMerchant(e.target.value)} autoCapitalize="none" autoCorrect="off" autoComplete="off" />
      </div>
      <div className="field">
        <label htmlFor="c-token">API token</label>
        <input id="c-token" type="password" className="input" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" placeholder={saved ? "Saved. Paste only to replace it" : "Paste the token"} />
      </div>
      {state ? <p className={`alert ${state.ok ? "alert-ok" : "alert-bad"}`} role="status">{state.message}</p> : null}
      <div className="row">
        <button type="button" className="btn btn-secondary" disabled={pending} onClick={() => submit("test")}>Test connection</button>
        <button type="submit" className="btn btn-primary" disabled={pending}>Save</button>
      </div>
    </form>
  );
}
