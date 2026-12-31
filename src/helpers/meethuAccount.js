// Company sign-in. Google says who the person is; the key server (server/) gives a @pgagi.in account
// a capped OpenRouter key and short-lived Soniox keys. Company keys never reach this app.
const fs = require("fs");
const path = require("path");
const { app, net, safeStorage } = require("electron");
const { runOAuthLoopbackFlow, OAuthFlowError } = require("./oauthLoopbackFlow");
const { renderOAuthResultPage } = require("./oauthResultPage");
const { i18nMain } = require("./i18nMain");

const config = () => ({
  server: (process.env.MEETHU_SERVER_URL || "").replace(/\/+$/, ""),
  clientId: process.env.MEETHU_GOOGLE_CLIENT_ID || "",
  // A desktop client's secret is not confidential (RFC 8252); PKCE is what protects the sign-in.
  clientSecret: process.env.MEETHU_GOOGLE_CLIENT_SECRET || "",
});

const file = () => path.join(app.getPath("userData"), "meethu-account");

function read() {
  try {
    const raw = fs.readFileSync(file());
    const text = safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(raw)
      : raw.toString("utf8");
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function write(account) {
  const text = JSON.stringify(account);
  const data = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : text;
  fs.writeFileSync(file(), data, { mode: 0o600 });
}

async function tokens(params) {
  const { clientId, clientSecret } = config();
  const res = await net.fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      ...params,
    }).toString(),
    signal: AbortSignal.timeout(10000),
    useSessionCookies: false,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id_token) throw new Error("google_sign_in_failed");
  return body;
}

async function askServer(endpoint, idToken) {
  const res = await net.fetch(`${config().server}/api/${endpoint}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${idToken}` },
    signal: AbortSignal.timeout(20000),
    useSessionCookies: false,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || "server_error"), { code: body.error });
  return body;
}

function status() {
  const { server, clientId } = config();
  return { available: !!(server && clientId), email: read()?.email || "" };
}

function signIn() {
  return runOAuthLoopbackFlow({
    errorParam: "meethu_error",
    renderResultPage: ({ ok }) =>
      renderOAuthResultPage({
        ok,
        title: "Meethu",
        body: i18nMain.t(ok ? "oauthResult.connected" : "oauthResult.failed"),
      }),
    buildAuthUrl: (redirectUri, state, codeChallenge) =>
      `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: config().clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid email",
        access_type: "offline",
        prompt: "consent select_account",
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      })}`,
    handleCallback: async (code, redirectUri, codeVerifier) => {
      try {
        const got = await tokens({
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
          grant_type: "authorization_code",
        });
        const { email, openrouterKey } = await askServer("session", got.id_token);
        write({ email, refreshToken: got.refresh_token });
        return { email, openrouterKey };
      } catch (error) {
        throw new OAuthFlowError(error.code || "server_error", error.message);
      }
    },
  });
}

// A Soniox key for one meeting, or "" when nobody is signed in.
async function sonioxKey() {
  const account = read();
  if (!account || !status().available) return "";
  const got = await tokens({ grant_type: "refresh_token", refresh_token: account.refreshToken });
  try {
    return (await askServer("soniox-key", got.id_token)).apiKey;
  } catch (error) {
    if (error.code !== "weekly_limit") throw error;
    throw new Error("Your weekly meeting limit is used up. It resets on Monday.");
  }
}

const signOut = () => fs.rmSync(file(), { force: true });

module.exports = { status, signIn, signOut, sonioxKey };
