# Meethu logo motion: plan

Status: implemented (not committed). Pill agent-mode morph and the orb `talk` trial are still open. It replaces the parrot drawing in `docs/meethu-bird-touches.md` (sounds, easter eggs and copy from that doc stay).

## The idea

The logo already contains the parrot: the **coral echo quote** is Meethu. The mint quote is what was said (you, the meeting). The coral one sits just behind it, repeating and answering.

So we drop the bird drawing (`MeethuBird`, `MeethuNest`, `MeethuFeather`) and the two leftover marks (`BrandMark`, the old M in onboarding, and `BrandMarkIcon`, the old circled sound bars). The echo quote does everything the bird did, with a small vocabulary of moves.

A quote mark already reads as a bird: a round head with a tail curling down. Tilting the head reads as "listening". Bobbing reads as "excited/thinking". Ducking behind the mint quote reads as "asleep". Nothing new has to be drawn.

### Rules

1. **Only the echo moves.** The mint quote and the tile stay still. The one exception is the easter egg.
2. **Each move means one thing.** The same move never means two states.
3. **Small.** At most about 12° of rotation and about 10% of the quote's height in travel. If you notice it from across the room, it is too big.
4. **One loop on screen at a time.** Loops rest most of the cycle: the listen loop moves for about 0.8 s out of every 5 s.
5. **Below 16 px only state changes animate.** No loops at that size, because a moving 12 px shape looks like a glitch.
6. **Reduced motion** shows each state's end pose with no movement: the echo stays in place, tucked or dimmed.
7. **Never** on the dictation pill's recording states, the tray, the app icon or toasts. These are seen too often, or they are system surfaces.

---

## 1. The vocabulary (7 moves)

All coordinates below are in the quote's own units (the `#q` path, about 0–100). The pivot is the centre of the echo's round head, (40, 40) in `#q` space, unless stated.

| Move | Meaning | Motion | Timing |
|---|---|---|---|
| **peek** | arrive / start / "I'm here" | Starts tucked: moved 60% of the way back behind the mint quote (`translate(-30 -9)`), scale .9, opacity 0. Slides out to rest with a soft overshoot (about 4% past rest, then settles) | 450 ms, `cubic-bezier(.3,1.4,.5,1)`, once |
| **tuck** | sleep / paused / ended | The reverse of peek: slides back behind the mint quote and dims to opacity .35. **Paused** goes half way. **Ended** goes all the way | 400 ms ease-in, once, holds the end pose |
| **tilt** | listening | Head tilts -10° (towards the mint quote, "what did you say?"), holds, comes back. Rests for the remaining 85% of the cycle | 5 s loop |
| **bob** | thinking | Two quick nods: translateY 6%, then 3%. The classic parrot head-bob | 1.1 s loop |
| **echo** | answered / card ready / copied | A coral copy of the echo scales 1 → 1.35 and fades out, like a ring. The real echo does one small bob | 600 ms, once |
| **hop** | hello / hover | The current nudge, kept: up 9%, small squash | 420 ms, once |
| **talk** | live audio level (orb only) | Echo scale follows the meeting level, 1 → 1.08. No keyframes: driven by `level` from `levelStore` | continuous, 90 ms ease |

Masking detail (this matters):
- Today the animation class wraps the **masked group**, so the gap cut into the coral (the outline of the mint quote) moves with the coral.
- For peek and tuck, the echo must slide *under* a fixed cut-out. Put the animated `<g>` **inside** the `<g mask>`, around the coral `<use>`. Then the mint quote's outline stays put and the coral really disappears behind it.
- Hop, tilt and bob look the same either way. Use the inner group for all moves so there is only one rule.

---

## 2. One component: `MeethuMark`

`src/components/ui/MeethuMark.tsx` replaces `BrandLogo`, `MeethuBird`, `MeethuNest`, `MeethuFeather`, `BrandMark` and `BrandMarkIcon`.

```tsx
<MeethuMark
  variant="tile" | "glyph"   // tile = app logo; glyph = the two quotes only, no tile
  state="rest" | "peek" | "listen" | "think" | "paused" | "ended"
  pulse={n}                  // bump to play `echo` once (card arrived, copied…)
  level                      // orb only: drives `talk`
  size={24}
/>
```

- **tile:** exactly today's `BrandLogo` (gradient, hairline edge, mint + coral). Fixed colours.
- **glyph:**
  - The front quote is `currentColor`, so it follows the surface: dark teal `#0B3B38` text on light themes, mint on dark ones.
  - The echo is always coral `#FF7A59`. That is what makes it Meethu everywhere.
  - The mask gap shows whatever is behind it, so the glyph works on any background.
- States map to moves: `peek` plays peek then rests; `listen` = tilt loop; `think` = bob loop; `paused` = half tuck; `ended` = full tuck.
- Keep `BrandLogo` as a one-line re-export for a while so imports don't break mid-migration.

The CSS also shrinks. The about 150 lines of bird keyframes in `index.css` (look, breathe, ruffle, flick, peck, flap, arrive, glide, feather, wobble…) become about 6 keyframes.

