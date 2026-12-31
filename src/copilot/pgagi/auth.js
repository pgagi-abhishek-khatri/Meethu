// PGAGI Workspace sign-in: OAuth 2.1 (PKCE S256, public client, dynamic registration) over a loopback
// listener. The redirect URI is matched exactly, so the client is registered per sign-in with three
// fixed ports, and the flow tries them in order. Refresh tokens rotate on every use: the new one is
// saved before the new access token is used, one refresh at a time.
const fs = require("fs");
const path = require("path");
const { MCP_URL } = require("./mcpClient");

const ORIGIN = "https://workspace.pgagi.in";
const REGISTER_URL = `${ORIGIN}/api/oauth/register`;
const AUTHORIZE_URL = `${ORIGIN}/api/oauth/authorize`;
const TOKEN_URL = `${ORIGIN}/api/oauth/token`;
const REVOKE_URL = `${ORIGIN}/api/oauth/revoke`;
const PORTS = [8976, 8977, 8978];
const CALLBACK_PATH = "/pgagi/callback";
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const EXPIRY_SKEW_MS = 60 * 1000;
const REQUEST_TIMEOUT_MS = 15000;

const redirectUris = () => PORTS.map((port) => `http://127.0.0.1:${port}${CALLBACK_PATH}`);
const nonEmpty = (v) => typeof v === "string" && v.length > 0;
const coded = (code) => Object.assign(new Error(code), { code });

function createLoginStore({ dir, safeStorage }) {
  const file = path.join(dir, "pgagi-login.bin");
  const encrypted = () => Boolean(safeStorage?.isEncryptionAvailable?.());
  return {
    read() {
      try {
        const raw = fs.readFileSync(file);
        const text = encrypted() ? safeStorage.decryptString(raw) : raw.toString("utf8");
        const value = JSON.parse(text);
        return nonEmpty(value?.accessToken) && nonEmpty(value?.clientId) ? value : null;
      } catch {
        return null;
      }
    },
    write(credential) {
      fs.mkdirSync(dir, { recursive: true });
      const text = JSON.stringify(credential);
      const data = encrypted() ? safeStorage.encryptString(text) : Buffer.from(text, "utf8");
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, data, { mode: 0o600 });
      fs.renameSync(tmp, file); // atomic: a crash never leaves half a login
    },
    clear() {
      fs.rmSync(file, { force: true });
    },
  };
}

function createPgagiAuth({
  dir,
  safeStorage = null,
  fetchImpl,
  runOAuthLoopbackFlow,
  OAuthFlowError,
  renderResultPage = null,
  logger = null,
  now = Date.now,
}) {
  const store = createLoginStore({ dir, safeStorage });

  async function post(url, { json, form }) {
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": json ? "application/json" : "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: json ? JSON.stringify(json) : new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null; // an error status can carry no body
      }
      return { status: response.status, body };
    } catch {
      return { status: 0, body: null };
    }
  }

  function parseTokens(body) {
    if (!nonEmpty(body?.access_token) || !nonEmpty(body?.refresh_token)) return null;
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresAt: Number.isFinite(body.expires_in) ? now() + body.expires_in * 1000 : now() + 3600e3,
    };
  }

  async function register() {
    const { status, body } = await post(REGISTER_URL, {
      json: {
        client_name: "Meethu",
        redirect_uris: redirectUris(),
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "workspace",
      },
    });
    if (status !== 201 || !nonEmpty(body?.client_id)) {
      throw new OAuthFlowError("token_exchange_failed", "pgagi_register_failed");
    }
    return body.client_id;
  }

  // `whoamiWith(token)` reads who signed in; passed in so auth never imports the client (it needs auth).
  async function authorize({ signal, whoamiWith }) {
    const clientId = await register();
    return runOAuthLoopbackFlow({
      errorParam: "pgagi_error",
      ports: PORTS,
      callbackPath: CALLBACK_PATH,
      timeoutMs: SIGN_IN_TIMEOUT_MS,
      renderResultPage,
      signal,
      buildAuthUrl: (callbackUri, state, codeChallenge) =>
        `${AUTHORIZE_URL}?${new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: callbackUri,
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          state,
          scope: "workspace",
          resource: MCP_URL,
        })}`,
      handleCallback: async (code, callbackUri, codeVerifier) => {
        const exchanged = await post(TOKEN_URL, {
          form: {
            grant_type: "authorization_code",
            code,
            redirect_uri: callbackUri,
            client_id: clientId,
            code_verifier: codeVerifier,
            resource: MCP_URL,
          },
        });
        const tokens = exchanged.status === 200 ? parseTokens(exchanged.body) : null;
        if (!tokens)
          throw new OAuthFlowError("token_exchange_failed", "pgagi_token_exchange_failed");
        const who = await whoamiWith(tokens.accessToken);
        if (!who) {
          await revoke({ refreshToken: tokens.refreshToken });
          throw new OAuthFlowError("token_exchange_failed", "pgagi_identity_failed");
        }
        const credential = { clientId, ...tokens, ...who, needsReconnect: false };
        store.write(credential);
        return credential;
      },
    });
  }

  let pendingRefresh = null;

  async function refresh(credential) {
    const { status, body } = await post(TOKEN_URL, {
      form: {
        grant_type: "refresh_token",
        refresh_token: credential.refreshToken,
        client_id: credential.clientId,
        resource: MCP_URL,
      },
    });
    const tokens = status === 200 ? parseTokens(body) : null;
    if (tokens) {
      const next = { ...credential, ...tokens, needsReconnect: false };
      // Saved before use, and only while the login this refresh began with is still the stored one.
      const current = store.read();
      if (!current || current.refreshToken !== credential.refreshToken) {
        return { ok: false, errorCode: "connection_changed" };
      }
      store.write(next);
      return { ok: true, token: next.accessToken };
    }
    // A verdict on the login (revoked, rotated away, client gone) vs a passing failure.
    const verdict = body?.error;
    if (verdict === "invalid_grant" || verdict === "invalid_client") {
      const current = store.read();
      if (current?.refreshToken === credential.refreshToken) {
        store.write({ ...current, needsReconnect: true });
      }
      return { ok: false, errorCode: "reconnect_needed" };
    }
    logger?.warn?.("pgagi token refresh failed", { status }, "copilot");
    return { ok: false, errorCode: "network" };
  }

  async function getToken({ forceRefresh = false } = {}) {
    const credential = store.read();
    if (!credential) return { ok: false, errorCode: "not_connected" };
    if (credential.needsReconnect) return { ok: false, errorCode: "reconnect_needed" };
    if (!forceRefresh && credential.expiresAt - EXPIRY_SKEW_MS > now()) {
      return { ok: true, token: credential.accessToken };
    }
    // One refresh at a time: the refresh token is single-use.
    pendingRefresh ??= refresh(credential).finally(() => {
      pendingRefresh = null;
    });
    return pendingRefresh;
  }

  // Best effort: the local login goes whatever the server answers.
  async function revoke(credential) {
    if (!nonEmpty(credential?.refreshToken)) return;
    await post(REVOKE_URL, { form: { token: credential.refreshToken } });
  }

  async function disconnect() {
    const credential = store.read();
    store.clear();
    if (credential) await revoke(credential);
  }

  return {
    authorize,
    getToken,
    disconnect,
    credential: () => store.read(),
    coded,
  };
}

module.exports = { createPgagiAuth, PORTS, CALLBACK_PATH, redirectUris, TOKEN_URL };
