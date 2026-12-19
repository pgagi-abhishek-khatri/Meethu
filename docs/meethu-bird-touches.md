# Meethu bird touches: plan
> Superseded for visuals by `docs/meethu-logo-motion.md`: the coral echo quote in the new logo is now the parrot, so the bird drawing goes. Sounds, easter eggs and copy below still apply.

Status: implemented and verified (not committed). Pause media was left out on purpose; revisit after living with the Sounds toggle.
Rule for every item: a decoration, never a feature. Off the critical path, skippable, invisible if you are not looking for it.

## The core idea: the amber dot is the bird

The logo (`src/assets/logo.svg`, `src/components/ui/BrandLogo.tsx`) is a teal tile, a white "M", and an amber dot at the top right (`<circle cx="802" cy="226" r="50" fill="#FFB84D"/>`). Treat that dot as Meethu perched on the M. Most visual touches below are the dot doing tiny bird things: a hop, a blink, a perch. That needs no new illustration style and works at any size.

Assumption to confirm: "Meethu/Mithu" is the classic Indian pet-parrot name, so the bird is a parakeet (green body, orange-red beak). It fits:
- The teal + amber palette already reads as parrot.
- A parrot repeats what you say, which is what dictation does.

The bird choice decides the sound character below.

---

## 1. Sounds

### Current state
- `src/utils/dictationCues.js`: WebAudio sine tones. Start is C5→E5 (`START_NOTES`) and stop is D5→A4 (`STOP_NOTES`), each 90 ms, gain 0.2. There are no audio files.
- Called only from `src/hooks/useAudioRecording.js` (`playStartCue`, `playStopCue`, lines ~270–345).
- Gated by `audioCuesEnabled` (`settingsStore.ts:1673`, default `true`).
- **Finding:** there is no UI toggle for it anymore. The "Sound Effects" panel was removed from Settings, but its keys are still in the locales (`settingsPage.general.soundEffects.*`: `dictationSounds`, `pauseMedia`, …). Users cannot turn sounds off today. That must be fixed before adding more sounds.
- Electron's default `autoplayPolicy` is no-gesture-required, and the pill already plays cues without a click, so other windows can play sound too.

### Decision: synthesize chirps; no audio files
- Synth bird chirps are frequency sweeps on the existing AudioContext. That means no assets, no licensing, zero load time, and they are tunable in code.
- Real recordings would need CC0 sourcing, trimming and loudness matching, and short real chirps often sound like noise on laptop speakers.
- Revisit samples only if the synth version sounds cheap after tuning.

### Implementation
In `dictationCues.js`, add one helper beside `scheduleTone`:

```js
// One chirp: a pitch sweep with a soft envelope.
const scheduleChirp = (ctx, { from, to, dur, at, gain = 0.09 }) => {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = "sine";
  osc.frequency.setValueAtTime(from, at);
  osc.frequency.exponentialRampToValueAtTime(to, at + dur);
  g.gain.setValueAtTime(0.0001, at);
  g.gain.linearRampToValueAtTime(gain, at + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  osc.connect(g).connect(ctx.destination);
  osc.start(at);
  osc.stop(at + dur + 0.01);
};
```

Cues become data. `playCue` loops over `{from, to, dur, offset}` items instead of notes. Starting values, to tune by ear:

| Cue | Shape | Values |
|---|---|---|
| Start | two quick rising chirps ("chu-wee") | 1900→3200 Hz 55 ms; +85 ms: 2200→3600 Hz 60 ms |
| Stop | falling "tew" + low blip | 3000→1800 Hz 70 ms; +95 ms: 1600→1500 Hz 40 ms |
| Meeting prompt | soft trill, 3 short chirps | 2400→3000 Hz 35 ms ×3, 25 ms apart, gain 0.07 |
| Error (optional) | one low, flat "peep" | 1200→950 Hz 120 ms, gain 0.07 |

Sound rules:
- The ear is far more sensitive at 2–4 kHz than at the old ~500 Hz, so gain drops from 0.2 to about 0.07–0.1. Cap sweeps at about 3.6 kHz so they are never piercing on headphones.
- Keep each cue under 250 ms so dictation start never feels delayed.
- Replace the old tones outright, with no "classic" option. Add a `soundStyle` setting only if someone asks for the old tones back.

