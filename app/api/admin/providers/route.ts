import { NextResponse } from "next/server";
import { requireAdminPermission } from "@/lib/admin-guard";
import { db } from "@/lib/db";
import {
  ensureProvidersSchema,
  fetchProviderBalance,
  getRegisteredProviders,
  testProviderConnection,
} from "@/lib/providers";
import { syncAllProvidersAndRoute } from "@/lib/routing-engine";
import { logAdminActivity } from "@/lib/admin";

export const dynamic = "force-dynamic";

async function guard() {
  const auth = await requireAdminPermission("services");
  if (!auth.authorized) {
    return { error: auth.response! };
  }
  return { user: auth.user! };
}

// Turn a provider name into a stable id: lowercase, non-alphanumeric
// runs become "_", leading/trailing "_" trimmed, max 50 chars.
function slugifyId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 50);
}

function isValidApiUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("https://") &&
    value.length > "https://".length
  );
}

export async function GET() {
  try {
    const g = await guard();
    if (g.error) return g.error;
    await ensureProvidersSchema();
    // Query registered providers with live balances and service count
    const providersRes = await db.query(
      `SELECT p.id, p.name, p.api_url, p.currency, p.balance_usd, p.enabled, p.priority, p.last_sync_at,
        COUNT(ps.id) AS service_count
      FROM vexo_providers p
      LEFT JOIN vexo_provider_services ps ON ps.provider_id = p.id
      GROUP BY p.id
      ORDER BY p.priority ASC, p.name ASC`
    );
    const statsRes = await db.query(
      `SELECT COUNT(*) AS total_routed,
        COUNT(*) FILTER (WHERE auto_route = true) AS auto_routed_count,
        COUNT(*) FILTER (WHERE enabled = true) AS enabled_count
      FROM vexo_routed_services`
    );
    return NextResponse.json({
      success: true,
      providers: providersRes.rows.map((row) => ({
        id: row.id,
        name: row.name,
        apiUrl: row.api_url,
        currency: row.currency || "USD",
        balanceUsd: Number(row.balance_usd || 0),
        enabled: Boolean(row.enabled),
        priority: Number(row.priority || 1),
        lastSyncAt: row.last_sync_at,
        serviceCount: Number(row.service_count || 0),
      })),
      stats: {
        totalRouted: Number(statsRes.rows[0]?.total_routed || 0),
        autoRoutedCount: Number(statsRes.rows[0]?.auto_routed_count || 0),
        enabledCount: Number(statsRes.rows[0]?.enabled_count || 0),
      },
    });
  } catch (err) {
    console.error("ADMIN PROVIDERS GET ERROR:", err);
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : "Failed to load providers" },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    const g = await guard();
    if (g.error) return g.error;
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || "sync").toLowerCase();
    if (action === "sync") {
      const stats = await syncAllProvidersAndRoute();
      await logAdminActivity(Number(g.user!.id), "providers_sync", "providers", "all", stats);
      return NextResponse.json({
        success: true,
        message: "Successfully synchronized all upstream providers and recalculated least-cost routes.",
        stats,
      });
    }
    if (action === "refresh_balances") {
      const providers = await getRegisteredProviders();
      const balances: Record<string, number> = {};
      for (const p of providers) {
        if (!p.enabled) continue;
        try {
          const bal = await fetchProviderBalance(p);
          balances[p.name] = bal.balance;
        } catch (balErr) {
          console.warn(`Balance refresh failed for ${p.name}:`, balErr);
        }
      }
      return NextResponse.json({
        success: true,
        message: "Refreshed live balances.",
        balances,
      });
    }
    if (action === "create") {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const apiUrl = typeof body.apiUrl === "string" ? body.apiUrl.trim() : "";
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      if (!name) {
        return NextResponse.json({ success: false, error: "Provider name is required." }, { status: 400 });
      }
      if (!isValidApiUrl(apiUrl)) {
        return NextResponse.json({ success: false, error: "API URL must start with https://." }, { status: 400 });
      }
      if (!apiKey) {
        return NextResponse.json({ success: false, error: "API key is required." }, { status: 400 });
      }
      const id = slugifyId(name);
      if (!id) {
        return NextResponse.json(
          { success: false, error: "Could not derive a provider id from the name." },
          { status: 400 }
        );
      }
      const existing = await db.query("SELECT id FROM vexo_providers WHERE id = $1", [id]);
      if (existing.rows.length > 0) {
        return NextResponse.json(
          { success: false, error: `A provider with id "${id}" already exists.` },
          { status: 400 }
        );
      }
      const currency =
        typeof body.currency === "string" && body.currency.trim()
          ? body.currency.trim().toUpperCase()
          : "USD";
      const priority = Number.isFinite(Number(body.priority)) ? Number(body.priority) : 1;
      await db.query(
        `INSERT INTO vexo_providers (id, name, api_url, api_key, currency, enabled, priority)
         VALUES ($1, $2, $3, $4, $5, true, $6)`,
        [id, name, apiUrl, apiKey, currency, priority]
      );
      await logAdminActivity(Number(g.user!.id), "provider_create", "providers", id, {
        name,
        apiUrl,
        currency,
        priority,
      });
      return NextResponse.json({
        success: true,
        provider: { id, name, apiUrl, currency, enabled: true, priority },
      });
    }
    if (action === "update") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        return NextResponse.json({ success: false, error: "Provider id is required." }, { status: 400 });
      }
      const existing = await db.query("SELECT * FROM vexo_providers WHERE id = $1", [id]);
      if (existing.rows.length === 0) {
        return NextResponse.json({ success: false, error: "Provider not found." }, { status: 404 });
      }
      const row = existing.rows[0];
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : row.name;
      const apiUrl =
        typeof body.apiUrl === "string" && body.apiUrl.trim() ? body.apiUrl.trim() : row.api_url;
      if (!isValidApiUrl(apiUrl)) {
        return NextResponse.json({ success: false, error: "API URL must start with https://." }, { status: 400 });
      }
      // An empty/missing apiKey keeps the stored key.
      const apiKey =
        typeof body.apiKey === "string" && body.apiKey.trim() ? body.apiKey.trim() : row.api_key;
      const currency =
        typeof body.currency === "string" && body.currency.trim()
          ? body.currency.trim().toUpperCase()
          : row.currency;
      const priority =
        body.priority !== undefined && Number.isFinite(Number(body.priority))
          ? Number(body.priority)
          : row.priority;
      const enabled = typeof body.enabled === "boolean" ? body.enabled : row.enabled;
      await db.query(
        `UPDATE vexo_providers
         SET name = $1, api_url = $2, api_key = $3, currency = $4, priority = $5, enabled = $6
         WHERE id = $7`,
        [name, apiUrl, apiKey, currency, priority, enabled, id]
      );
      await logAdminActivity(Number(g.user!.id), "provider_update", "providers", id, {
        name,
        apiUrl,
        currency,
        priority,
        enabled,
      });
      return NextResponse.json({
        success: true,
        provider: { id, name, apiUrl, currency, enabled: Boolean(enabled), priority: Number(priority) },
      });
    }
    if (action === "delete") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        return NextResponse.json({ success: false, error: "Provider id is required." }, { status: 400 });
      }
      const existing = await db.query("SELECT id FROM vexo_providers WHERE id = $1", [id]);
      if (existing.rows.length === 0) {
        return NextResponse.json({ success: false, error: "Provider not found." }, { status: 404 });
      }
      // Block deletion while any routed service uses this provider, either
      // as its active provider or anywhere in its fallback queue.
      const inUse = await db.query(
        `SELECT id FROM vexo_routed_services
         WHERE active_provider_id = $1 OR fallback_queue @> to_jsonb($1::text)
         LIMIT 1`,
        [id]
      );
      if (inUse.rows.length > 0) {
        return NextResponse.json(
          {
            success: false,
            error: "This provider is in use by routed services and cannot be deleted.",
          },
          { status: 400 }
        );
      }
      await db.query("DELETE FROM vexo_providers WHERE id = $1", [id]);
      await logAdminActivity(Number(g.user!.id), "provider_delete", "providers", id, {});
      return NextResponse.json({ success: true });
    }
    if (action === "toggle") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id) {
        return NextResponse.json({ success: false, error: "Provider id is required." }, { status: 400 });
      }
      if (typeof body.enabled !== "boolean") {
        return NextResponse.json({ success: false, error: "enabled must be true or false." }, { status: 400 });
      }
      const updated = await db.query(
        "UPDATE vexo_providers SET enabled = $1 WHERE id = $2 RETURNING id",
        [body.enabled, id]
      );
      if (updated.rows.length === 0) {
        return NextResponse.json({ success: false, error: "Provider not found." }, { status: 404 });
      }
      await logAdminActivity(Number(g.user!.id), "provider_toggle", "providers", id, {
        enabled: body.enabled,
      });
      return NextResponse.json({ success: true, provider: { id, enabled: body.enabled } });
    }
    if (action === "test") {
      let apiUrl = typeof body.apiUrl === "string" ? body.apiUrl.trim() : "";
      let apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      // When testing a stored provider, its saved URL/key are used unless
      // the caller supplied replacements.
      if ((!apiUrl || !apiKey) && typeof body.id === "string" && body.id.trim()) {
        const existing = await db.query("SELECT api_url, api_key FROM vexo_providers WHERE id = $1", [
          body.id.trim(),
        ]);
        if (existing.rows.length === 0) {
          return NextResponse.json({ success: false, error: "Provider not found." }, { status: 404 });
        }
        if (!apiUrl) apiUrl = existing.rows[0].api_url;
        if (!apiKey) apiKey = existing.rows[0].api_key;
      }
      if (!apiUrl || !apiKey) {
        return NextResponse.json(
          { success: false, error: "API URL and API key are required to test the connection." },
          { status: 400 }
        );
      }
      try {
        const result = await testProviderConnection(apiUrl, apiKey);
        return NextResponse.json({ success: true, balance: result.balance, currency: result.currency });
      } catch (testErr) {
        return NextResponse.json({
          success: false,
          error: testErr instanceof Error ? testErr.message : "Connection test failed.",
        });
      }
    }
    return NextResponse.json({ success: false, error: "Invalid action." }, { status: 400 });
  } catch (err) {
    console.error("ADMIN PROVIDERS POST ERROR:", err);
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : "Provider operation failed" },
      { status: 500 }
    );
  }
}
