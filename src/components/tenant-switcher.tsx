import Link from "next/link";
import { tenantPath } from "@/lib/paths";

/** The header's title, and the way to the person's other books. It lists their memberships and nothing else. */
export function TenantSwitcher({ current, tenants, canCreate }: { current: { slug: string; name: string }; tenants: { slug: string; name: string }[]; canCreate: boolean }) {
  return (
    // keyed by tenant, so it is closed again after switching
    <details className="switcher" key={current.slug}>
      <summary className="app-title" aria-label={`${current.name}. Switch business`}>
        <small>Yummy Finances</small>
        {current.name} <span aria-hidden="true">▾</span>
      </summary>
      <ul className="switcher-menu">
        {tenants.map((t) => (
          <li key={t.slug}>
            <Link href={tenantPath(t.slug)} aria-current={t.slug === current.slug ? "page" : undefined} prefetch={false}>{t.name}</Link>
          </li>
        ))}
        {canCreate ? <li><Link href="/tenants/new" className="switcher-new">New business or account</Link></li> : null}
      </ul>
    </details>
  );
}
