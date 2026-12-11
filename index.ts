// BikeLOG · garmin-sync
// Pulls the owner's cycling activities from the Garmin Personal API.
// Only the user whose id is in BIKELOG_GARMIN_OWNER may call it.
// Secrets (Dashboard → Edge Functions → Secrets):
//   GARMIN_PERSONAL_API_KEY  – key from connect.garmin.com/app/settings/personalApiToken
//   BIKELOG_GARMIN_OWNER     – your user id (Dashboard → Authentication → Users)
// Deploy with JWT verification OFF (the function checks the caller itself).

const BASE = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const SEARCH_PATH = "/activitylist-service/activities/search/activities";
const ORIGINS = ["https://olexandrprylipko.github.io", "http://localhost:8766"];

let cached: { token: string; exp: number } | null = null;

function cors(req: Request): Record<string, string> {
  const o = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
function json(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });
}
function jwtExp(t: string): number {
  try { return JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp * 1000; } catch { return Date.now() + 3600e3; }
}
async function garminToken(): Promise<string> {
  if (cached && cached.exp - Date.now() > 10 * 60e3) return cached.token;
  const key = Deno.env.get("GARMIN_PERSONAL_API_KEY");
  if (!key) throw new Error("no_key");
  const r = await fetch(BASE + TOKEN_PATH, { method: "POST", headers: { Accept: "*/*", Authorization: "ApiKey " + key } });
  if (r.status === 401 || r.status === 403) throw new Error("key_invalid");
  if (!r.ok) throw new Error("garmin_" + r.status);
  const token = (await r.text()).trim();
  cached = { token, exp: jwtExp(token) };
  return token;
}
const iso = (d: Date) => d.toISOString().slice(0, 10);
const CYCLING = /cycl|bik|ride|bmx/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return json(req, { error: "method" }, 405);

  // who is calling?
  const auth = req.headers.get("Authorization") || "";
  const apikey = req.headers.get("apikey") || "";
  const ur = await fetch(Deno.env.get("SUPABASE_URL") + "/auth/v1/user", { headers: { Authorization: auth, apikey } });
  const user = ur.ok ? await ur.json() : null;
  const owner = Deno.env.get("BIKELOG_GARMIN_OWNER");
  if (!user || !owner || user.id !== owner) return json(req, { error: "forbidden" }, 403);

  const body = await req.json().catch(() => ({}));
  if (body.probe) return json(req, { ok: true });

  try {
    const token = await garminToken();
    const today = new Date();
    const from = /^\d{4}-\d{2}-\d{2}$/.test(body.from || "") ? body.from : iso(new Date(today.getTime() - 90 * 864e5));
    const out: unknown[] = [];
    for (let start = 0; start < 1000; start += 100) {
      const q = new URLSearchParams({ start: String(start), limit: "100", startDate: from, endDate: iso(today) });
      const r = await fetch(BASE + SEARCH_PATH + "?" + q, { headers: { Accept: "application/json", Authorization: "Bearer " + token } });
      if (r.status === 401) { cached = null; throw new Error("token_expired"); }
      if (!r.ok) throw new Error("garmin_" + r.status);
      const list = await r.json();
      const arr = Array.isArray(list) ? list : (list.activityList || []);
      for (const a of arr) {
        const type = (a.activityType && a.activityType.typeKey) || "";
        if (!CYCLING.test(type)) continue;
        out.push({
          id: String(a.activityId),
          date: String(a.startTimeLocal || a.startTimeGMT || "").slice(0, 10),
          time: String(a.startTimeLocal || "").slice(11, 16),
          name: a.activityName || "",
          type,
          km: Math.round((Number(a.distance) || 0) / 100) / 10,
          indoor: /indoor|virtual|trainer/i.test(type),
        });
      }
      if (arr.length < 100) break;
    }
    return json(req, { rides: out });
  } catch (e) {
    return json(req, { error: (e as Error).message }, 502);
  }
});
