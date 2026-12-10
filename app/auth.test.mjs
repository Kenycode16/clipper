import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_VOD_API,
  authErrorMessage,
  buildGoogleStartUrl,
  createOAuthNonce,
  exchangeAuthCode,
  fetchAccount,
  formatByteSize,
  formatUsageSummary,
  parseAuthFragment,
  signOutAccount,
  userInitials,
} from "./auth.mjs";

test("parses OAuth handoff codes and errors from the URL hash", () => {
  assert.deepEqual(parseAuthFragment("#auth=abc123"), { code: "abc123" });
  assert.deepEqual(parseAuthFragment("#auth_error=canceled"), { error: "canceled" });
  assert.equal(parseAuthFragment("#other=1"), null);
  assert.equal(parseAuthFragment(""), null);
});

test("maps auth errors and builds Google start URLs with a client nonce", () => {
  assert.match(authErrorMessage("canceled"), /canceled/i);
  assert.match(authErrorMessage("not_configured"), /not configured/i);
  assert.match(authErrorMessage("unknown"), /Try again/i);
  const nonce = createOAuthNonce();
  assert.match(nonce, /^[0-9a-f]{48}$/);
  assert.equal(
    buildGoogleStartUrl(DEFAULT_VOD_API, "https://kenycode16.github.io/clipper/app/", "nonce-1234567890abcdef"),
    "https://clipper-vod-kenycode16.fly.dev/v1/auth/google/start?return_to=https%3A%2F%2Fkenycode16.github.io%2Fclipper%2Fapp%2F&nonce=nonce-1234567890abcdef",
  );
});

test("exchanges handoff code, fetches account, and signs out with strict fetch options", async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push([url, init.method, init.credentials, init.redirect, init.headers]);
    if (url.endsWith("/v1/auth/exchange")) {
      return Response.json({
        token: "tok-1",
        user: { id: "usr_1", display_name: "Alice" },
        usage: { daily_imports_used: 0, daily_imports_limit: 5, daily_bytes_used: 0, daily_bytes_limit: 2 * 1024 ** 3 },
      });
    }
    if (url.endsWith("/v1/auth/me")) {
      return Response.json({ user: { id: "usr_1", display_name: "Alice" }, usage: { daily_imports_used: 1, daily_imports_limit: 5 } });
    }
    if (url.endsWith("/v1/auth/logout")) {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  const exchanged = await exchangeAuthCode("https://vod.example", "code-1", "nonce-1234567890abcdef", { fetcher });
  assert.equal(exchanged.token, "tok-1");

  const account = await fetchAccount("https://vod.example", "tok-1", { fetcher });
  assert.equal(account.usage.daily_imports_used, 1);

  assert.equal(await signOutAccount("https://vod.example", "tok-1", { fetcher }), null);

  assert.equal(calls[0][1], "POST");
  assert.equal(calls[0][2], "omit");
  assert.equal(calls[0][3], "error");
  assert.equal(calls[1][4].Authorization, "Bearer tok-1");
  assert.equal(calls[2][4].Authorization, "Bearer tok-1");
});

test("surfaces HTTP status on failed auth requests", async () => {
  await assert.rejects(
    fetchAccount("https://vod.example", "expired", {
      fetcher: async () => Response.json({ error: "Sign in with Google." }, { status: 401 }),
    }),
    err => err.status === 401 && /Sign in with Google/.test(err.message),
  );
});

test("formats usage quota summaries and user initials", () => {
  assert.equal(formatByteSize(0), "0 MiB");
  assert.equal(formatByteSize(512), "1 KiB");
  assert.equal(formatByteSize(150 * 1024 ** 2), "150 MiB");
  assert.equal(formatByteSize(2 * 1024 ** 3), "2.0 GiB");
  assert.equal(
    formatUsageSummary({
      daily_imports_used: 2,
      daily_imports_limit: 5,
      daily_bytes_used: 256 * 1024 ** 2,
      daily_bytes_limit: 2 * 1024 ** 3,
    }),
    "2 / 5 imports today · 256 MiB / 2.0 GiB",
  );
  assert.equal(userInitials({ display_name: "Med Clipper" }), "MC");
  assert.equal(userInitials({ email: "alice@example.com" }), "AE");
});
