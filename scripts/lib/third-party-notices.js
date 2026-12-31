// Licence notices for what an installer carries. afterPack writes them into its resources.
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "..");

// devDependencies are mostly renderer libraries that Vite copies into src/dist, so they need
// notices too. These ones only run while building.
const BUILD_ONLY =
  /^(@electron\/notarize|@eslint\/|@tailwindcss\/vite|@types\/|@vitejs\/|autoprefixer|concurrently|cross-env|electron$|electron-builder|eslint|espree|globals|happy-dom|postcss|prettier|shadcn-ui|tsx$|typescript-eslint|vite$)/;

const BUNDLED = `Meethu is built from OpenWhispr (https://github.com/OpenWhispr/openwhispr), MIT licence.

Programs and models shipped with Meethu:

- FFmpeg (via ffmpeg-static), GPL-3.0-or-later. Source: https://ffmpeg.org/download.html and
  https://github.com/eugeneware/ffmpeg-static
- whisper.cpp (https://github.com/OpenWhispr/whisper.cpp), MIT
- sherpa-onnx (https://github.com/k2-fsa/sherpa-onnx), Apache-2.0
- ONNX Runtime (https://github.com/microsoft/onnxruntime), MIT
- mediaremote-adapter (macOS), BSD-3-Clause, see bin/mediaremote-adapter.LICENSE
- pyannote segmentation 3.0 model, MIT
- 3D-Speaker CAM++ speaker model (https://github.com/modelscope/3D-Speaker), Apache-2.0
- Silero VAD model (https://github.com/snakers4/silero-vad), MIT
- Electron and Chromium, see LICENSES.chromium.html beside the application
`;

function resolveDir(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    if (dir === path.dirname(dir) || dir === root) return null;
  }
}

function collectPackages() {
  const pkg = require(path.join(root, "package.json"));
  const queue = [
    ...Object.keys(pkg.dependencies),
    ...Object.keys(pkg.devDependencies).filter((name) => !BUILD_ONLY.test(name)),
  ].map((name) => [name, root]);
  const found = new Map();

  while (queue.length > 0) {
    const [name, from] = queue.pop();
    const dir = resolveDir(name, from);
    if (!dir) continue; // an optional dependency for another platform
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const id = `${manifest.name}@${manifest.version}`;
    if (found.has(id)) continue;
    found.set(id, { manifest, dir });
    const next = { ...manifest.dependencies, ...manifest.optionalDependencies };
    for (const dependency of Object.keys(next)) queue.push([dependency, dir]);
  }

  return [...found].sort(([a], [b]) => a.localeCompare(b));
}

function buildNotices() {
  const sections = collectPackages().map(([id, { manifest, dir }]) => {
    const files = fs
      .readdirSync(dir)
      .filter((file) => /^(licen[cs]e|copying|notice)/i.test(file))
      .filter((file) => fs.statSync(path.join(dir, file)).isFile());
    const text = files.map((file) => fs.readFileSync(path.join(dir, file), "utf8").trim());
    const licence = manifest.license?.type ?? manifest.license ?? "see the package";
    return [`## ${id} (${licence})`, ...text].join("\n\n");
  });

  return [BUNDLED.trim(), ...sections].join("\n\n") + "\n";
}

module.exports = { buildNotices };
