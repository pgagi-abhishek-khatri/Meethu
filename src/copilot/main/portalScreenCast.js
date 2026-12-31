// Wayland screen frames through xdg-desktop-portal's ScreenCast, with a remembered permission.
// First use: the desktop asks once ("share your screen"). We ask it to persist the grant (persist_mode 2) and keep
// the restore_token it returns; every later meeting hands the token back and the stream opens with no dialog and no
// flash. Frames are pulled on demand from the PipeWire node with gst-launch (one buffer -> JPEG). There is no
// fallback: when the grant is refused or a tool is missing, `frameFile()` throws and the copilot just goes without
// screen vision. The dbus module, fs and spawn are injected (and loaded lazily).
const { randomBytes } = require("node:crypto");

const PORTAL = {
  path: "/org/freedesktop/portal/desktop",
  destination: "org.freedesktop.portal.Desktop",
};
const err = (message, code) => Object.assign(new Error(message), { code });
const variantValue = (results, key) => (results ?? []).find(([k]) => k === key)?.[1]?.[1]?.[0];

function createPortalScreenCast({
  loadDbus,
  fs,
  spawn,
  tokenFile,
  tmpDir,
  dialogTimeoutMs = 120000,
  frameTimeoutMs = 6000,
  onError = () => {}, // logging hook for failures nobody awaits
  newToken = () => `cp${randomBytes(6).toString("hex")}`,
}) {
  let bus = null;
  let session = null; // { handle, node } once the stream is open
  let opening = null;
  let refused = false; // asked and the user said no: not asked again until reset()

  const getBus = async () => {
    if (bus) return bus;
    const dbus = loadDbus();
    if (!dbus) throw err("dbus unavailable", "no_dbus");
    const b = dbus.sessionBus();
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(err("dbus connect timeout", "no_dbus")), 3000);
      const check = () => (b.name ? (clearTimeout(t), resolve()) : setTimeout(check, 20));
      check();
    });
    bus = b;
    return b;
  };

  // One portal call: subscribe to its Request path, invoke, resolve with the Response's results.
  const request = async (iface, member, signature, head, options, timeoutMs = 10000) => {
    const b = await getBus();
    const handleToken = newToken();
    const path = `/org/freedesktop/portal/desktop/request/${b.name.slice(1).replace(/\./g, "_")}/${handleToken}`;
    const opts = [["handle_token", ["s", handleToken]], ...options];
    return new Promise((resolve, reject) => {
      let done = false;
      const match = `type='signal',interface='org.freedesktop.portal.Request',path='${path}'`;
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        b.connection.removeListener("message", onMessage);
        b.removeMatch(match, () => {});
        fn(value);
      };
      const onMessage = (m) => {
        if (m.path !== path || m.member !== "Response") return;
        const [code, results] = m.body ?? [];
        if (code === 0) return finish(resolve, results ?? []);
        finish(reject, err(`${member} refused (${code})`, code === 1 ? "denied" : "failed"));
      };
      const timer = setTimeout(
        () => finish(reject, err(`${member} timed out`, "timeout")),
        timeoutMs
      );
      b.connection.on("message", onMessage);
      b.addMatch(match, (e) => {
        if (e) return finish(reject, e);
        b.invoke(
          {
            ...PORTAL,
            interface: `org.freedesktop.portal.${iface}`,
            member,
            signature,
            body: [...head, opts],
          },
          (ie) => ie && finish(reject, ie)
        );
      });
    });
  };

  const readToken = () => {
    try {
      const t = JSON.parse(fs.readFileSync(tokenFile, "utf8"))?.restoreToken;
      return typeof t === "string" && t ? t : null;
    } catch {
      return null;
    }
  };
  const saveToken = (restoreToken) => {
    try {
      fs.writeFileSync(tokenFile, JSON.stringify({ restoreToken }), { mode: 0o600 });
    } catch (e) {
      onError("save token", e); // a lost token only means one more dialog next time
    }
  };

  const closeSession = () => {
    const s = session;
    session = null;
    if (s && bus)
      bus.invoke(
        { ...PORTAL, path: s.handle, interface: "org.freedesktop.portal.Session", member: "Close" },
        () => {}
      );
  };

  const open = async () => {
    const created = await request(
      "ScreenCast",
      "CreateSession",
      "a{sv}",
      [],
      [["session_handle_token", ["s", newToken()]]]
    );
    const handle = variantValue(created, "session_handle");
    if (typeof handle !== "string") throw err("no session handle", "failed");
    try {
      const restore = readToken();
      await request(
        "ScreenCast",
        "SelectSources",
        "oa{sv}",
        [handle],
        [
          ["types", ["u", 1]], // monitor
          ["multiple", ["b", false]],
          ["cursor_mode", ["u", 2]], // cursor drawn into the frames
          ["persist_mode", ["u", 2]], // remember the grant until the user revokes it
          ...(restore ? [["restore_token", ["s", restore]]] : []),
        ]
      );
      const started = await request(
        "ScreenCast",
        "Start",
        "osa{sv}",
        [handle, ""],
        [],
        dialogTimeoutMs
      );
      const node = variantValue(started, "streams")?.[0]?.[0];
      if (!Number.isInteger(node)) throw err("no stream", "failed");
      const next = variantValue(started, "restore_token");
      if (typeof next === "string" && next) saveToken(next); // each start hands back a fresh token
      session = { handle, node };
    } catch (e) {
      session = { handle };
      closeSession();
      throw e;
    }
  };

  // `interactive` = the user pressed Set up: the desktop may show its dialog. A meeting never does (no saved grant
  // means no screen vision), so nothing pops up mid-call.
  const ensure = async (interactive = false) => {
    if (session) return session;
    if (!interactive && !readToken()) throw err("screen share is not set up", "not_setup");
    if (refused && !interactive) throw err("screen share was declined", "denied");
    opening ??= open()
      .catch((e) => {
        if (e.code === "denied") refused = true;
        throw e;
      })
      .finally(() => {
        opening = null;
      });
    await opening;
    return session;
  };

  // Resolves to a JPEG file path (the caller deletes it), or throws.
  const frameFile = async () => {
    const { node } = await ensure();
    const file = `${tmpDir}/copilot-frame-${Date.now()}.jpg`;
    await new Promise((resolve, reject) => {
      const child = spawn(
        "gst-launch-1.0",
        [
          "-q",
          "pipewiresrc",
          `path=${node}`,
          "num-buffers=1",
          "!",
          "videoconvert",
          "!",
          "jpegenc",
          "quality=80",
          "!",
          "filesink",
          `location=${file}`,
        ],
        { stdio: "ignore" }
      );
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(err("frame timed out", "timeout"));
      }, frameTimeoutMs);
      child.on("error", (e) => (clearTimeout(timer), reject(err(e.message, "no_gst"))));
      child.on("exit", (code) => {
        clearTimeout(timer);
        code === 0 ? resolve() : reject(err(`gst exited ${code}`, "failed"));
      });
    }).catch((e) => {
      // The stream may have died (monitor change, grant revoked): drop it so the next look reopens.
      if (e.code !== "no_gst") closeSession();
      fs.rm(file, { force: true }, () => {});
      throw e;
    });
    return file;
  };

  return {
    frameFile,
    hasGrant: () => !!readToken(),
    // Settings > Set up: show the desktop's dialog once, keep the grant, release the stream.
    async setup() {
      refused = false;
      try {
        await ensure(true);
        closeSession();
        return { ok: true };
      } catch (e) {
        if (e.code === "denied") refused = true;
        return {
          ok: false,
          error: e.code === "denied" ? "Screen sharing was declined." : e.message,
        };
      }
    },
    // Meeting start: open the stream now (silently, from the saved grant) so the first look is quick.
    prepare() {
      if (readToken()) ensure(false).catch((e) => onError("prepare", e));
    },
    // Settings > Forget: drop the saved grant.
    forget() {
      closeSession();
      refused = false;
      fs.rm(tokenFile, { force: true }, () => {});
    },
    // Meeting over (or a new one starting): release the stream, and allow asking again after a refusal.
    close() {
      closeSession();
    },
    reset() {
      refused = false;
    },
    declined: () => refused,
  };
}

module.exports = { createPortalScreenCast };
