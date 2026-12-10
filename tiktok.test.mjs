import test from "node:test";
import assert from "node:assert/strict";
import { callbackTarget } from "./tiktok.mjs";

test("TikTok success forwards only the documented code, state and scopes", () => {
  const target = new URL(callbackTarget("?code=A%2BB%26C&state=s%2B%3D&scopes=user.info.basic%2Cvideo.upload&tracking=1"));
  assert.equal(target.origin, "http://localhost:8765");
  assert.equal(target.pathname, "/oauth/tiktok");
  assert.deepEqual([...target.searchParams], [
    ["state", "s+="], ["code", "A+B&C"], ["scopes", "user.info.basic,video.upload"],
  ]);
  assert.equal(target.hash, "");
});

test("TikTok denial preserves its state and error description", () => {
  const target = new URL(callbackTarget("?error=access_denied&state=session&error_description=User+denied&scopes=ignored"));
  assert.deepEqual([...target.searchParams], [
    ["state", "session"], ["error", "access_denied"], ["error_description", "User denied"],
  ]);
});

test("TikTok relay rejects missing, blank, duplicate and conflicting response fields", () => {
  for (const query of [
    "", "?tracking=1", "?state=s", "?code=a", "?error=denied", "?state=%20&code=a",
    "?state=s&code=", "?state=s&error=%20", "?state=s&code=a&error=",
    "?state=s&code=a&error=denied", "?state=s&state=t&code=a", "?state=s&code=a&%63ode=b",
    "?state=s&error=denied&error=invalid", "?state=s&code=a&scopes=one&scopes=two",
    "?state=s&error=denied&error_description=one&error_description=two",
  ]) {
    assert.equal(callbackTarget(query), null, query);
  }
});