---

## 3. Where it goes

### Tier 1: the app's identity (old marks that are still showing)

| Surface | Today | New | Move |
|---|---|---|---|
| **Splash / `LoadingFallback`** (`AppRouter.jsx:259`, 48 px + spinner) | logo + separate spinner | **The logo is the loader.** Tile scales in, the echo **peeks** out, then **tilt** loops while loading. Drop the spinner. Reduced motion keeps the static logo plus today's static spinner | peek → listen |
| **Sidebar logo** (`ControlPanelSidebar.tsx:37`, 24 px) | hop on hover | Hover = **tilt** once (curious head tilt towards the cursor side). Better than a hop for a "who's that?" moment | tilt ×1 |
| **Meeting prompt card** (`MeetingNotificationCard.tsx:77`, 18 px) | nudge on mount | **peek** in sync with the card's slide-in. It reads as Meethu popping up to say "meeting!" | peek |
| **Onboarding shell** (`OnboardingShell.tsx:367`, old **M** `BrandMark`) | the old M | Tile variant. On the first screen: **peek**. On the last screen ("you're set"): one **echo** pulse, a quiet "done" | peek / echo |
| **Setup choice card** (`SetupChoiceStep.tsx:308`, M on blue gradient) | old M on `#4079ed` gradient | Tile variant, no motion (it sits in a choice list) | — |
| **Model download strip** (`BackgroundModelDownloadTray.tsx:430`, 11 px M) | old M | Glyph, no motion (below 16 px) | — |
| **Assistant panel header** (`AssistantPanel.tsx:466`, 20 px sound-bars mark) | old OpenWhispr bars | Glyph: **think** while the command runs (`thinking`/tool executing), **echo** once when the answer finishes, **rest** otherwise. This makes the voice assistant feel like the parrot answering | think → echo |
| **New chat empty state** (`NewChatEmptyState.tsx:23`, 64 px bars) | faded bars | Faded glyph (front quote at foreground/15). The echo stays coral at about 50% opacity and **tilts** slowly: "ask me something" | listen |
| **Note chat empty state** (`EmbeddedChat.tsx:129`, 72 px bars) | faded bars | Same as above | listen |

### Tier 2: Copilot (the live parrot)

The copilot is where Meethu really is alive. One lifecycle, used the same way in the header, the empty feed and the orb:

```
start ─ peek ─▶ listen (tilt loop) ─▶ think (bob loop) ─▶ card ready (echo) ─▶ listen …
                     │                                                    
                     ├─ pause  ─▶ half tuck, dim                          
                     └─ end    ─▶ full tuck, then the mint quote fades to slate
```

| Surface | Today | New |
|---|---|---|
| **Live header** (`LiveHeader.tsx:94`, 15 px bird: arrive/listen/think) | bird | Glyph, same states: peek on start, then listen/think. The **echo** pulse fires when a card finishes. Paused shows the half-tucked glyph instead of the Pause icon. That is one less icon, and the label still says "Paused" |
| **Empty feed** (`CardFeed.tsx:117`, 22 px bird in a ring) | bird sleep/listen/think | Glyph in the same ring, states as above. Not live = **ended** pose (tucked) |
| **Orb, idle** (`OrbView.tsx:20`, sleeping bird) | bird + z's | Glyph, tucked. On orb hover the echo **peeks** half way, as if it woke up because you came near |
| **Orb, live** (equalizer bars) | bars | **Keep the bars.** They carry real information (is audio arriving?). Optional later: replace them with the glyph in **talk** mode (echo scales with level). Try it, but bars are clearer at 20 px |
| **"Worth quoting" card** (`Card.tsx:362`, perk bird + “ ”) | bird beside a quoted line | The **coral echo becomes the opening quote mark** of the blockquote itself, and the typed “ ” go. It **hops** once as the figure fades in. This is the most literal use of the logo: Meethu quoting someone back to you |
| **Meeting ended** (`CopilotApp.tsx:583`, bird flies off + feather falls) | fly + feather | Glyph plays **ended**: the echo tucks behind the mint quote (400 ms), then the whole glyph fades to slate. No feather |
| **Card arrival** (new) | nothing | Each new finished card gives one **echo** pulse on the header glyph, not on the card (cards stay calm). If the window is in orb mode, the pulse plays on the orb instead, with the unseen count |

### Tier 3: empty states, illustrations, small delights

