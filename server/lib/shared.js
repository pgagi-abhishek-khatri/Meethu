// Company keys stay here. The app holds only the person's Google sign-in token.
const domain = () => process.env.ALLOWED_DOMAIN || "pgagi.in";
const failure = (status, message) => Object.assign(new Error(message), { status });

async function json(url, options) {
  const res = await fetch(url, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw failure(502, `${new URL(url).host} ${res.status}`);
  return body;
}

// A meeting makes hundreds of calls with one token: ask Google about it once per instance.
const known = new Map();

// The signed-in company email, from a Google ID token. Google checks the signature and expiry.
async function companyEmail(req) {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1];
  if (!token) throw failure(401, "sign_in_required");
  const seen = known.get(token);
  if (seen && seen.until > Date.now()) return seen.email;
  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`
  );
  const who = res.ok ? await res.json() : null;
  if (!who || who.aud !== process.env.GOOGLE_CLIENT_ID) throw failure(401, "sign_in_required");
  const email = String(who.email || "").toLowerCase();
  if (
    String(who.email_verified) !== "true" ||
    who.hd !== domain() ||
    !email.endsWith(`@${domain()}`)
  ) {
    throw failure(403, "not_a_company_account");
  }
  if (known.size > 500) known.clear();
  known.set(token, { email, until: Number(who.exp) * 1000 || 0 });
  return email;
}

function refuse(res, error) {
  if (!error.status) console.error(error.message);
  const message = error.status ? error.message : "server_error";
  return res.status(error.status || 500).json({ error: message });
}

function handler(run) {
  return async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed" });
    try {
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json(await run(await companyEmail(req)));
    } catch (error) {
      return refuse(res, error);
    }
  };
}

// Monday 00:00 UTC, when the weekly limits start again.
function weekStart(now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day;
}

module.exports = { handler, json, companyEmail, refuse, failure, weekStart };