### Where each sound plays
1. **Dictation start/stop.** Change only the data in `dictationCues.js`; the call sites stay the same.
2. **Meeting prompt.** Play in `MeetingNotificationOverlay.tsx`, inside the `onVisible` callback passed to `initializeMeetingNotificationOverlay` (~line 113), so it fires when the card actually shows.
   - Play only for the calendar variants (`starting`, `underway`). Skip `detected`: that variant means the mic is already in use, so the user is probably in a call, and a chirp from speakers would leak into it.
   - Play once per prompt, not again when a newer prompt replaces the card.
   - Main already suppresses prompts while recording, so it can never overlap a dictation.
   - Check that importing `getSettings` in the overlay window doesn't pull in anything heavy. It reads localStorage, same origin.
3. **Error peep (optional, probably skip).** Would play when `DictationErrorCard` appears. It helps when a paste was held back and you are looking elsewhere, but it's the easiest sound to find annoying. Skip it in v1.

### Settings toggle (required)
Re-add a small "Sound Effects" panel to Settings → General (`SettingsPage.tsx`, `case "general"`, after Notifications):
- Wire `audioCuesEnabled` / `setAudioCuesEnabled` to the existing keys.
- Reword `dictationSoundsDescription` to "Play a short chirp when recording starts and stops, and before a scheduled meeting", in all 9 locales.
- Decide whether `pauseMedia` comes back too. Its keys are orphaned the same way; that's a separate question.

### Dropped
- **A sound when an assistant answer finishes:** you are already watching the panel.
- **A sound when a Copilot card arrives:** it plays mid-meeting, leaks into the call on speakers, and the mic transcribes it.

---

## 2. The dot as the bird (visual)

All animations are CSS on the `<circle>` with `transform-box: fill-box; transform-origin: bottom`, gated by `motion-reduce:animate-none`. Add one keyframe in `src/index.css`:

```css
@keyframes meethu-hop {
  0%, 100% { transform: none; }
  35% { transform: translateY(-14%) scaleY(1.06); }
  60% { transform: translateY(0) scaleY(0.92); }
}
```

`BrandLogo` gets one optional prop, `dotClassName`, passed to the circle. Nothing else changes.

| Where | What | How |
|---|---|---|
| Sidebar logo (`ControlPanelSidebar.tsx:32`, currently `<img src={icon.png}>` 24 px) | Dot hops once on hover | Swap the `<img>` for `<BrandLogo className="h-6 w-6">` (same geometry, now animatable) with `dotClassName="group-hover:animate-[meethu-hop_420ms_ease-out]"` |
| Meeting prompt card (`MeetingNotificationCard.tsx:77`, BrandLogo 18 px) | Dot hops once as the card slides in, in sync with the trill | Class applied on mount. The onboarding preview reuses this card, so the hop shows there too, for free |
| About / version row (`SettingsPage.tsx` ~1168) | Easter egg, see §5 | |

**Not** the app icon, tray icon or pill. At 16–24 px nobody sees it, and the icons were just redone.

---

## 3. A tiny bird glyph (only where the dot isn't present)

