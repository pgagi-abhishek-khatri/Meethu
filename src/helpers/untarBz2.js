const fs = require("fs");
const { PassThrough } = require("stream");
const { pipeline } = require("stream/promises");

// JS extraction for machines where system tar can't unpack bzip2. No PATH tools.
async function untarBz2(archivePath, destDir) {
  const unbzip2 = require("unbzip2-stream");
  const tar = require("tar");
  const input = new PassThrough();
  await Promise.all([
    pipeline(fs.createReadStream(archivePath), unbzip2(), input),
    tar.x({ input, cwd: destDir }),
  ]);
}

module.exports = { untarBz2 };
