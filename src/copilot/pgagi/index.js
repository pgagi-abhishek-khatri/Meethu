// PGAGI Workspace for the copilot: sign-in state, the read-only lookups, and the IPC the Connector page
// and the engine use. Independent of the old connector framework (no Meethu account, no org policy).
const { createMcpClient } = require("./mcpClient");
const { createPgagiAuth } = require("./auth");
const { createLookup, wantsWorkspace } = require("./lookup");
const { renderOAuthResultPage } = require("../../helpers/oauthResultPage");

const page = ({ ok }) =>
  renderOAuthResultPage({
    ok,
    title: ok ? "PGAGI Workspace is connected" : "PGAGI Workspace wasn't connected",
    body: ok ? "You can close this tab and return to Meethu." : "Return to Meethu to try again.",
  });

function createPgagi({
  dir,
  safeStorage = null,
  fetchImpl,
  runOAuthLoopbackFlow,
  OAuthFlowError,
  logger = null,
  onStatusChanged = () => {},
  now = Date.now,
}) {
  const auth = createPgagiAuth({
    dir,
    safeStorage,
    fetchImpl,
    runOAuthLoopbackFlow,
    OAuthFlowError,
    renderResultPage: page,
    logger,
    now,
  });
  const client = createMcpClient({ fetchImpl, getToken: auth.getToken });
  const { lookup } = createLookup({ call: client.call, now });

  let connecting = null; // { controller, promise }

  function status() {
    const credential = auth.credential();
    return {
      connected: Boolean(credential),
      needsReconnect: Boolean(credential?.needsReconnect),
      connecting: Boolean(connecting),
      name: credential?.name ?? null,
      email: credential?.email ?? null,
      role: credential?.role ?? null,
    };
  }
  const changed = () => {
    try {
      onStatusChanged(status());
    } catch (error) {
      // a listener must never break a connect
      logger?.warn?.("pgagi status listener failed", { message: String(error?.message ?? error) });
    }
  };

  // The identity the token belongs to; null when whoami fails.
  async function whoamiWith(token) {
    const r = await createMcpClient({
      fetchImpl,
      getToken: async () => ({ ok: true, token }),
    }).call("whoami", {});
    const d = r.ok ? r.data : null;
    if (!d || typeof d.email !== "string") return null;
    return {
      userId: typeof d.id === "string" ? d.id : null,
      name: typeof d.name === "string" ? d.name : null,
      email: d.email,
      role: typeof d.workspaceRole === "string" ? d.workspaceRole : null,
    };
  }

  async function connect() {
    if (connecting) connecting.controller.abort(); // a newer Connect replaces the older one
    const controller = new AbortController();
    const promise = auth
      .authorize({ signal: controller.signal, whoamiWith })
      .then(() => ({ status: "connected", ...status() }))
      .catch((error) => ({
        status: "failed",
        errorCode: error?.redirectCode ?? error?.code ?? "connect_failed",
      }))
      .finally(() => {
        if (connecting?.controller === controller) connecting = null;
        changed();
      });
    connecting = { controller, promise };
    changed();
    return promise;
  }

  function cancelConnect() {
    if (!connecting) return { status: "idle" };
    connecting.controller.abort();
    return { status: "cancelled" };
  }

  async function disconnect() {
    cancelConnect();
    await auth.disconnect();
    changed();
    return { status: "disconnected" };
  }

  const ready = () => {
    const credential = auth.credential();
    return Boolean(credential && !credential.needsReconnect);
  };

  // Compact views for the Connector page.
  async function myWork() {
    const r = await client.call("get_my_work", {});
    return r.ok ? { ok: true, data: r.data } : { ok: false, errorCode: r.errorCode };
  }
  async function projects() {
    const r = await client.call("list_projects", {});
    return r.ok && Array.isArray(r.data)
      ? { ok: true, data: r.data }
      : { ok: false, errorCode: r.errorCode };
  }

  return {
    status,
    connect,
    cancelConnect,
    disconnect,
    ready,
    myWork,
    projects,
    wants: wantsWorkspace,
    lookup: async (o) => (ready() ? lookup(o) : { text: "", used: false }),
    // After a failed read says the login is gone, the page shows Reconnect.
    notify: changed,
  };
}

module.exports = { createPgagi };