One component: `src/components/ui/MeethuBird.tsx`.
- 24×24 viewBox, perched-parakeet silhouette in `currentColor`, with an amber beak (`#FFB84D`, the logo's dot colour) so it ties back to the logo.
- `aria-hidden`, `size` prop. The eye is its own `<circle>` so it can blink.
- It needs real drawing. Get a simple silhouette from the designer, or sketch one with the logo's round line weight. Open question below.

Blink: `@keyframes meethu-blink { 0%, 96%, 100% { transform: scaleY(1) } 98% { transform: scaleY(0.1) } }`, 6 s, infinite, on the eye only, `motion-reduce` off. That's one blink every 6 seconds, barely there.

| Where | What |
|---|---|
| Copilot empty feed (`CardFeed.tsx:115`, `emptyText` while live) | 16 px bird, `text-slate-600`, above the "Listening…" text, blinking. Shows only while the feed is empty, so it never competes with cards. Fits the compact window (no layout change: it sits in the empty space) |
| Copilot orb idle (`OrbView.tsx:19`, the `"C"` letter when not live) | Swap the "C" for a 13 px bird glyph. Live state keeps the equalizer bars. Low risk: it's the "nothing happening" state |

Rejected: Assistant panel empty state (tight space, and suggestion chips already fill it), toasts, the pill, loading spinners.

---

## 4. Empty-state illustrations

Current state (`src/assets/empty-states/`):
- Used: `chat-empty-{light,dark}.svg` (`EmptyConversationList.tsx`) and `notes-transcripts-{light,dark}.svg` (`NoteEditor.tsx:1430`), both rendered via `ThemedEmptyIllustration`.
- **Finding:** `home-calendar-*`, `home-history-*`, `notes-empty-*` and `notes-shared-space-*` are imported nowhere. They are leftovers for the cleanup branch to delete.

Plan:
- Edit only the 4 used SVG files. Add a `<g>` with the bird perched on the top edge of one element, about 4% of the illustration's width.
- Light file: teal body, amber beak. Dark file: a lighter teal.
- No code change. `ThemedEmptyIllustration` already swaps light and dark.
- Pick the perch so it reads as "someone's there" without becoming the subject. On the transcripts strip (590×77), it sits at the right end, as if waiting to hear something.

---

## 5. Easter eggs (hidden, zero cost if never found)

1. **Version tap.** Click the version value in Settings → Updates 5 times within 2 s:
   - the start chirp plays (respecting `audioCuesEnabled`);
   - a toast shows "Meethu says hi 🦜" (one i18n key × 9 locales).
   - Implementation: a click counter `useRef` + timestamp in `SettingsPage`, about 10 lines. Classic Android "build number" pattern.
2. **DevTools greeting.** One `console.log("%c🦜 Meethu is listening.", "color:#0B7A70;font-weight:600")` in `src/main.jsx`. Only developers ever see it.
3. **Night owl / early bird greeting.** In `HomeView.tsx` `greeting()` (line 43, plain English like all Copilot UI):
   - hour < 5: "Working late" → "Night owl hours";
   - 5–7: "Early bird".
   - The other hours stay as they are. It's a two-string change.

---

## 6. Copy (only real, rendered surfaces)

Many candidate keys are not rendered anymore (`controlPanel.history.empty`, `onboarding.finish.title`), so changing them would do nothing. Only these are live:

| Where | Now | Proposed | i18n |
|---|---|---|---|
| Copilot feed empty, live (`CopilotApp.tsx:364`) | "Listening. Answers appear here when…" | "All ears. Answers appear here when…" | plain English |
| Note transcript empty (`notes.editor.transcriptEmptyDescription`) | "Start a recording and everything said will appear here." | "Start a recording and Meethu will catch every word." | 9 locales |
| Home greeting | see §5.3 | | plain English |

Leave errors, permissions, onboarding steps, updates and the tray tooltip plain. Clarity matters more there.

---

## 7. Maybe later (only if the above lands well)

- **Milestone toast.** On the 100th and 1000th saved dictation, show one toast once ("100 dictations. Meethu's picked up a lot of words."). It needs a cheap count after save and a `milestonesShown` key in localStorage. It's more code than everything above, so do it last.
- **Error peep** (§1).
- **`soundStyle` bird/classic option** (§1).

## Rejected on purpose
- Sounds on the assistant answer or the copilot card.
- Tray, app-icon or pill changes.
- Puns in errors.
- Bird-themed loading text.
- Feather/flying-bird toast animations.
- Seasonal variants.

Each one is either repeated too often, sits on a serious surface, or plays during calls.

## Order and size

| Step | Work | Size |
|---|---|---|
| 1 | Restore Sound Effects toggle + chirp cues (start/stop) | ~1–2 h incl. tuning by ear |
| 2 | Meeting-prompt trill + dot hop on the card | ~1 h |
| 3 | `BrandLogo` `dotClassName` + sidebar hover hop | ~30 min |
| 4 | `MeethuBird` glyph → copilot empty feed + orb | ~1 h + drawing the glyph |
| 5 | Perch the bird in 4 empty-state SVGs | ~1 h |
| 6 | Easter eggs + copy | ~1 h incl. locales |

Test checklist:
- Laptop speakers and headphones (loudness vs the old tones, nothing shrill).
- Light and dark themes.
- `prefers-reduced-motion`: no hops, no blink.
- Sounds toggle off: no meeting trill, no version-tap chirp.
- Meeting `detected` prompt makes no sound.

## Open questions
1. Is Meethu a parrot/parakeet? That sets the chirp character. If it's a different bird (sparrow, myna, bulbul), the sweep shapes change.
2. Bird glyph: will a designer draw it, or should I draft an SVG silhouette from the logo's geometry?
3. Bring "Pause media" back along with the Sounds toggle?
