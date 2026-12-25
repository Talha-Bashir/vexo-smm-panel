import dns from "node:dns";
try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}
import { getElevateXBalance } from "@/lib/elevatex-api"; import { getRegisteredProviders } from "@/lib/providers";

export interface ProviderBalanceCheckResult {
  id: string;
  name: string;
  success: boolean;
  balance?: number;
  currency?: string;
  error?: string;
}

interface SmmV2ProviderDefinition {
  id: string;
  name: string;
  apiUrl: string;
  apiKey: string;
}



async function fetchSmmV2Balance(provider: SmmV2ProviderDefinition, timeoutMs = 12000): Promise<{ balance: number; currency: string }> {
  if (!provider.apiKey) {
    throw new Error(`API key for ${provider.name} (${provider.id}) is not configured`);
  }

  const body = new URLSearchParams({
    key: provider.apiKey,
    action: "balance",
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(provider.apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9",
      },
      body: body.toString(),
      cache: "no-store",
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      if (res.status === 403) {
        throw new Error(`HTTP 403 Forbidden: ${provider.name} Cloudflare/firewall blocked request. Check API key or whitelist IP.`);
      }
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 100)}`);
    }

    let data: Record<string, unknown>;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON response: ${text.slice(0, 100)}`);
    }

    if (data.error) {
      throw new Error(String(data.error));
    }

    const rawBalance = Number(data.balance ?? 0);
    if (!Number.isFinite(rawBalance)) {
      throw new Error(`Unexpected balance format: ${JSON.stringify(data.balance)}`);
    }

    const currency = String(data.currency || "USD").toUpperCase();
    return { balance: rawBalance, currency };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`Request timed out after ${timeoutMs / 1000}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchElevateXProviderBalance(): Promise<{ balance: number; currency: string }> {
  const result = await getElevateXBalance();
  if (!result.ok || result.balance_usdt === undefined) {
    throw new Error(result.error || "Failed to retrieve balance from ElevateX Gateway");
  }

  const parsed = Number(result.balance_usdt);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid balance format returned by ElevateX: ${result.balance_usdt}`);
  }

  return {
    balance: parsed,
    currency: "USD",
  };
}

/**
 * Checks every enabled provider registered in the database concurrently and safely.
 * If any individual provider fails or times out, the others complete without issue.
 */
export async function checkAllProviderBalances(): Promise<ProviderBalanceCheckResult[]> {
  const registeredProviders = await getRegisteredProviders(); const enabledProviders = registeredProviders.filter((provider) => provider.enabled);

  // 1. Prepare checks for every enabled provider registered in the database
  const smmPromises = enabledProviders.map(async (p): Promise<ProviderBalanceCheckResult> => {
    try {
      const res = await fetchSmmV2Balance(p);
      return {
        id: p.id,
        name: p.name,
        success: true,
        balance: res.balance,
        currency: res.currency,
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      return {
        id: p.id,
        name: p.name,
        success: false,
        error: errorMsg,
      };
    }
  });

  // 2. Prepare check for the ElevateX Partner Gateway
  const elevatexPromise = (async (): Promise<ProviderBalanceCheckResult> => {
    const id = "elevatex_bot";
    const name = "ElevateX Partner Gateway";
    try {
      const res = await fetchElevateXProviderBalance();
      return {
        id,
        name,
        success: true,
        balance: res.balance,
        currency: res.currency,
      };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      return {
        id,
        name,
        success: false,
        error: errorMsg,
      };
    }
  })();

  // 3. Execute all checks concurrently with Promise.all
  const results = await Promise.all([...smmPromises, elevatexPromise]);
  return results;
}
