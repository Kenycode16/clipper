export const DEFAULT_VOD_API = "https://clipper-vod-kenycode16.fly.dev";

export function parseAuthFragment(hash) {
  if (typeof hash !== "string" || !hash.startsWith("#")) return null;
  const params = new URLSearchParams(hash.slice(1));
  const code = params.get("auth");
  if (code) return { code };
  const error = params.get("auth_error");
  if (error) return { error };
  return null;
}

export function authErrorMessage(error) {
  if (error === "canceled") return "Google sign-in was canceled.";
  if (error === "not_configured") return "Google sign-in is not configured on this server yet.";
  return "Couldn’t finish Google sign-in. Try again.";
}

export function createOAuthNonce() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export function buildGoogleStartUrl(api, returnTo, nonce) {
  const params = new URLSearchParams({ return_to: returnTo, nonce });
  return `${api}/v1/auth/google/start?${params.toString()}`;
}

async function authRequest(url, init, fetcher) {
  let response;
  try {
    response = await fetcher(url, { credentials: "omit", redirect: "error", ...init });
  } catch {
    throw new Error("Couldn’t reach the Clipper account server. Check your connection or custom server URL.");
  }
  if (response.status === 204) return null;
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const err = new Error(body?.error || `The account server returned an error (${response.status}).`);
    err.status = response.status;
    if (body?.usage) err.usage = body.usage;
    throw err;
  }
  return body;
}

export function exchangeAuthCode(api, code, nonce, { fetcher = fetch } = {}) {
  return authRequest(
    `${api}/v1/auth/exchange`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, nonce }),
    },
    fetcher,
  );
}

export function fetchAccount(api, token, { fetcher = fetch } = {}) {
  return authRequest(
    `${api}/v1/auth/me`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    },
    fetcher,
  );
}

export function vodAccountRequest(api, token, path, { method = "GET", body, fetcher = fetch } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body) headers["Content-Type"] = "application/json";
  return authRequest(`${api}/v1/${path}`, { method, headers, body: JSON.stringify(body) }, fetcher);
}

export function signOutAccount(api, token, { fetcher = fetch } = {}) {
  return authRequest(
    `${api}/v1/auth/logout`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    },
    fetcher,
  );
}

export function formatByteSize(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  if (value >= gib) return `${(value / gib).toFixed(1)} GiB`;
  if (value >= mib) return `${Math.round(value / mib)} MiB`;
  if (value === 0) return "0 MiB";
  return `${Math.max(1, Math.round(value / 1024))} KiB`;
}

export function formatUsageSummary(usage) {
  if (!usage) return "";
  const used = Number(usage.daily_imports_used) || 0;
  const limit = Number(usage.daily_imports_limit) || 0;
  const bytesUsed = formatByteSize(usage.daily_bytes_used);
  const bytesLimit = formatByteSize(usage.daily_bytes_limit);
  return `${used} / ${limit} imports today · ${bytesUsed} / ${bytesLimit}`;
}

export function userInitials(user) {
  const source = (user?.display_name || user?.email || "C").trim();
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
}
