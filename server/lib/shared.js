// Company keys stay here. The app only ever gets a capped OpenRouter key and a short-lived Soniox key.
const domain = () => process.env.ALLOWED_DOMAIN || "pgagi.in";

async function json(url, options) {
  const res = await fetch(url, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok)
    throw Object.assign(new Error(`${new URL(url).host} ${res.status}`), { status: 502 });
  return body;
}

// The signed-in company email, from a Google ID token. Google checks the signature and expiry.
async function companyEmail(req) {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1];
  if (!token) throw Object.assign(new Error("sign_in_required"), { status: 401 });
  const url = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`;
  const res = await fetch(url);
  const who = res.ok ? await res.json() : null;
  if (!who || who.aud !== process.env.GOOGLE_CLIENT_ID) {
    throw Object.assign(new Error("sign_in_required"), { status: 401 });
  }
  const email = String(who.email || "").toLowerCase();
  if (
    String(who.email_verified) !== "true" ||
    who.hd !== domain() ||
    !email.endsWith(`@${domain()}`)
  ) {
    throw Object.assign(new Error("not_a_company_account"), { status: 403 });
  }
  return email;
}

function handler(run) {
  return async (req, res) => {
    if (req.method !== "POST") return res.status(405).json({ error: "method_not_allowed" });
    try {
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json(await run(await companyEmail(req)));
    } catch (error) {
      if (!error.status) console.error(error.message);
      return res
        .status(error.status || 500)
        .json({ error: error.status ? error.message : "server_error" });
    }
  };
}

module.exports = { handler, json };
