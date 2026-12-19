// Live check of the ScreenCast portal: node scripts/copilot/screencast-live.js [tokenFile] [outJpg]
// First run shows GNOME's "share your screen" dialog once; later runs reuse the saved token silently.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { createPortalScreenCast } = require("../../src/copilot/main/portalScreenCast");
const tokenFile = process.argv[2] || path.join(os.tmpdir(), "copilot-screencast-test.json");
const out = process.argv[3] || path.join(os.tmpdir(), "copilot-screencast-test.jpg");
const cast = createPortalScreenCast({
  loadDbus: () => require("@homebridge/dbus-native"),
  fs,
  spawn,
  tokenFile,
  tmpDir: os.tmpdir(),
});
(async () => {
  const t0 = Date.now();
  console.log("token file:", tokenFile, fs.existsSync(tokenFile) ? "(saved token found)" : "(none: dialog will show)");
  const file = await cast.frameFile();
  fs.copyFileSync(file, out);
  fs.rmSync(file, { force: true });
  console.log(`frame ok in ${Date.now() - t0} ms ->`, out, fs.statSync(out).size, "bytes");
  const t1 = Date.now();
  const f2 = await cast.frameFile();
  fs.rmSync(f2, { force: true });
  console.log(`second frame ${Date.now() - t1} ms`);
  cast.close();
  setTimeout(() => process.exit(0), 300);
})().catch((e) => {
  console.error("FAILED:", e.code, e.message);
  process.exit(1);
});
