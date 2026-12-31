// Which voice on the microphone is the USER? The recogniser numbers voices as they come, and a colleague at the same
// desk is often the first (8 of 27 recorded meetings with two mic voices). Taken for the USER, they hid every question
// put to the real one. So: the first voice, until another one has clearly said more. Pure but for `state`.
const MIN_WORDS = 25;
const TIMES = 2; // twice as much, so two people who talk about equally never swap places back and forth

function findUserVoice(state, { speaker, text }) {
  state.user ??= speaker;
  const n =
    (state.words.get(speaker) ?? 0) +
    String(text ?? "")
      .split(/\s+/)
      .filter(Boolean).length;
  state.words.set(speaker, n);
  if (speaker !== state.user && n >= MIN_WORDS && n >= TIMES * (state.words.get(state.user) ?? 0))
    state.user = speaker;
  return state.user;
}

module.exports = { findUserVoice };
