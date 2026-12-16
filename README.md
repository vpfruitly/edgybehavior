# Edgy Behavior: Edgy presets for playhound

A [playhound](https://github.com/whatmekota/playhound) plugin that imports
[Edgy](https://theedgy.app/) motion presets (`.edgy` files) and recreates Edgy's
movement using playhound's motion APIs.

Built against playhound's plugin API. See the
[plugin documentation](https://github.com/whatmekota/playhound/blob/master/docs/plugins.md).

The plugin contains a recreation of Edgy's motion engine: curve sampling,
probability-weighted gesture picking, gesture shape tracing, gesture locking,
channel flattening, v1→v2 preset migration and the orgasm "bake" (build-up +
tail), so the movement matches what Edgy generates for the same preset, arousal
level and randomness.

## What it does

- **Behavior presets** loop continuously. Pick one from the *Behavior* dropdown
  and press **▶ Start**. It loops forever, and each time a compiled loop plays
  out a freshly compiled one takes over with a short crossfade. **■ Stop**
  ends playback, sliding the stroke gently back to your saved rest position
  over a second instead of snapping. Switching the dropdown while a
  behavior plays restarts it with the new preset. The **Arousal** slider (0–100)
  maps to Edgy's arousal/curve-X value: low arousal = faster, wider, more
  intense strokes; high arousal = slower, tighter edging-style movement. It
  always starts at 0% (the value is never saved between sessions). Moving the
  slider while a behavior plays recompiles the pattern live, gliding onto the
  new trajectory instead of snapping. You can also nudge arousal with the mouse
  wheel anywhere over the slider's row: rapid same-direction scrolling
  accelerates, up to 3× the base step. The 0 / 25 / 50 / 75 / 96 / 100 % buttons
  jump straight to those levels (96% gets just shy of the top), and
  double-clicking anywhere on the slider's row jumps to 100%. The **Range** slider below it
  (0–100) limits the top of the stroke — the bottom stays pinned at 0% —
  the same way playhound's per-axis range in the device tab limits each
  axis: a value of N plays the compiled movement inside 0–N% of the stroke.
  It applies to behavior loops and finish playback alike, can be changed
  live while a behavior plays (the loop recompiles and glides onto the new
  limits), and is saved between sessions.
- **Finish modes** play when you press the big **Finish** button. The finish
  pattern (Edgy's build-up curve over its duration, then the full-intensity
  tail) is baked from wherever the device is at that moment, replacing any
  looping behavior. Like Edgy, a finish doesn't end on its own: when the baked
  track plays out, the tail is re-baked from the device's position and keeps
  going until you stop it (■ Stop) and start a behavior again (▶ Start). The
  Finish button stays inactive while a finish runs. Two extras live in the
  *Finish Mode* box: a **lock** toggle that decides whether picking a behavior
  also picks the matching finish mode (same name) or leaves the finish alone —
  while locked the finish-mode dropdown is inactive, and unlocking re-pairs the
  mode with the current behavior,
  and a **Ruin** switch with a chance slider — when on, each Finish press rolls
  against the chance, and a hit plays the Ruin pattern instead: a quick climb
  to the top of the stroke, a ~6.5-minute hold there, then playback stops.
- **Gesture probability list**: in the *Gestures* box (just above the
  *Behavior* box), the panel lists every gesture of the selected behavior with its
  **real pick probability** at the current arousal, the same weighted math Edgy
  uses. While a behavior
  plays, the gesture actually executing (or Base) is highlighted live. The
  Start/Stop transport toggle sits in the *Behavior* box header, right of the
  title.
- **Live motion trace**: a small graph near the top of the panel draws the
  device's stroke position (axis L0) over the last 6 seconds as a scrolling
  curve: every position playhound sends is plotted, flat-filling when nothing
  moves, with grid lines at 0 / 50 / 100%. It works for behaviors, finishes and
  any other motion playhound produces. Under it, two meters like playmate's
  show the live **Speed** (there-and-back cycles per minute, bar scaled to
  playhound's speed ceiling) and **Depth** (swing % over the last 4 seconds),
  both derived from the same live samples.
- **Presets**: No presets are installed at first; all presets must come from
  `.edgy` imports exported manually from The Edgy site.
- **Follow video**: a toggle in the *Settings* box's *Playback* group
  pauses the plugin's motion whenever you pause the video (the device holds
  still, the pattern stays in place) and resumes it from the held spot when
  the video plays again. Switching videos (the false→true flip a load causes)
  doesn't interrupt the motion. It's off by default and saved between sessions.
- **Scripted videos take priority**: when a scripted video takes over, the
  plugin pauses it (phase held) and glides back in when a non-scripted video
  plays again; a video that ended or paused stays held until you press Start.
  While a scripted video drives, the Start, Finish and Finish-mode controls stay
  inactive, and the Motion box header notes it. When any other source (playhound's
  generator, another plugin) takes the stroke, the plugin stops fully and shows
  a notice; press Start to resume.
- **Device Settings**: the *Settings* box sets the physical speed
  limits of your device (its *Device Profile*), the same way The Edgy's Device
  Profile layer does: *Custom* (default, 40 / 150 — the only profile you can
  type into; min speed accepts 1-100 and max speed 100-1000, and clearing a
  speed field restores its 40 / 150 starter value), *The Handy v1* and
  *The Handy v2* (showing their own speeds, still inactive). Max speed slows
  down moves that would demand more; min speed splits slow moves into small
  steps with pauses so the timing survives. The profile applies to both
  behavior loops and finish playback, can be changed live while a behavior
  plays (the loop recompiles and glides onto the new limits), and is saved
  between sessions.
- **Import presets**: the *Import* section's *Import .edgy Files* button takes
  one or more `.edgy` files and opens a review overlay listing every behavior
  and finish mode found, each with a checkbox (checked by default) and a per-
  section "[All]" toggle; presets whose name already exists are flagged "Already
  exists. Overwrite?". *Import* adds the checked ones and persists them
  immediately (*Cancel* discards); items are classified by content:
  funscript-orgasm items go to the Finish list, everything else to the Behavior
  list. Old v1 combined presets (behavior + orgasm curves in one item) are
  migrated automatically and appear in each list. The *Manage Imported* button
  opens a checklist of every imported preset (unchecked by default); its
  *Delete* button removes the checked ones (two-click confirmed) and saves.

## Files

| File            | Purpose                                                                     |
| --------------- | --------------------------------------------------------------------------- |
| `manifest.json` | Plugin manifest                                                             |
| `index.js`      | The entire plugin: engine recreation + compiler + UI, self-contained       |

## Support Edgy

This plugin is only a recreation of Edgy's movement engine for use with
playhound. Edgy itself is the original, and its developer has put a lot of care
into it. If you enjoy the behaviors, please visit
[theedgy.app](https://theedgy.app/) and support the developer by purchasing the
additional behavior packs. It's the best way to say thanks and keeps the
project going.

## Notes & caveats

- **Movement fidelity**: gestures, holds, edging freezes, stroke ranges and
  timings all follow Edgy's formulas. At very high arousal (near-100), Edgy's
  own math produces very slow, long segments (tens of seconds); that's faithful
  to Edgy, not a bug.
- **Looping**: behaviors compile ~5 minutes of Edgy-style movement, extended
  until the pattern returns near its starting position, then loop seamlessly.
- **Finish playback replaces** the behavior loop while it runs and continues
  until you stop it (the Ruin pattern excepted — it ends after its ~6.5-minute hold);
  stopping returns to idle.
- Saved imports are stored in playhound's plugin storage (IndexedDB). The
  selected behavior and finish mode, the
  finish-mode lock, the Ruin switch/chance, the Range slider value, the
  Follow video toggle, the selected Device Profile (including custom
  min/max speeds), the collapsed/expanded state of each panel box and the order
  of the boxes (drag a box by its header to reorder it) are also saved to plugin
  storage. The arousal level is not — it
  starts at 0% on every load.