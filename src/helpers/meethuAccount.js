// Company sign-in. Google says who the person is; the key server (server/) answers a @pgagi.in account's
// model calls with the company key and gives short-lived Soniox keys. No company key reaches this app.
const fs = require("fs");
const path = require("path");
const { app, net, safeStorage } = require("electron");
const { runOAuthLoopbackFlow, OAuthFlowError } = require("./oauthLoopbackFlow");
const { renderOAuthResultPage } = require("./oauthResultPage");
const { i18nMain } = require("./i18nMain");
const { CALENDAR_SCOPE } = require("./googleCalendarOAuth");
const { setCompanyAccess, COMPANY_KEY } = require("../copilot/core/callModel");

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

// The sign-in token the server accepts, renewed a few minutes before its hour is up.
let cached = { token: "", until: 0 };

async function idToken() {
  if (cached.token && cached.until > Date.now()) return cached.token;
  const account = read();
  if (!account) throw new Error("Sign in again.");
  const got = await tokens({ grant_type: "refresh_token", refresh_token: account.refreshToken });
  cached = { token: got.id_token, until: Date.now() + 50 * 60 * 1000 };
  return cached.token;
}

setCompanyAccess(async () => ({ url: `${config().server}/or`, token: await idToken() }));

async function askServer(endpoint, token) {
  const res = await net.fetch(`${config().server}/api/${endpoint}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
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

// One consent covers both: the calendar tokens go to onCalendarGrant.
function signIn(onCalendarGrant) {
  return runOAuthLoopbackFlow({
    errorParam: "meethu_error",
    renderResultPage: ({ ok }) =>
      renderOAuthResultPage({
        ok,
        title: "Meethu",
        body: i18nMain.t(ok ? "oauthResult.signedIn" : "oauthResult.signInFailed"),
      }),
    buildAuthUrl: (redirectUri, state, codeChallenge) =>
      `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: config().clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: CALENDAR_SCOPE,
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
        const { email } = await askServer("session", got.id_token);
        write({ email, refreshToken: got.refresh_token });
        cached = { token: "", until: 0 };
        const calendar =
          !!got.scope?.includes("calendar.events") && !!(await onCalendarGrant?.(email, got));
        return { email, openrouterKey: COMPANY_KEY, calendar };
      } catch (error) {
        throw new OAuthFlowError(error.code || "server_error", error.message);
      }
    },
  });
}

// A Soniox key for one meeting, or "" when nobody is signed in.
async function sonioxKey() {
  if (!read() || !status().available) return "";
  const token = await idToken();
  try {
    return (await askServer("soniox-key", token)).apiKey;
  } catch (error) {
    if (error.code !== "weekly_limit") throw error;
    throw new Error("Your weekly meeting limit is used up. It resets on Monday.");
  }
}

function signOut() {
  cached = { token: "", until: 0 };
  fs.rmSync(file(), { force: true });
}

module.exports = { status, signIn, signOut, sonioxKey };
