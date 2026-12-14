"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

const ITEMS = [
  { sub: "", label: "Dashboard", exact: true },
  { sub: "/review", label: "Review", exact: false, badge: true },
  { sub: "/transactions", label: "Transactions", exact: false },
  { sub: "/reports", label: "Reports", exact: false },
  { sub: "/rules", label: "Rules", exact: false },
  { sub: "/connections", label: "Connections", exact: false },
] as const;

/** `reviewCount` is null when categorization hasn't run yet (no badge). */
export function AdminNav({ base, reviewCount, canManage = false }: { base: string; reviewCount: number | null; canManage?: boolean }) {
  const pathname = usePathname();
  const nav = useRef<HTMLElement>(null);
  // On a phone the nav scrolls sideways: keep the current page's tab in view.
  useEffect(() => {
    nav.current?.querySelector<HTMLElement>('[aria-current="page"]')?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [pathname]);
  return (
    <nav className="nav" aria-label="Main" ref={nav}>
      {[...ITEMS, ...(canManage ? [{ sub: "/statements", label: "Statements", exact: false } as const, { sub: "/settings", label: "Settings", exact: false } as const] : [])].map((i) => {
        const href = `${base}${i.sub}`;
        const current = i.exact ? pathname === href : pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link key={href} href={href} aria-current={current ? "page" : undefined}>
            {i.label}
            {"badge" in i && reviewCount ? <span className="nav-badge num" aria-label={`${reviewCount} to review`}>{reviewCount > 99 ? "99+" : reviewCount}</span> : null}
          </Link>
        );
      })}
    </nav>
  );
}