| Surface | Today | New |
|---|---|---|
| **No meetings** (`MeetingsList.tsx:96`, `CopilotMeetings.tsx:358`: nest with eggs) | nest + wobbling egg | **"Nothing said yet"**: a 56 px glyph whose front quote is a **dashed outline** (an empty quote) and whose echo is solid coral. The echo **tilts** every 5 s, waiting. On hover of the empty box (`.meethu-nest-trigger` → rename `.meethu-wait-trigger`) it **peeks** out further and **hops** once, as if "start one?". Replaces the egg-crack hover |
| **Empty-state SVGs** (`chat-empty-*`, `notes-transcripts-*`: perched bird with `#FFB84D` beak) | small bird | Swap the bird `<g>` for a small coral quote perched on the same edge, about 4% of the width. Static. This is a file edit, not code |
| **Version easter egg** (`SettingsPage.tsx:222`, 5 taps → toast) | toast + chirp | Add a 32 px glyph next to the toast. The echo **repeats itself**: three coral ghosts step out to the right one after another (0, 120, 240 ms), each smaller and fainter, then fade. That is a parrot saying "hi hi hi". It is the only place more than one echo appears |
| **DevTools greeting** (`main.jsx:26`) | 🦜 in teal `#0B7A70` | Keep the 🦜, colour `#FF7A59`. The parrot stays as a wink in places only developers see |
| **Copy to clipboard** in the assistant / note chat | check icon | Leave it. A check is clearer, and copy happens too often for a flourish |

### Considered, not doing

| Idea | Why not |
|---|---|
| Dictation pill idle/recording | Seen dozens of times a day, and it already has the waveform. Any loop there gets old fast |
| Pill **agent mode** morph (`VoiceIdentityIcon`: ring → leaf) | *Tempting:* agent mode = Meethu answering, so the ring could morph into the quote pair instead of a leaf. But `voiceIdentityMorph.ts` morphs paths with matched point counts, so this is a real redraw. Worth a separate small project after the rest lands; the leaf is the last off-brand shape |
| Animated tray icon | Frame swapping costs battery and macOS template images are monochrome. A static "meeting live" variant (echo filled, front outline) could come later if people want a recording tell in the menu bar |
| Windows mono tray icon | Taskbar light/dark can't be relied on, and the full-colour 16 px icon reads fine |
| App icon / dock bounce | System surface |
| Toasts, errors, permission screens | Clarity first, same rule as before |

---

## 4. Motion specs (CSS)

```css
/* origin = centre of the echo's head, in its own box */
.mm-echo { transform-box: fill-box; transform-origin: 40% 40%; }

@keyframes mm-peek   { from { transform: translate(-30%,-9%) scale(.9); opacity: 0 }
                       70% { transform: translate(2%,1%); opacity: 1 } to { transform: none } }
@keyframes mm-tuck   { to { transform: translate(-30%,-9%) scale(.9); opacity: .35 } }
@keyframes mm-tilt   { 0%,78%,100% { transform: none } 82%,92% { transform: rotate(-10deg) } }
@keyframes mm-bob    { 0%,60%,100% { transform: none } 15% { transform: translateY(6%) }
                       30% { transform: none } 45% { transform: translateY(3%) } }
@keyframes mm-ring   { from { transform: scale(1); opacity: .6 } to { transform: scale(1.35); opacity: 0 } }
@keyframes mm-hop    { /* existing meethu-hop */ }
```

- `paused` uses `mm-tuck` with the `-15% / -4.5%` half offsets (a CSS variable, `--mm-tuck: .5`).
- **echo:** a second `<use>` of the coral echo, `pointer-events:none`, that runs `mm-ring`. It renders only while `pulse` changes, keyed by the `pulse` value so React remounts it.
- The tilt rests by default; add `prefers-reduced-motion: reduce` → `animation: none` and end poses applied as static transforms.

---

## 5. Order and size

| Step | Work | Size |
|---|---|---|
| 1 | `MeethuMark` (tile + glyph, inner-group masking, states, pulse) + CSS keyframes; `BrandLogo` re-export | ~2 h |
| 2 | Tier 1 swaps: splash loader, sidebar, notification card, onboarding marks, assistant header, chat empty states | ~2 h |
| 3 | Copilot lifecycle: header, feed, orb idle/hover, worth-quoting figure, ended, card-ready pulse | ~2 h |
| 4 | Empty "nothing said yet" state; edit the 4 empty-state SVGs | ~1 h |
| 5 | Version easter egg repeat, console colour | ~30 min |
| 6 | Delete `MeethuBird.tsx`, `BrandMarkIcon.tsx`, `BrandMark`, the bird CSS; update `docs/meethu-bird-touches.md` | ~30 min, net **−300 lines** or so |
| later | Pill agent-mode morph into quotes; orb `talk` mode trial | separate |

## Test checklist

- Light and dark themes: glyph front quote visible on both, and the coral never sits on coral.
- `prefers-reduced-motion`: no loops, no peek; states still distinguishable (tucked/dimmed vs at rest).
- 11–16 px sizes: no loops, state changes only.
- Copilot: start → listen → think → card → pause → resume → end, in full and orb modes; only one loop on screen at a time.
- The mask cut stays put while the echo tucks (no coral showing through the mint quote).
- Splash on a fast load: the peek doesn't stutter if the app is ready before 450 ms.

## Open questions

1. Light theme glyph front quote: dark teal `#0B3B38`, or the current foreground colour? (Plan: `currentColor`, set to foreground.)
2. Splash: drop the spinner entirely, or keep it under the animated logo for long loads?
3. Pill agent-mode morph into the quotes: do it now or after living with the rest?
