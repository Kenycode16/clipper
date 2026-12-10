export function callbackTarget(search) {
  const received = new URLSearchParams(search);
  for (const key of ["state", "code", "error", "scopes", "error_description"]) {
    if (received.getAll(key).length > 1) return null;
  }

  const state = received.get("state");
  const code = received.get("code");
  const error = received.get("error");
  if (!state?.trim() || received.has("code") === received.has("error") || !(code ?? error)?.trim()) return null;

  const target = new URL("http://localhost:8765/oauth/tiktok");
  target.searchParams.set("state", state);
  const fields = code === null ? ["error", "error_description"] : ["code", "scopes"];
  for (const field of fields) {
    if (received.has(field)) target.searchParams.set(field, received.get(field));
  }
  return target.href;
}

if (typeof document !== "undefined") {
  const target = callbackTarget(location.search);
  if (location.search || location.hash) history.replaceState(null, "", location.pathname);
  if (target) {
    document.getElementById("status").textContent = "Finishing sign-in…";
    document.getElementById("invalid").hidden = true;
    document.getElementById("handoff").hidden = false;
    document.getElementById("go").addEventListener("click", event => {
      event.preventDefault();
      location.replace(target);
    });
    location.replace(target);
  }
}
