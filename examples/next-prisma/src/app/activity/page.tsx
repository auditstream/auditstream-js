import { headers } from "next/headers";
import Link from "next/link";
import type { ReactNode } from "react";
import { queryActivityFeed } from "../../lib/activity";
import { resolveDemoTenant } from "../../lib/actor";
import { ActivityFeed } from "./activity-feed";

export const dynamic = "force-dynamic";

export default async function ActivityPage(): Promise<ReactNode> {
  const tenant = resolveDemoTenant(await headers());
  const initialPage = tenant === undefined ? null : await queryActivityFeed({ tenant });

  return (
    <main style={{ padding: "1.5rem", fontFamily: "system-ui, sans-serif" }}>
      <p style={{ marginTop: 0 }}>
        <Link href="/">← Back to invoices demo</Link>
      </p>
      <h1>Activity Feed</h1>
      <p style={{ maxWidth: "56rem", color: "#52525b" }}>
        Copy-paste BFF pattern backed by <code>audit.query()</code> with keyset pagination,
        server-side actor display resolution, and allowlisted event summaries.
      </p>
      {initialPage === null ? (
        <p role="alert">
          No tenant for this request. Set <code>DEMO_TENANT</code> on the server, or send the{" "}
          <code>x-demo-tenant</code> header.
        </p>
      ) : (
        <ActivityFeed initialPage={initialPage} />
      )}
    </main>
  );
}
