const { computeChunkStats, MEETING_MIC_SILENCE_RMS } = require("./meetingMicGate");

// Local transcription gets a batch every few seconds; cutting it mid-word loses the word in both halves.
const BYTES_PER_MS = 48; // 24 kHz, 16-bit mono
const FRAME_BYTES = 100 * BYTES_PER_MS;
const SEARCH_BYTES = 1500 * BYTES_PER_MS;

// Where to cut: the middle of the quietest 100 ms near the end. The rest waits for the next batch.
// Speech without any pause there is taken whole, so a batch never grows.
function pauseCut(pcm) {
  if (pcm.length <= SEARCH_BYTES + FRAME_BYTES) return pcm.length;
  const overall = computeChunkStats(pcm).rms;
  let cut = pcm.length;
  let quietest = Math.max(MEETING_MIC_SILENCE_RMS, overall * 0.3);
  for (let at = pcm.length - FRAME_BYTES; at >= pcm.length - SEARCH_BYTES; at -= FRAME_BYTES) {
    const { rms } = computeChunkStats(pcm.subarray(at, at + FRAME_BYTES));
    if (rms < quietest) {
      quietest = rms;
      cut = at + FRAME_BYTES / 2;
    }
  }
  return cut;
}

module.exports = { pauseCut, BYTES_PER_MS };
