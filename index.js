/*
 * Behaviors — Edgy preset player for PlayHound
 *
 * Recreates Edgy's motion engine (preset compiler + scheduler point generation)
 * and drives the device directly with ctx.motion.direct(): each loop is
 * compiled to { at, pos } points and handed to the stroke via play() / move()
 * (API 12+). There is no script buffer and no fed clock — PlayHound plays the
 * points against the device itself (buffered like a script since 2.4.6).
 *
 *  - Behavior presets loop continuously at an "arousal" level (curve X axis);
 *    changing arousal regenerates the loop and swaps the script immediately.
 *  - Orgasm presets bake Edgy's orgasm pattern (active phase + tail) when you
 *    hit the big button; once the baked track plays out the tail is re-baked
 *    from the device's position and keeps going until you stop it (the Ruin
 *    preset excepted — it holds, then tears down).
 *  - No presets are installed by default; import the included exports or
 *    your own .edgy files.
 *
 * The engine code below is a recreation of Edgy's motion modules.
 */

// ---------------------------------------------------------------------------
// Edgy engine — recreated
// ---------------------------------------------------------------------------

/** Edgy's sampleCurve: piecewise-linear sample of a curve at x (0-100). */
function sampleCurve(curve, x) {
  if (!curve || curve.length === 0) return 0;
  if (curve.length === 1 || x <= curve[0].x) return curve[0].value;
  if (x >= curve[curve.length - 1].x) return curve[curve.length - 1].value;
  for (let i = 0; i < curve.length - 1; i++) {
    const a = curve[i];
    const b = curve[i + 1];
    if (x >= a.x && x <= b.x) {
      if (b.x === a.x) return a.value;
      const f = (x - a.x) / (b.x - a.x);
      return a.value + (b.value - a.value) * f;
    }
  }
  return curve[curve.length - 1].value;
}

function clampNum(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

/** Edgy's moveDurationMs (deviceMaxVelocity == undefined/Infinity -> 350 base). */
function moveDurationMs(fromPos, toPos, velocity, maxVel) {
  const dist = Math.abs(toPos - fromPos);
  if (dist < 1) return 50;
  return Math.max(
    50,
    Math.round(
      (dist / 100) *
        (maxVel && isFinite(maxVel) ? (100 / maxVel) * 1000 : 350) *
        (100 / Math.max(1, velocity)),
    ),
  );
}

// Edgy's device profiles (the DEVICE_PROFILES list from the app bundle):
// physical speed limits applied to generated moves. maxVelocityPctPerS is
// the fastest the device can move — moves that would need more are slowed
// down; minVelocityPctPerS is the slowest it can sustain — slower moves are
// split into small steps with pauses between them so the timing survives.
const DEVICE_PROFILES = [
  { id: 'handy-v1', name: 'The Handy v1', maxVelocityPctPerS: 330, minVelocityPctPerS: 32, subdivisionRateHz: 5 },
  { id: 'handy-v2', name: 'The Handy v2', maxVelocityPctPerS: 550, minVelocityPctPerS: 25, subdivisionRateHz: 5 },
  { id: 'custom', name: 'Custom', maxVelocityPctPerS: 150, minVelocityPctPerS: 40, subdivisionRateHz: 5 },
];

/** Resolve a profile by id, falling back to 'Custom'. */
function profileById(id) {
  return DEVICE_PROFILES.find((p) => p.id === id) ?? DEVICE_PROFILES.find((p) => p.id === 'custom');
}

/** Edgy's clampMoveDuration: stretch a move's duration so it never demands
 * more than the device's max speed. Sub-1% moves are exempt. */
function clampMoveDuration(fromPos, toPos, durationMs, profile) {
  const dist = Math.abs(toPos - fromPos);
  if (dist < 1) return durationMs;
  return Math.round(Math.max((dist / profile.maxVelocityPctPerS) * 1000, durationMs));
}

/** Edgy's subdivideSlowMove: split a move slower than the device's min speed
 * into small steps, pausing (holdMs) between them to keep the intended
 * timing. The final step carries the move's original hold. */
function subdivideSlowMove(fromPos, move, profile) {
  const dist = Math.abs(move.targetPosition - fromPos);
  if (
    dist < 1 ||
    move.durationMs <= 0 ||
    profile.minVelocityPctPerS <= 0 ||
    dist / (move.durationMs / 1000) >= profile.minVelocityPctPerS
  ) {
    return [move];
  }
  const stepDur = (dist / profile.minVelocityPctPerS) * 1000;
  const n = Math.max(
    2,
    Math.ceil(move.durationMs / stepDur),
    Math.ceil((move.durationMs / 1000) * profile.subdivisionRateHz),
  );
  const step = dist / n;
  const stepDurMs = Math.round((step / profile.minVelocityPctPerS) * 1000);
  const rest = Math.max(0, move.durationMs - n * stepDurMs);
  const gaps = n - 1;
  const gap = gaps > 0 ? Math.round(rest / gaps) : 0;
  const dir = move.targetPosition > fromPos ? 1 : -1;
  const out = [];
  for (let r = 0; r < n; r++) {
    const last = r === n - 1;
    const target = last ? move.targetPosition : Math.round(fromPos + dir * step * (r + 1));
    out.push({ targetPosition: target, durationMs: stepDurMs, holdMs: last ? move.holdMs : gap });
  }
  return out;
}

/** Edgy's per-move device-profile pipeline: clamp the duration to the max
 * speed, then subdivide anything slower than the min speed. Runs for every
 * move. Subdivision steps are part of the same phase, so every (sub-)move
 * carries the gesture name:
 * a nameless sub-move would punch a gap in the gesture track and blank the
 * active-gesture highlight mid-gesture. */
function applyDeviceProfile(fromPos, move, profile) {
  const clamped = {
    ...move,
    durationMs: clampMoveDuration(fromPos, move.targetPosition, move.durationMs, profile),
  };
  const out = subdivideSlowMove(fromPos, clamped, profile);
  if (move.phaseName) for (const mv of out) mv.phaseName = move.phaseName;
  return out;
}

/** Edgy's randBetweenCurves: sample both curves at arousal x, then draw
 * uniformly between them per move (min + Math.random()·(max − min), no x/100
 * weighting). Matches Edgy module 97249 `f` (raw-verified). */
function randBetweenCurves(curve, maxCurve, x) {
  const a = sampleCurve(curve, x);
  if (!maxCurve) return a;
  const b = sampleCurve(maxCurve, x);
  return a + Math.random() * (b - a);
}

/** Edgy's pickGesture: weighted random pick from probability curves. */
function pickGesture(gestures, x) {
  if (!gestures || gestures.length === 0) return null;
  const weights = gestures.map((g) => Math.max(0, sampleCurve(g.probabilityCurve, x)));
  const total = weights.reduce((s, w) => s + w, 0);
  const roll = Math.random() * Math.max(total, 100);
  if (roll >= total) return null;
  let acc = 0;
  for (let i = 0; i < gestures.length; i++) {
    acc += weights[i];
    if (roll <= acc) return gestures[i];
  }
  return gestures[gestures.length - 1];
}

/** Edgy's frozen-gesture duration (the `h` generator): the max over the
 * gesture's `channelShapes` of velocity-scaled shape durations. Per shape:
 * `max(15, x-range)` when velDep ≠ none and velocity < 1, else the sum of
 * per-segment durations — `max(15, round(dx))` when velDep is 'none', else
 * `max(15, round(100 / max(1, velocity·ratio) · dx))`. Returns 0 when the
 * gesture has no usable channelShapes (callers then fall back to 150 ms). */
function shapeDuration(gesture, velocity) {
  if (!gesture) return 0;
  const shapes = gesture.channelShapes ? Object.values(gesture.channelShapes) : [];
  const velDep = gesture.velocityDep;
  let acc = 0;
  for (const shape of shapes) {
    if (!shape || shape.length < 2) continue;
    let d;
    if (velDep.mode !== 'none' && velocity < 1) {
      d = Math.max(15, shape[shape.length - 1].x - shape[0].x);
    } else {
      d = 0;
      for (let i = 1; i < shape.length; i++) {
        const dx = shape[i].x - shape[i - 1].x;
        d +=
          velDep.mode === 'none'
            ? Math.max(15, Math.round(dx))
            : Math.max(15, Math.round((100 / Math.max(1, velocity * velDep.ratio)) * dx));
      }
    }
    if (d > acc) acc = d;
  }
  return acc;
}

/** Edgy's buildShapeMoves (the `o` generator): trace a gesture shape curve. */
function buildShapeMoves(args) {
  const {
    shapeCurve,
    velDep,
    strokeZoneDep,
    strokeRangeDep,
    velocity,
    strokeMin,
    strokeMax,
    amplitude,
    startPos,
    deviceMaxVelocity,
    randomizeCenter = true,
  } = args;

  if (!shapeCurve || shapeCurve.length < 2) return [];

  // Near-zero velocity with velocity dependency: single frozen move.
  if (velDep.mode !== 'none' && velocity < 1) {
    return [
      {
        targetPosition: Math.round(startPos),
        durationMs: Math.max(15, shapeCurve[shapeCurve.length - 1].x - shapeCurve[0].x),
        holdMs: 0,
      },
    ];
  }

  let lo, hi;
  if (strokeZoneDep.mode === 'none') {
    lo = 0;
    hi = 100;
  } else {
    const mn = Math.min(strokeMin, strokeMax);
    const mx = Math.max(strokeMin, strokeMax);
    const mid = (mn + mx) / 2;
    const half = ((mx - mn) * strokeZoneDep.ratio) / 2;
    lo = clampNum(mid - half, 0, 100);
    hi = clampNum(mid + half, 0, 100);
  }
  const range = hi - lo;
  const halfW =
    (strokeRangeDep.mode === 'none'
      ? range
      : Math.min((amplitude / 100) * range * strokeRangeDep.ratio, range)) / 2;

  const zoneLo = lo + halfW;
  const zoneHi = hi - halfW;
  const k = randomizeCenter ? Math.random() : 0.5;
  const center = zoneLo >= zoneHi ? (zoneLo + zoneHi) / 2 : zoneLo + k * (zoneHi - zoneLo);
  const y = clampNum(center - halfW, 0, 100);
  const c = clampNum(center + halfW, 0, 100);

  const moves = [];
  let pos = startPos;

  let target = clampNum(Math.round(y + (shapeCurve[0].value / 100) * (c - y)), 0, 100);
  if (target !== Math.round(pos)) {
    let dur;
    if (velDep.mode === 'none') {
      dur = Math.max(15, Math.round(3 * Math.abs(target - pos)));
    } else {
      const v = Math.max(1, velocity * velDep.ratio);
      dur = Math.max(15, moveDurationMs(pos, target, v, deviceMaxVelocity));
    }
    moves.push({ targetPosition: target, durationMs: dur, holdMs: 0 });
    pos = target;
  }

  for (let i = 1; i < shapeCurve.length; i++) {
    const val = shapeCurve[i].value;
    const dx = shapeCurve[i].x - shapeCurve[i - 1].x;
    const tgt = clampNum(Math.round(y + (val / 100) * (c - y)), 0, 100);
    const dur =
      velDep.mode === 'none'
        ? Math.max(15, Math.round(dx))
        : Math.max(15, Math.round((100 / Math.max(1, velocity * velDep.ratio)) * dx));
    moves.push({ targetPosition: tgt, durationMs: dur, holdMs: 0 });
    pos = tgt;
  }

  return moves;
}

/** Edgy's baseStroke (the `g` generator): two-point oscillation around center. */
function baseStroke(strokeMin, strokeMax, amplitude, velocity, startPos, holdBase, maxVel, centerOverride) {
  const mn = Math.min(strokeMin, strokeMax);
  const mx = Math.max(strokeMin, strokeMax);
  const range = mx - mn;
  const halfW = Math.min((amplitude / 100) * range, range) / 2;
  const c0 = mn + halfW;
  const c1 = mx - halfW;
  const center =
    centerOverride !== undefined
      ? clampNum(centerOverride, c0, c1)
      : c0 >= c1
        ? (c0 + c1) / 2
        : c0 + Math.random() * (c1 - c0);
  const x = clampNum(Math.round(center - halfW), 0, 100);
  const y = clampNum(Math.round(center + halfW), 0, 100);
  const first = startPos <= center ? y : x;
  const second = first === y ? x : y;
  const d1 = moveDurationMs(startPos, first, velocity, maxVel);
  const hold = holdBase > 0 ? Math.round(holdBase) : 0;
  const d2 = moveDurationMs(first, second, velocity, maxVel);
  return {
    moves: [
      { targetPosition: first, durationMs: d1, holdMs: hold },
      { targetPosition: second, durationMs: d2, holdMs: hold },
    ],
    endPos: second,
    center,
  };
}

/**
 * Edgy's buildGestureMoves (the `x` generator).
 * Picks a gesture (probability-weighted / locked / forced) and produces moves.
 */
function buildGestureMoves(args) {
  const {
    gestures,
    curveX,
    velocity,
    strokeMin,
    strokeMax,
    amplitude,
    holdBase,
    currentPosition,
    deviceMaxVelocity,
    forcedGestureName,
    lockedGestureId,
  } = args;

  let gesture = null;
  if (forcedGestureName === '__base__') {
    gesture = null;
  } else if (lockedGestureId && gestures.length > 0) {
    const locked = gestures.find((g) => g.id === lockedGestureId) ?? null;
    gesture =
      locked && sampleCurve(locked.probabilityCurve, curveX) > 0
        ? locked
        : pickGesture(gestures, curveX);
  } else if (forcedGestureName && gestures.length > 0) {
    gesture = gestures.find((g) => g.name === forcedGestureName) ?? pickGesture(gestures, curveX);
  } else if (gestures.length > 0) {
    gesture = pickGesture(gestures, curveX);
  }

  const moves = [];
  let repeatCount = 0;

  if (gesture && gesture.strokeMode === 'frozen') {
    repeatCount =
      gesture.repeatMin + Math.floor(Math.random() * (gesture.repeatMax - gesture.repeatMin + 1));
    const dur = shapeDuration(gesture, velocity);
    const total = dur > 0 ? dur * repeatCount : 150;
    moves.push({ targetPosition: Math.round(currentPosition), durationMs: total, holdMs: 0 });
  } else if (gesture && gesture.shapeCurve && gesture.shapeCurve.length >= 2) {
    repeatCount =
      gesture.repeatMin + Math.floor(Math.random() * (gesture.repeatMax - gesture.repeatMin + 1));
    let pos = currentPosition;
    for (let i = 0; i < repeatCount; i++) {
      const shapeMoves = buildShapeMoves({
        shapeCurve: gesture.shapeCurve,
        velDep: gesture.velocityDep,
        strokeZoneDep: gesture.strokeZoneDep ?? { mode: 'ratio', ratio: 1 },
        strokeRangeDep: gesture.strokeRangeDep,
        velocity,
        strokeMin,
        strokeMax,
        amplitude,
        startPos: pos,
        deviceMaxVelocity,
        randomizeCenter: gesture.randomizeCenter ?? true,
      });
      moves.push(...shapeMoves);
      if (shapeMoves.length > 0) pos = shapeMoves[shapeMoves.length - 1].targetPosition;
    }
  }

  // No usable gesture moves.
  if (moves.length === 0 && velocity < 1) {
    moves.push({ targetPosition: Math.round(currentPosition), durationMs: 150, holdMs: 0 });
  }
  if (moves.length === 0) {
    // Fallback: 2-4 base strokes with a slowly drifting center.
    const mn = Math.min(strokeMin, strokeMax);
    const mx = Math.max(strokeMin, strokeMax);
    const range = mx - mn;
    const amp = Math.min((amplitude / 100) * range, range);
    const count = 2 + Math.floor(3 * Math.random());
    let pos = currentPosition;
    let center = clampNum(pos, mn + amp / 2, mx - amp / 2);
    for (let i = 0; i < count; i++) {
      center += (Math.random() - 0.5) * 2 * (amp * (0.3 + (velocity / 100) * 0.7));
      const r = baseStroke(strokeMin, strokeMax, amplitude, velocity, pos, holdBase, deviceMaxVelocity, center);
      moves.push(...r.moves);
      pos = r.endPos;
      center = r.center;
    }
  }

  return {
    moves,
    gestureName: gesture ? gesture.name : null,
    gestureId: gesture ? gesture.id : null,
    repeatCount,
  };
}

// --- channel flattening / migration (recreated from Edgy's preset module) ---

/** flattenLinear: v2 channel -> flat curve fields the engine consumes. */
function flattenLinear(channel) {
  const edging = channel.edging;
  const org = channel.orgasm && channel.orgasm.type === 'linear' ? channel.orgasm : undefined;
  return {
    velocityCurve: edging.velocity.min,
    velocityMaxCurve: edging.velocity.max,
    strokeMinCurve: edging.strokeMin,
    strokeMaxCurve: edging.strokeMax,
    amplitudeCurve: edging.amplitude.min,
    amplitudeMaxCurve: edging.amplitude.max,
    holdCurve: edging.hold.min,
    holdMaxCurve: edging.hold.max,
    orgasmVelocityCurve: org ? org.velocity.min : undefined,
    orgasmVelocityMaxCurve: org ? org.velocity.max : undefined,
    orgasmStrokeMinCurve: org ? org.strokeMin : undefined,
    orgasmStrokeMaxCurve: org ? org.strokeMax : undefined,
    orgasmAmplitudeCurve: org ? org.amplitude.min : undefined,
    orgasmAmplitudeMaxCurve: org ? org.amplitude.max : undefined,
    orgasmHoldCurve: org ? org.hold.min : undefined,
    orgasmHoldMaxCurve: org ? org.hold.max : undefined,
  };
}

function strokeChannelOf(behavior) {
  return behavior.channels.find((c) => c.id === 'stroke') ?? behavior.channels[0];
}

function flattenStroke(behavior) {
  return flattenLinear(strokeChannelOf(behavior));
}

const CONSUMED_V1_KEYS = new Set([
  'velocityCurve',
  'velocityMaxCurve',
  'strokeMinCurve',
  'strokeMaxCurve',
  'amplitudeCurve',
  'amplitudeMaxCurve',
  'holdCurve',
  'holdMaxCurve',
  'orgasmVelocityCurve',
  'orgasmVelocityMaxCurve',
  'orgasmStrokeMinCurve',
  'orgasmStrokeMaxCurve',
  'orgasmAmplitudeCurve',
  'orgasmAmplitudeMaxCurve',
  'orgasmHoldCurve',
  'orgasmHoldMaxCurve',
]);

/** migrateBehaviorToChannels: v1 flat behavior -> v2 channel form. */
function migrateBehaviorToChannels(b) {
  if (Array.isArray(b.channels) && b.channels.length > 0) return b;
  const defVelocity = () => [
    { x: 0, value: 80 },
    { x: 100, value: 5 },
  ];
  const defStrokeMin = () => [
    { x: 0, value: 0 },
    { x: 100, value: 0 },
  ];
  const defStrokeMax = () => [
    { x: 0, value: 100 },
    { x: 100, value: 50 },
  ];
  const defAmplitude = () => [
    { x: 0, value: 100 },
    { x: 100, value: 5 },
  ];
  const defHold = () => [
    { x: 0, value: 0 },
    { x: 50, value: 0 },
    { x: 100, value: 2000 },
  ];
  const clone = (c) => c.map((p) => ({ ...p }));

  const edging = {
    type: 'linear',
    velocity: { min: b.velocityCurve ?? defVelocity(), max: b.velocityMaxCurve },
    strokeMin: b.strokeMinCurve ?? defStrokeMin(),
    strokeMax: b.strokeMaxCurve ?? defStrokeMax(),
    amplitude: { min: b.amplitudeCurve ?? defAmplitude(), max: b.amplitudeMaxCurve },
    hold: { min: b.holdCurve ?? defHold(), max: b.holdMaxCurve },
  };
  const orgasm = b.orgasmVelocityCurve
    ? {
        type: 'linear',
        velocity: { min: b.orgasmVelocityCurve, max: b.orgasmVelocityMaxCurve },
        strokeMin: b.orgasmStrokeMinCurve ?? clone(b.strokeMinCurve ?? defStrokeMin()),
        strokeMax: b.orgasmStrokeMaxCurve ?? clone(b.strokeMaxCurve ?? defStrokeMax()),
        amplitude: {
          min: b.orgasmAmplitudeCurve ?? clone(b.amplitudeCurve ?? defAmplitude()),
          max: b.orgasmAmplitudeMaxCurve,
        },
        hold: { min: b.orgasmHoldCurve ?? clone(b.holdCurve ?? defHold()), max: b.orgasmHoldMaxCurve },
      }
    : undefined;

  const rest = {};
  for (const [k, v] of Object.entries(b)) {
    if (!CONSUMED_V1_KEYS.has(k) && k !== 'channels') rest[k] = v;
  }
  return {
    ...rest,
    channels: [{ id: 'stroke', label: 'Stroke', type: 'linear', edging, orgasm }],
  };
}

/** resolveGestureRefs: expand gestureIds/orgasmGestureIds against a gesture pool. */
function resolveGestureRefs(b, pool) {
  if (!b.gestureIds && !b.orgasmGestureIds) return b;
  const collect = (ids, inline) => {
    const fromIds = (ids ?? [])
      .map((id) => pool.find((g) => g.id === id))
      .filter((g) => g != null);
    const seen = new Set();
    const out = [];
    for (const g of [...fromIds, ...(inline ?? [])]) {
      if (!seen.has(g.id)) {
        seen.add(g.id);
        out.push(g);
      }
    }
    return out;
  };
  return {
    ...b,
    gestures: collect(b.gestureIds, b.gestures),
    orgasmGestures: collect(b.orgasmGestureIds, b.orgasmGestures),
  };
}

/** resolveOrgasmDuration (recreated): random duration for "range" mode. */
function resolveOrgasmDuration(preset) {
  const { orgasmEndMode, orgasmDuration, orgasmDurationMin, orgasmDurationMax } = preset;
  if (orgasmEndMode === 'range' && orgasmDurationMin != null && orgasmDurationMax != null) {
    const lo = Math.max(0, Math.min(orgasmDurationMin, orgasmDurationMax));
    return lo + Math.random() * (Math.max(0, Math.max(orgasmDurationMin, orgasmDurationMax)) - lo);
  }
  return orgasmEndMode === 'const' && orgasmDurationMin != null
    ? orgasmDurationMin
    : orgasmDuration ?? 30000;
}

/** popQueue (recreated): shift the next queued move out of state. */
function popQueue(state) {
  const queue = state.moveQueue ?? [];
  if (queue.length === 0) return null;
  const [move, ...rest] = queue;
  return {
    move,
    nextState: { ...state, currentPosition: move.targetPosition, moveQueue: rest },
  };
}

/**
 * Edgy's bakeOrgasmMoves (the `M` generator): pre-bake the whole orgasm
 * pattern — active phase driven by the orgasm curves over `durationMs`,
 * then a "tail" phase at x=100 (full intensity) up to a cap.
 */
function bakeOrgasmMoves(flat, gestures, durationMs, startPosition, deviceMaxVelocity, startElapsedMs = 0, forcedGestureName, tailCapMs = 60000) {
  if (!flat.orgasmVelocityCurve) return [];
  const moves = [];
  let elapsed = 0;
  let pos = startPosition;
  const cap = Math.max(0, durationMs - startElapsedMs) + tailCapMs;
  let phase = startElapsedMs >= durationMs ? 'tail' : 'active';

  while (elapsed < cap) {
    const tAbs = startElapsedMs + elapsed;
    if (phase === 'active' && tAbs >= durationMs) phase = 'tail';
    const x = phase === 'tail' ? 100 : (tAbs / durationMs) * 100;

    const vel = randBetweenCurves(flat.orgasmVelocityCurve, flat.orgasmVelocityMaxCurve, x);
    const sMin = sampleCurve(flat.orgasmStrokeMinCurve ?? flat.strokeMinCurve, x);
    const sMax = sampleCurve(flat.orgasmStrokeMaxCurve ?? flat.strokeMaxCurve, x);
    const amp = randBetweenCurves(flat.orgasmAmplitudeCurve ?? flat.amplitudeCurve, flat.orgasmAmplitudeMaxCurve, x);
    const hold = randBetweenCurves(flat.orgasmHoldCurve ?? flat.holdCurve, flat.orgasmHoldMaxCurve, x);

    let gesture = null;
    if (phase === 'active') {
      gesture =
        elapsed === 0 && forcedGestureName
          ? gestures.find((g) => g.name === forcedGestureName) ?? null
          : pickGesture(gestures, x);
    }

    if (gesture && gesture.strokeMode === 'frozen') {
      const dur0 = shapeDuration(gesture, vel);
      const dur = dur0 > 0 ? dur0 : 150;
      if (startElapsedMs + elapsed + dur > durationMs) {
        phase = 'tail';
      } else {
        moves.push({ targetPosition: Math.round(pos), durationMs: dur, holdMs: 0, phaseName: gesture.name });
        elapsed += dur;
      }
    } else if (gesture && gesture.shapeCurve && gesture.shapeCurve.length >= 2) {
      for (const mv of buildShapeMoves({
        shapeCurve: gesture.shapeCurve,
        velDep: gesture.velocityDep,
        strokeZoneDep: gesture.strokeZoneDep ?? { mode: 'ratio', ratio: 1 },
        strokeRangeDep: gesture.strokeRangeDep,
        velocity: vel,
        strokeMin: sMin,
        strokeMax: sMax,
        amplitude: amp,
        startPos: pos,
        deviceMaxVelocity,
        randomizeCenter: gesture.randomizeCenter ?? true,
      })) {
        if (startElapsedMs + elapsed + mv.durationMs + mv.holdMs > durationMs) {
          phase = 'tail';
          break;
        }
        moves.push({ ...mv, phaseName: gesture.name });
        elapsed += mv.durationMs + mv.holdMs;
        pos = mv.targetPosition;
      }
    } else {
      for (const mv of baseStroke(sMin, sMax, amp, vel, pos, hold, deviceMaxVelocity).moves) {
        moves.push({ ...mv, phaseName: 'Base' });
        elapsed += mv.durationMs + mv.holdMs;
        pos = mv.targetPosition;
        if (elapsed >= cap) break;
      }
    }
  }

  return moves;
}

/** bakeOrgasmFromBehavior (recreated `k`): flatten + bake from a preset. */
function bakeOrgasmFromBehavior(behavior, durationMs, startPosition, deviceMaxVelocity, startElapsedMs = 0, forcedGestureName, tailCapMs = 60000) {
  const flat = flattenStroke(behavior);
  return bakeOrgasmMoves(
    flat,
    behavior.orgasmGestures ?? [],
    durationMs,
    startPosition,
    deviceMaxVelocity,
    startElapsedMs,
    forcedGestureName,
    tailCapMs,
  );
}

// ---------------------------------------------------------------------------
// Behavior pattern (the solo "nextMove" driver, recreated from Edgy's T factory)
// ---------------------------------------------------------------------------

function createBehaviorPattern(behavior) {
  const flat = flattenStroke(behavior);
  const gestures = behavior.gestures ?? [];
  const name = behavior.name ?? 'Behavior';
  return {
    initState() {
      return { currentPosition: 50, moveQueue: [], phaseName: name };
    },
    nextMove(state, arousal, params) {
      const popped = popQueue(state);
      if (popped) {
        return {
          ...popped,
          phaseName: popped.move.phaseName ?? state.phaseName ?? name,
        };
      }

      const C = arousal;
      const vel = randBetweenCurves(flat.velocityCurve, flat.velocityMaxCurve, C);
      const sMin = sampleCurve(flat.strokeMinCurve, C);
      const sMax = sampleCurve(flat.strokeMaxCurve, C);
      const amp = randBetweenCurves(flat.amplitudeCurve, flat.amplitudeMaxCurve, C);
      const hold = randBetweenCurves(flat.holdCurve, flat.holdMaxCurve, C);

      const lockId = state._gestureLockId;
      const lockRem = state._gestureLockRemaining ?? 0;

      const res = buildGestureMoves({
        gestures,
        curveX: C,
        velocity: vel,
        strokeMin: sMin,
        strokeMax: sMax,
        amplitude: amp,
        holdBase: hold,
        currentPosition: state.currentPosition,
        deviceMaxVelocity: params.deviceMaxVelocity,
        lockedGestureId: lockRem > 0 ? lockId : undefined,
      });

      let move = res.moves[0];
      if (!move) {
        move = { targetPosition: Math.round(state.currentPosition), durationMs: 150, holdMs: 0 };
      }
      // Tag queued moves with the gesture that produced them so the UI can
      // show which gesture is active when they play.
      const queue = res.moves.slice(1).map((m) => ({ ...m, phaseName: res.gestureName ?? name }));

      // Gesture lock bookkeeping (solo variant). Matches Edgy's raw code:
      // when a gesture was picked, the lock is rebuilt from scratch — either
      // the same id with one less remaining, or a fresh span — and a Base pick
      // clears the lock entirely.
      let nextLockId;
      let nextLockRem = 0;
      if (res.gestureId) {
        if (lockId === res.gestureId && lockRem > 0) {
          nextLockId = lockId;
          nextLockRem = lockRem - 1;
        } else {
          const g = gestures.find((x) => x.id === res.gestureId);
          if (g) {
            const t0 = g.durationMin ?? 1;
            const span =
              t0 + Math.floor(Math.random() * ((g.durationMax ?? 1) - t0 + 1));
            nextLockId = res.gestureId;
            nextLockRem = span - 1;
          }
        }
      }

      return {
        move,
        phaseName: res.gestureName ?? name,
        nextState: {
          ...state,
          currentPosition: move.targetPosition,
          moveQueue: queue,
          phaseName: res.gestureName ?? name,
          _gestureLockId: nextLockId,
          _gestureLockRemaining: nextLockRem,
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Compilation: Edgy moves -> scheduler points -> PlayHound actions
// ---------------------------------------------------------------------------

/** Turn a list of Edgy moves into scheduler points {t, pos} (generate() recreation).
 * Also records gesture marks {at, name} (move start time -> phase name). */
function movesToPoints(moves, startT, endTime) {
  const pts = [];
  const marks = [];
  let t = startT;
  for (const m of moves) {
    if (endTime != null && t + m.durationMs + m.holdMs > endTime) break;
    marks.push({ at: t, name: m.phaseName ?? null });
    const r = t + m.durationMs;
    const last = pts.length > 0 ? pts[pts.length - 1] : null;
    if (!(last && last.pos === m.targetPosition && last.t === r)) {
      pts.push({ t: r, pos: m.targetPosition });
    }
    t = r;
    if (m.holdMs > 0) {
      const r2 = t + m.holdMs;
      pts.push({ t: r2, pos: m.targetPosition });
      t = r2;
    }
  }
  return { points: pts, endT: t, marks };
}

/** Remove plateau points (scheduler's final smoothing pass). */
function smoothPoints(pts) {
  if (pts.length <= 2) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    if (pts[i].pos !== pts[i - 1].pos || pts[i].pos !== pts[i + 1].pos) out.push(pts[i]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

/**
 * Compile a behavior into a looping action track:
 *   { at: ms from now, pos: 0-100 }[]
 * Generates `durationMs` of Edgy-style movement, then (optionally) extends
 * until the pattern ends near where it started so the loop seam is smooth.
 */
function compileBehavior(behavior, arousal, durationMs, deviceProfile) {
  const pattern = createBehaviorPattern(behavior);
  // Edgy feeds the profile's max speed into the move generator; every move
  // also goes through the clamp/subdivide pipeline (applyDeviceProfile).
  const params = { deviceMaxVelocity: deviceProfile ? deviceProfile.maxVelocityPctPerS : undefined };
  let state = pattern.initState();
  let t = 0;
  const pts = [];
  const marks = [];
  let guard = 0;
  // Position at the start of the move being processed — Edgy tracks this to
  // compute each move's speed for the device-profile pipeline. The generator
  // starts at 50, matching pattern.initState().
  let prevPos = state.currentPosition;

  while (t < durationMs && guard++ < 100000) {
    state._batchStartMs = t;
    const { move, nextState, phaseName } = pattern.nextMove(state, arousal, params);
    delete nextState.forcedGestureName;
    move.phaseName = phaseName;
    const { points, endT, marks: m } = movesToPoints(
      applyDeviceProfile(prevPos, move, deviceProfile ?? DEVICE_PROFILES[0]),
      t,
    );
    pts.push(...points);
    marks.push(...m);
    t = endT;
    prevPos = move.targetPosition;
    state = nextState;
  }

  // Loop seam: keep generating until we end near the first position.
  const firstPos = pts.length > 0 ? pts[0].pos : 50;
  let seamGuard = 0;
  while (
    pts.length > 0 &&
    Math.abs(pts[pts.length - 1].pos - firstPos) > 8 &&
    t < durationMs + 30000 &&
    seamGuard++ < 400
  ) {
    state._batchStartMs = t;
    const { move, nextState, phaseName } = pattern.nextMove(state, arousal, params);
    move.phaseName = phaseName;
    const { points, endT, marks: m } = movesToPoints(
      applyDeviceProfile(prevPos, move, deviceProfile ?? DEVICE_PROFILES[0]),
      t,
    );
    pts.push(...points);
    marks.push(...m);
    t = endT;
    prevPos = move.targetPosition;
    state = nextState;
  }
  if (pts.length > 0 && Math.abs(pts[pts.length - 1].pos - firstPos) > 8) {
    // Fallback: explicit transition back to the start position.
    const flat = flattenStroke(behavior);
    const vel = randBetweenCurves(flat.velocityCurve, flat.velocityMaxCurve, arousal);
    // Route through the same device-profile pipeline as every other move so
    // the transition respects max/min speed limits like the rest of the loop.
    const seamMoves = applyDeviceProfile(
      pts[pts.length - 1].pos,
      { targetPosition: firstPos, durationMs: moveDurationMs(
        pts[pts.length - 1].pos,
        firstPos,
        Math.max(10, vel),
        deviceProfile ? deviceProfile.maxVelocityPctPerS : undefined,
      ), holdMs: 0 },
      deviceProfile ?? DEVICE_PROFILES[0],
    );
    const { points, endT } = movesToPoints(seamMoves, t);
    pts.push(...points);
    t = endT;
  }

  const smoothed = smoothPoints(pts);
  return {
    actions: smoothed.map((p) => ({ at: p.t, pos: p.pos })),
    gestures: marks, // {at: ms from play start, name: gesture/phase}
  };
}

/**
 * Compile an orgasm preset into a one-shot action track.
 * `startPosition` is where the pattern is baked from — Edgy bakes the finish
 * from the device's live cursor position (lastPosition), not a fixed 50, so
 * the sequence continues from wherever the stroke actually is. Pass the live
 * position; it defaults to 50 only as a last-resort fallback.
 * Returns { actions, durationMs, totalMs, gestures } or null when the preset
 * has no orgasm curves.
 */
function compileOrgasm(behavior, tailCapMs = 60000, deviceProfile, startPosition = 50) {
  const durationMs = resolveOrgasmDuration(behavior);
  const flat = flattenStroke(behavior);
  if (!flat.orgasmVelocityCurve) return null;
  const moves = bakeOrgasmFromBehavior(
    behavior,
    durationMs,
    startPosition, // bake from where the device actually is (Edgy: lastPosition)
    deviceProfile ? deviceProfile.maxVelocityPctPerS : undefined, // deviceMaxVelocity
    0,
    undefined,
    tailCapMs,
  );
  // Device profile, same pipeline as the looping behavior: clamp every move
  // to the max speed, then subdivide anything slower than the min speed.
  let pos = startPosition;
  const processed = [];
  for (const mv of moves) {
    processed.push(...applyDeviceProfile(pos, mv, deviceProfile ?? DEVICE_PROFILES[0]));
    pos = mv.targetPosition;
  }
  const { points, endT, marks } = movesToPoints(processed, 0, durationMs + tailCapMs);
  if (points.length === 0) return null;
  const smoothed = smoothPoints(points);
  return {
    actions: smoothed.map((p) => ({ at: p.t, pos: p.pos })),
    gestures: marks,
    durationMs,
    totalMs: endT,
  };
}

/**
 * Compile just the finish TAIL — base strokes on the orgasm curves at full
 * intensity (x = 100), the same moves Edgy keeps generating live after its
 * baked moves run out — starting from `startPosition`, for `tailMs` worth of
 * motion. Used to continue a non-ruin finish past its baked track so it runs
 * until the user stops it. Passing startElapsedMs = durationMs makes
 * bakeOrgasmMoves skip the active (climax) phase and bake tail-phase moves
 * only (no gestures, x pinned at 100).
 * Returns { actions, totalMs } or null when the preset has no orgasm curves.
 */
function compileOrgasmTailOnly(behavior, startPosition, deviceProfile, tailMs) {
  const durationMs = resolveOrgasmDuration(behavior);
  const flat = flattenStroke(behavior);
  if (!flat.orgasmVelocityCurve) return null;
  const moves = bakeOrgasmFromBehavior(
    behavior,
    durationMs,
    startPosition,
    deviceProfile ? deviceProfile.maxVelocityPctPerS : undefined, // deviceMaxVelocity
    durationMs, // startElapsedMs: begin in the tail phase (x = 100)
    undefined,
    tailMs,
  );
  // Device profile, same pipeline as compileOrgasm: clamp to max speed, then
  // subdivide anything slower than the min speed.
  let pos = startPosition;
  const processed = [];
  for (const mv of moves) {
    processed.push(...applyDeviceProfile(pos, mv, deviceProfile ?? DEVICE_PROFILES[0]));
    pos = mv.targetPosition;
  }
  const { points, endT } = movesToPoints(processed, 0, tailMs);
  if (points.length === 0) return null;
  return {
    actions: smoothPoints(points).map((p) => ({ at: p.t, pos: p.pos })),
    totalMs: endT,
  };
}

// ---------------------------------------------------------------------------
// Ruin — a synthetic finish mode that can replace the selected preset when
// the Ruin toggle's chance roll succeeds. It climbs to the very top
// (position 100) in about a second, holds there for ~6.5 minutes, then ends
// like any other finish mode: the track simply plays out and the session
// tears down. Implemented as a preset whose orgasm curves the existing
// compileOrgasm pipeline bakes: flat stroke range pinned at 100 with zero
// amplitude (no oscillation), a constant climb velocity tuned for a ~1s
// climb, and a 90s hold applied on arrival at the top — the bake repeats it
// until the durationMs + tailCapMs cap (~6.5 min total) is reached.
// ---------------------------------------------------------------------------

const RUIN_HOLD_MS = 90000;
const RUIN_CLIMB_MS = 1000; // target duration for the 50→100 climb

function ruinPreset(deviceProfile) {
  const flat = (v) => [
    { x: 0, value: v },
    { x: 100, value: v },
  ];
  // Climb velocity tuned so the 50→100 climb takes ~RUIN_CLIMB_MS on the
  // active device profile. moveDurationMs over that distance is
  // 0.5 × base × (100 / vel), where base is 350 (unbounded speed) or
  // (100 / maxVelocityPctPerS) × 1000; solving 50 × base / vel =
  // RUIN_CLIMB_MS for vel gives the value below.
  const base =
    deviceProfile && isFinite(deviceProfile.maxVelocityPctPerS)
      ? (100 / deviceProfile.maxVelocityPctPerS) * 1000
      : 350;
  const climbVel = (base * 50) / RUIN_CLIMB_MS;
  return {
    id: 'ruin',
    name: 'Ruin',
    source: 'builtin',
    behavior: {
      id: 'ruin',
      name: 'Ruin',
      // Active-phase length; the repeated 90s holds plus the tail headroom
      // all fit inside durationMs + tailCapMs (movesToPoints trims at that
      // bound), giving the ~6.5-minute hold.
      orgasmDuration: RUIN_HOLD_MS,
      channels: [
        {
          id: 'stroke',
          label: 'Stroke',
          type: 'linear',
          edging: {
            type: 'linear',
            velocity: { min: flat(50), max: flat(50) },
            strokeMin: flat(100),
            strokeMax: flat(100),
            amplitude: { min: flat(0) },
            hold: { min: flat(0) },
          },
          orgasm: {
            type: 'linear',
            velocity: { min: flat(climbVel), max: flat(climbVel) },
            strokeMin: flat(100),
            strokeMax: flat(100),
            amplitude: { min: flat(0) },
            hold: { min: flat(RUIN_HOLD_MS) },
          },
        },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

const LOOP_MS = 5 * 60 * 1000; // generated behavior loop length
// Finish-mode tail length. Edgy bakes 5 minutes of tail past the climax (its
// `3e5` cap) and then keeps generating live until the user cancels — a
// non-ruin finish never auto-ends. The plugin bakes the same 5 minutes up
// front and, once a segment plays out, re-bakes the tail from the device's
// current position (see continueOrgasmTail) so it likewise runs until stopped.
const ORGASM_TAIL_MS = 5 * 60 * 1000;

// The rail button's icon: "The Edgy" — an arc with a dot at its tip, drawn in
// currentColor like playhound's own sidebar icons, so the theme's icon color
// applies. No width/height so the host sizes it (32×32 viewBox).
const ICON = '<svg viewBox="0 0 32 32" fill="none" aria-label="The Edgy"><path d="M 7.51 24.49 A 12 12 0 1 1 24.49 24.49" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/><path d="M 7.51 24.49 A 12 12 0 1 1 26.78 22.37" stroke="currentColor" stroke-width="3.5" stroke-linecap="round"/><circle cx="26.78" cy="22.37" r="3.3" fill="currentColor"/></svg>';

export default function activate(ctx) {
  // ----- preset catalog -----
  const behaviors = []; // {id, name, icon, source, behavior}
  const orgasms = [];

  // The name doubles as the id — no positional ids (those collided after
  // restores + re-imports and silently hijacked id-based selections). An
  // import whose name matches an existing entry overwrites it in place.
  function addPreset(list, item, source) {
    const b = migrateBehaviorToChannels(item);
    const name = b.name ?? b.id ?? 'Untitled';
    const entry = { id: name, name, icon: b.icon ?? '✨', source, behavior: b };
    const existing = list.findIndex((p) => p.name === name);
    if (existing >= 0) list[existing] = entry;
    else list.push(entry);
    return entry;
  }

  // Imported presets are restored from ctx.storage asynchronously after the
  // UI is built (see restorePersisted() near the bottom) — storage.get()
  // returns a Promise, so it can't be read synchronously here.

  // ----- playback state -----
  // All motion goes straight to the device through ctx.motion.direct(): one
  // loop is compiled at a time (compileBehavior / compileOrgasm) and handed
  // over as { at, pos } points via d.play(). Arousal (or behavior /
  // device-profile) changes regenerate the loop and swap the points in with
  // play() (the old pattern is replaced, crossfaded onto the new one); when a
  // behavior loop plays out, the next one is freshly compiled the same way.
  let direct = null; // current ctx.motion.direct() handle
  let mode = null; // 'behavior' | 'orgasm' | null
  let phaseMs = 0; // phase position in the current track when last set
  let phaseBaseTs = 0; // performance.now() when phaseMs was last set
  let curActions = null; // actions the current session is following (for crossfade anchors)
  // Finish-mode continuation: the behavior of the finish currently playing (so
  // its tail can be re-baked when a segment plays out) and whether it's the
  // Ruin preset. Ruin holds then tears down; any other finish continues its
  // tail until the user stops it (see continueOrgasmTail).
  let orgasmBehavior = null;
  let orgasmIsRuin = false;
  // Playback generation: bumped on every session swap or teardown. Play
  // results ('done' / 'replaced' / 'stopped' / 'released') from a superseded
  // cycle check it and do nothing when stale — otherwise a loop regeneration's
  // result would wipe the UI state of the cycle that replaced it.
  let directGen = 0;
  // Selections are tracked by preset id (not list index), so list reorders,
  // inserts (import) or removals (delete) can't silently change what is selected.
  let behaviorSelId = null;
  let orgasmSelId = null;
  // When locked, changing the behavior does not switch the orgasm mode.
  // Persisted between sessions (see restorePersisted()).
  let ogLocked = false;

  function getArousal() {
    return clampNum(Number(arousalSlider.value) || 0, 0, 100);
  }

  // ----- phase bookkeeping and direct-motion sessions -----
  // We no longer feed PlayHound a clock (motion.direct plays the points
  // itself), but we still track where in the compiled track we are: phaseMs
  // advances in real time while playing and freezes while paused. It's what
  // regeneration (keepPhase), pause/resume and the gesture highlight read.
  function clockPhase() {
    return paused ? phaseMs : phaseMs + (performance.now() - phaseBaseTs);
  }

  // Rebase a track that starts mid-loop onto "ms from now": drop the points
  // already in the past and shift the rest so `startPhase` lands at 0. The
  // stroke then glides from wherever it is onto the first remaining point.
  function rebaseFrom(actions, startPhase) {
    if (!startPhase) return actions;
    const out = [];
    for (const a of actions) {
      if (a.at >= startPhase - 0.001) out.push({ at: a.at - startPhase, pos: a.pos });
    }
    return out;
  }

  // Acquire (or reuse) the motion.direct() handle. Must be called straight
  // from a user handler (Start / Finish / dropdown): when the stroke
  // is held — after a Motion-panel Stop, a panic, or another plugin taking
  // the Manual source — playhound asks the user Allow/Not right there, and
  // that only works while the click or key is being handled. Returns null
  // when the stroke can't be had.
  function ensureDirect() {
    if (direct) return direct;
    try {
      direct = ctx.motion.direct();
    } catch (e) {
      direct = null;
    }
    return direct;
  }

  // Hand a compiled track to the device as a fresh direct-motion session,
  // replacing whatever was playing (the old play() result resolves
  // 'replaced' and is ignored via the generation check). opts: { kind,
  // actions (ms-from-now points), startPhaseMs, track (pre-rebase actions,
  // kept for crossfade anchors) }. Returns 'ok' or 'failed'.
  function beginDirect(opts) {
    const gen = ++directGen;
    const d = ensureDirect();
    if (!d) {
      return 'failed';
    }
    if (opts.track) curActions = opts.track;
    phaseMs = opts.startPhaseMs || 0;
    phaseBaseTs = performance.now();
    try {
      const p = d.play(opts.actions, { loop: false });
      Promise.resolve(p).then(
        (reason) => handleDirectResult(gen, reason, opts.kind),
        () => { /* play() rejected: see below */ },
      );
    } catch (err) {
      direct = null; // handle is stale; re-acquire next time
      return 'failed';
    }
    return 'ok';
  }

  // One play()/move() result for the session of generation `gen`.
  function handleDirectResult(gen, reason, kind) {
    if (gen !== directGen) return; // superseded by our own swap / stop
    if (reason === 'done') {
      if (kind === 'behavior') {
        // The loop played out: compile a fresh one (new random gesture
        // picks) and crossfade onto it from wherever the device is.
        startBehaviorLoop({ seam: true });
      } else if (kind === 'orgasm') {
        // A finish segment played out. Ruin tears down as before; any other
        // finish re-bakes its tail from the device's position and keeps going,
        // so it continues until the user stops it (as Edgy's does).
        if (orgasmIsRuin) stopPlayback();
        else continueOrgasmTail();
      }
      return;
    }
    if (reason === 'stopped' && paused) {
      // our own pause stop; resume re-plays
      return;
    }
    // 'released' (panic, Motion-panel Stop, another source took over),
    // 'replaced' (another move/play took the stroke) or 'stopped' outside a
    // pause: an external stop — the session ended underneath us, so stop at
    // once and never glide the stroke back (only our own Stop button glides).
    direct = null;
    forcedStop = true;
    stopPlayback(`Motion stopped (${reason}).`);
  }

  // Re-bake the finish tail (base strokes on the orgasm curves at full
  // intensity) from the device's current position and keep playing it, so a
  // non-ruin finish continues until the user stops it instead of ending when
  // the baked track runs out. Every segment is compiled fresh from wherever
  // the device is, so the motion stays continuous and never repeats.
  function continueOrgasmTail() {
    if (!orgasmBehavior) {
      stopPlayback();
      return;
    }
    // The live read comes back in scaled (command) space; convert it to
    // pattern space so the tail bakes around where the stroke actually is
    // and re-scales onto the same spot (see toPatternPos). The 50 fallback
    // is a pattern-space default, not a read, so it passes through as-is.
    const livePos = devicePosNow();
    const startPos = livePos != null ? toPatternPos(livePos) : 50;
    let compiled;
    try {
      compiled = compileOrgasmTailOnly(orgasmBehavior, startPos, deviceProfile, ORGASM_TAIL_MS);
    } catch (e) {
      stopPlayback();
      return;
    }
    if (!compiled || !compiled.actions || compiled.actions.length === 0) {
      stopPlayback();
      return;
    }
    // Scale into the limited stroke range (Range slider), as the finish's
    // baked track and the behavior loops are.
    compiled.actions = scaleActions(compiled.actions);
    // The tail is base strokes only — no gestures — so drop the one-shot's
    // gesture track and stop its highlight timer (the gesture list stays
    // un-highlighted during a finish regardless, but there's no point ticking).
    clearGestureTrack();
    const res = beginDirect({ kind: 'orgasm', actions: compiled.actions, startPhaseMs: 0 });
    if (res === 'failed' && mode === 'orgasm') stopPlayback();
  }

  // ----- regeneration crossfade -----
  // When a running loop is swapped out (arousal / device-profile change),
  // the new script doesn't snap onto the motion: a short blend segment is
  // baked into it, easing from wherever the device actually is onto the new
  // trajectory. The anchor is the live device position when readable (it may
  // have drifted from where the old script thinks it is), falling back to
  // the old script's position at the swap phase.
  const BLEND_MS = 1200;
  const BLEND_STEP_MS = 40;
  // On a plugin-initiated stop the stroke slides from wherever it is to the
  // user's saved rest position over this many milliseconds, instead of the
  // device being dropped wherever the phase happened to be.
  const REST_GLIDE_MS = 1000;

  // Position (0-100) of an action list at time tMs, linearly interpolated
  // between the surrounding points and clamped at the ends.
  function posAt(actions, tMs) {
    if (!actions || actions.length === 0) return 50;
    if (tMs <= actions[0].at) return actions[0].pos;
    const last = actions[actions.length - 1];
    if (tMs >= last.at) return last.pos;
    let i = 1;
    while (i < actions.length && actions[i].at < tMs) i++;
    const a = actions[i - 1];
    const b = actions[i];
    const span = b.at - a.at;
    if (span <= 0) return b.pos;
    return a.pos + (b.pos - a.pos) * ((tMs - a.at) / span);
  }

  // The device's actual position (0-100), or null when unknown. Prefers the
  // freshest live onAxis sample (fresh within ~400 ms); falls back to the
  // current axis readout.
  function devicePosNow() {
    const s = traceSamples[traceSamples.length - 1];
    if (s && performance.now() - s.t < 400) return s.p * 100;
    try {
      const p = ctx.motion.axes().L0 ?? ctx.motion.readout().pos;
      if (typeof p === 'number' && isFinite(p)) return p * 100;
    } catch (e) {
      /* no readout available */
    }
    return null;
  }

  // ----- stroke range mapping (the Range slider) -----
  // The Range slider (0–100, persisted) limits the top of the stroke the
  // same way playhound's per-axis device range does — lo + pos * (hi - lo) —
  // with the bottom pinned to 0: every compiled position is scaled by
  // range/100 on its way to the device, so a track compiled for the full
  // 0–100 stroke plays inside 0–range% instead. Live reads (devicePosNow,
  // or posAt on the running track) come back in that scaled space, so a
  // position baked into a fresh track is converted back to pattern space
  // first (toPatternPos); the bake then re-scales onto the same spot and the
  // motion stays continuous.
  function rangeScale() {
    return clampNum(range, 0, 100) / 100;
  }
  // Scale a compiled action track ({ at, pos }[]) into the limited range.
  // 100% is the common case and returns the array untouched.
  function scaleActions(actions) {
    const scale = rangeScale();
    if (scale === 1) return actions;
    return actions.map((a) => ({ at: a.at, pos: a.pos * scale }));
  }
  // A device position (0–100, command space — what motion.axes()/onAxis and
  // the running track report) in pattern space, for the compile functions to
  // bake from. At a 0 scale there is nothing to divide by; the position
  // passes through (its track will be pinned at 0 anyway).
  function toPatternPos(devicePos) {
    const scale = rangeScale();
    return scale > 0 ? devicePos / scale : devicePos;
  }

  // Bake the crossfade into `actions`: over BLEND_MS starting at
  // `startPhase`, positions ease (smoothstep) from `anchorPos` onto the new
  // trajectory. Compiled actions inside the window are replaced by
  // dense samples of the blend curve — motion.direct interpolates
  // linearly between them, so the samples read as one smooth glide. Actions
  // before the window are kept here and dropped later by rebaseFrom() (they
  // are in the past when the session starts mid-loop); everything after
  // passes through untouched.
  function withCrossfade(actions, startPhase, anchorPos) {
    const end = startPhase + BLEND_MS;
    const out = actions.filter((a) => a.at <= startPhase);
    const smooth = (u) => u * u * (3 - 2 * u);
    for (let t = startPhase; t < end; t += BLEND_STEP_MS) {
      const u = smooth((t - startPhase) / BLEND_MS);
      out.push({ at: t, pos: anchorPos + (posAt(actions, t) - anchorPos) * u });
    }
    out.push({ at: end, pos: posAt(actions, end) });
    for (const a of actions) {
      if (a.at > end) out.push(a);
    }
    out.sort((x, y) => x.at - y.at);
    // Dedupe same-timestamp entries, preferring the later-pushed one: when a
    // boundary action and a blend sample share a timestamp, the blend sample
    // carries the crossfade anchor position, so it wins and the stroke never
    // pops between the anchor and the trajectory's own point.
    const dedup = [];
    for (const a of out) {
      const prev = dedup[dedup.length - 1];
      if (prev && Math.abs(prev.at - a.at) < 0.001) dedup[dedup.length - 1] = a;
      else dedup.push(a);
    }
    return dedup;
  }

  // ----- UI -----
  const root = document.createElement('div');
  root.className = 'bh-root';

  // Current-gesture display
  // Gesture probability list for the selected behavior at the current
  // arousal: each gesture's probabilityCurve is sampled at the slider value
  // (same math the engine uses when picking). Percentages are the real pick
  // probability — weight over max(total, 100), matching Edgy's pickGesture,
  // whose roll above the total means “no gesture” (plain base strokes).
  const gestureListBox = document.createElement('div');
  gestureListBox.className = 'bh-gesture-list';
  let glRowEls = []; // {el, name} — gesture rows of the currently rendered list
  let glBaseEl = null; // base-stroke row, rendered when a base share exists
  let ogRowEls = []; // {el, name} — finish-mode gesture capsules (child box)
  let ogBaseEl = null; // finish-mode base-stroke capsule, lit during Base/tail
  function highlightActiveGesture() {
    if (mode === 'orgasm') {
      // Finish mode: nothing in the behavior list counts as "active", so
      // clear it; instead highlight the finish-mode capsule matching the
      // currently playing orgasm gesture (the compiled track tags each move
      // with its gesture's name as the phase).
      for (const r of glRowEls) r.el.classList.remove('bh-gl-active');
      if (glBaseEl) glBaseEl.classList.remove('bh-gl-active');
      for (const r of ogRowEls) {
        r.el.classList.toggle('bh-gl-active', !!gestureShown && r.name === gestureShown);
      }
      // Base strokes (a null pickGesture roll, or the tail phase) carry the
      // 'Base' phase name and match no named capsule — light the Base one.
      const ogGesturePlaying = !!gestureShown && ogRowEls.some((r) => r.name === gestureShown);
      if (ogBaseEl) ogBaseEl.classList.toggle('bh-gl-active', !!gestureShown && !ogGesturePlaying);
      return;
    }
    const gesturePlaying = !!gestureShown && glRowEls.some((r) => r.name === gestureShown);
    for (const r of glRowEls) {
      r.el.classList.toggle('bh-gl-active', gesturePlaying && r.name === gestureShown);
    }
    // While a behavior plays plain base strokes, the track's phase name falls
    // back to the behavior's name, which matches no gesture row — so a
    // non-empty gestureShown that matches nothing means the base row is live.
    if (glBaseEl) glBaseEl.classList.toggle('bh-gl-active', !!gestureShown && !gesturePlaying);
    // Behavior playback: no finish-mode capsule is active.
    for (const r of ogRowEls) r.el.classList.remove('bh-gl-active');
    if (ogBaseEl) ogBaseEl.classList.remove('bh-gl-active');
  }
  // Finish-mode gesture capsules: the orgasmGestures of the currently
  // selected finish-mode preset, shown as name-only capsules in the child
  // box below the behavior gesture list. Refreshed alongside the behavior
  // list (updateGestureList calls it) and on finish-mode selection changes.
  const ogGestureListBox = document.createElement('div');
  ogGestureListBox.className = 'bh-gesture-list bh-og-gl';
  function updateOgGestureList() {
    ogGestureListBox.textContent = '';
    ogRowEls = [];
    ogBaseEl = null;
    // Ruin finish playing: the preset has no named gestures, so its track is
    // all plain 'Base'-tagged strokes. Instead of the preset's (empty)
    // gesture list, show a single capsule — the base one, renamed to "Ruin"
    // — driven by the orgasmIsRuin flag, not the phase names. The normal list
    // (with "Base") comes back when the finish stops, since stopPlayback
    // resets orgasmIsRuin and re-renders.
    if (mode === 'orgasm' && orgasmIsRuin) {
      const row = document.createElement('div');
      row.className = 'bh-gl-row bh-gl-base';
      const name = document.createElement('span');
      name.className = 'bh-gl-name';
      name.dataset.name = 'Ruin';
      const nameText = document.createElement('span');
      nameText.className = 'bh-gl-name-t';
      nameText.textContent = 'Ruin';
      name.append(nameText);
      row.append(name);
      ogGestureListBox.append(row);
      ogBaseEl = row;
      highlightActiveGesture();
      return;
    }
    const ogPreset = orgasms.find((p) => p.id === orgasmSelId);
    const gestures = ogPreset?.behavior?.orgasmGestures ?? [];
    if (gestures.length === 0) {
      // No finish modes in the catalog or none selected: nothing to show.
      if (!ogPreset) {
        const empty = document.createElement('div');
        empty.className = 'bh-gl-empty';
        empty.textContent = 'No gestures';
        ogGestureListBox.append(empty);
        return;
      }
      // Virtual gesture: show a single capsule named after the finish mode
      // itself. It lights up while that finish is actually playing (its track
      // is all 'Base' strokes, so the phase name never matches the name).
      const name = ogPreset.name ?? ogPreset.id;
      const row = document.createElement('div');
      row.className = 'bh-gl-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'bh-gl-name';
      nameEl.dataset.name = name;
      const nameText = document.createElement('span');
      nameText.className = 'bh-gl-name-t';
      nameText.textContent = name;
      nameEl.append(nameText);
      row.append(nameEl);
      ogGestureListBox.append(row);
      row.classList.toggle('bh-gl-active', mode === 'orgasm' && !orgasmIsRuin);
      return;
    }
    // Same alphabetical ordering as the behavior gesture list.
    const names = gestures
      .map((g) => g?.name ?? g?.id ?? 'Gesture')
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    for (const name of names) {
      const row = document.createElement('div');
      row.className = 'bh-gl-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'bh-gl-name';
      nameEl.dataset.name = name;
      const nameText = document.createElement('span');
      nameText.className = 'bh-gl-name-t';
      nameText.textContent = name;
      nameEl.append(nameText);
      row.append(nameEl);
      ogGestureListBox.append(row);
      ogRowEls.push({ el: row, name });
    }
    // Base capsule, last — the finish plays plain strokes between gestures
    // (null pickGesture rolls) and through its tail phase.
    const baseRow = document.createElement('div');
    baseRow.className = 'bh-gl-row bh-gl-base';
    const baseName = document.createElement('span');
    baseName.className = 'bh-gl-name';
    baseName.dataset.name = 'Base';
    const baseNameText = document.createElement('span');
    baseNameText.className = 'bh-gl-name-t';
    baseNameText.textContent = 'Base';
    baseName.append(baseNameText);
    baseRow.append(baseName);
    ogGestureListBox.append(baseRow);
    ogBaseEl = baseRow;
    highlightActiveGesture();
  }
  function updateGestureList() {
    gestureListBox.textContent = '';
    glRowEls = [];
    const preset = behaviors.find((p) => p.id === behaviorSelId);
    const gestures = preset?.behavior?.gestures ?? [];
    if (gestures.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'bh-gl-empty';
      empty.textContent = 'No gestures';
      gestureListBox.append(empty);
      updateOgGestureList();
      return;
    }
    const x = getArousal();
    const weights = gestures.map((g) => Math.max(0, sampleCurve(g.probabilityCurve, x)));
    const total = weights.reduce((s, w) => s + w, 0);
    // Same denominator Edgy's pickGesture uses, so the percentages are the
    // real odds a move picks this gesture (and always sum to ~100% together
    // with the base-stroke row below).
    const denom = Math.max(total, 100);
    // Rows are drawn alphabetically by gesture name; percentages and weights
    // still come from the original gesture order. Base stays at the bottom.
    const order = gestures
      .map((g, i) => ({ g, i, name: g.name ?? g.id ?? 'Gesture' }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const { g, i, name } of order) {
      const row = document.createElement('div');
      row.className = 'bh-gl-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'bh-gl-name';
      nameEl.dataset.name = name;
      const nameText = document.createElement('span');
      nameText.className = 'bh-gl-name-t';
      nameText.textContent = name;
      nameEl.append(nameText);
      const pct = document.createElement('span');
      pct.className = 'bh-gl-pct';
      pct.textContent = `${Math.round((weights[i] / denom) * 100)}%`;
      row.append(nameEl, pct);
      gestureListBox.append(row);
      glRowEls.push({ el: row, name });
    }
    // Remainder = plain base strokes (the "no gesture" outcome). Always
    // shown, even at 0%, so the row is there to highlight while base plays.
    const basePct = Math.round(((denom - total) / denom) * 100);
    const row = document.createElement('div');
    row.className = 'bh-gl-row bh-gl-base';
    const name = document.createElement('span');
    name.className = 'bh-gl-name';
    name.dataset.name = 'Base';
    const nameText = document.createElement('span');
    nameText.className = 'bh-gl-name-t';
    nameText.textContent = 'Base';
    name.append(nameText);
    const pct = document.createElement('span');
    pct.className = 'bh-gl-pct';
    pct.textContent = `${basePct}%`;
    row.append(name, pct);
    gestureListBox.append(row);
    glBaseEl = row;
    highlightActiveGesture();
    updateOgGestureList();
  }

  // ----- live motion trace -----
  // A canvas showing the stroke axis (L0) position over the last few seconds,
  // like playmate's scope: every position playhound sends (motion.onAxis) is
  // sampled at the moment it was sent, and the line scrolls right-to-left
  // each animation frame, flat-filling after a short idle spell. Grid lines
  // at 0 / 50 / 100%; 0 is the bottom whatever the device settings are.
  const TRACE_WINDOW_MS = 6000;
  const TRACE_IDLE_MS = 100;
  const traceCanvas = document.createElement('canvas');
  traceCanvas.className = 'bh-trace';
  traceCanvas.setAttribute('aria-hidden', 'true');
  const traceSamples = []; // { t: performance.now(), p: 0..1 }
  const offTraceAxis = ctx.motion.onAxis((axis, p) => {
    if (axis === 'L0') traceSamples.push({ t: performance.now(), p });
    pollScriptDriving(performance.now());
  });
  // With no motion of ours running there are no onAxis events either, so the
  // readout poll (and its button re-enables) rides a timer as well.
  const scriptPollTimer = setInterval(() => pollScriptDriving(performance.now()), 150);
  // A playing script outranks our direct loop: playhound waits for it with our
  // clock running, then resumes at the elapsed phase — an abrupt jump we cannot
  // crossfade from. So a script taking over pauses us through our own path
  // (phase saved, handle released so playhound can't resume it wrong). When the
  // script stops AND a non-scripted video is playing, we re-enter with the
  // crossfaded resume, gliding from the device's live position. If the video
  // ended or paused instead, we stay paused until Start is pressed.
  let scriptDrivingSeen = false;
  let scriptPaused = false;
  let lastScriptPoll = 0;
  function pollScriptDriving(now) {
    if (now - lastScriptPoll < 100) return;
    lastScriptPoll = now;
    let driving = false;
    try {
      driving = ctx.motion.readout().scriptDriving === true;
    } catch (e) {
      return;
    }
    if (driving === scriptDrivingSeen) return;
    scriptDrivingSeen = driving;
    // Route button enable/disable state through updateTransportButtons so the
    // paused case can't be wrongly re-enabled here (it fights that path).
    updateTransportButtons();
    if (driving) {
      if (mode !== null && !paused && direct) {
        pauseBehavior();
        scriptPaused = true;
      }
    } else if (scriptPaused) {
      scriptPaused = false;
      if (ctx.player.state().playing) resumeBehavior();
    }
  }
  let traceColors = { accent: '#4f8cff', grid: 'rgba(255,255,255,0.08)' };
  let traceRaf = 0;
  let traceLastColorRead = 0;

  function traceReadColors() {
    try {
      const cs = getComputedStyle(traceCanvas);
      traceColors = {
        accent: cs.getPropertyValue('--accent').trim() || traceColors.accent,
        grid: cs.getPropertyValue('--border').trim() || traceColors.grid,
      };
    } catch (e) {
      /* keep previous colors */
    }
  }

  function traceFit(c) {
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    const W = Math.round(w * dpr);
    const H = Math.round(h * dpr);
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    return { w, h, dpr };
  }

  function traceDraw(now) {
    // Bring the trace up to `now`: after an idle spell, a point at `now`
    // where the stroke was last sent so the line runs flat to the right edge.
    const lastS = traceSamples[traceSamples.length - 1];
    if (!lastS || now - lastS.t >= TRACE_IDLE_MS) {
      let p = lastS ? lastS.p : 0.5;
      if (!lastS) {
        try {
          p = ctx.motion.axes().L0 ?? ctx.motion.readout().pos ?? 0.5;
        } catch (e) {
          p = 0.5;
        }
      }
      traceSamples.push({ t: now, p });
    }
    while (traceSamples.length && now - traceSamples[0].t > TRACE_WINDOW_MS) traceSamples.shift();

    const { w, h, dpr } = traceFit(traceCanvas);
    const g = traceCanvas.getContext('2d');
    if (!g || !w) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const inset = 5;
    const y = (p) => inset + (1 - p) * (h - inset * 2);
    const x = (t) => w - ((now - t) / TRACE_WINDOW_MS) * w;
    g.strokeStyle = traceColors.grid;
    g.lineWidth = 1;
    g.setLineDash([3, 4]);
    for (const p of [0, 0.5, 1]) {
      g.beginPath();
      g.moveTo(0, Math.round(y(p)) + 0.5);
      g.lineTo(w, Math.round(y(p)) + 0.5);
      g.stroke();
    }
    g.setLineDash([]);
    if (traceSamples.length < 2) return;
    const path = () => {
      g.beginPath();
      traceSamples.forEach((s, i) => (i ? g.lineTo(x(s.t), y(s.p)) : g.moveTo(x(s.t), y(s.p))));
    };
    const lastPt = traceSamples[traceSamples.length - 1];
    // Soft gradient fill under the curve.
    path();
    g.save();
    g.lineTo(x(lastPt.t), h);
    g.lineTo(x(traceSamples[0].t), h);
    g.closePath();
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, traceColors.accent);
    grad.addColorStop(1, 'transparent');
    g.globalAlpha = 0.18;
    g.fillStyle = grad;
    g.fill();
    g.restore();
    // The curve itself, plus a dot on the newest sample.
    path();
    g.strokeStyle = traceColors.accent;
    g.lineWidth = 1.75;
    g.lineJoin = 'round';
    g.stroke();
    g.beginPath();
    g.arc(x(lastPt.t) - 3, y(lastPt.p), 3, 0, Math.PI * 2);
    g.fillStyle = traceColors.accent;
    g.fill();
  }

  // ----- rate & depth meters -----
  // Like playmate's Speed/Depth meters under the trace. There is no fixed
  // spm here (the engine's gestures vary), so both are derived from the
  // same live onAxis samples: depth is the swing over the last couple of
  // seconds, rate counts full there-and-back cycles with 5% hysteresis.
  function makeMeter(label) {
    const val = document.createElement('b');
    const bar = document.createElement('i');
    const top = document.createElement('div');
    top.className = 'bh-meter-top';
    const lab = document.createElement('span');
    lab.textContent = label;
    top.append(lab, val);
    const barWrap = document.createElement('div');
    barWrap.className = 'bh-bar';
    barWrap.append(bar);
    const el = document.createElement('div');
    el.className = 'bh-meter';
    el.append(top, barWrap);
    return { el, val, bar };
  }
  const rateMeter = makeMeter('Speed');
  const depthMeter = makeMeter('Depth');
  const meterRow = document.createElement('div');
  meterRow.className = 'bh-meter-row';
  meterRow.append(rateMeter.el, depthMeter.el);
  // One box around the trace and the meters, like playmate's motion box.
  // Carbon icon (Iconify's carbon set — the same icons playhound's UiSection
  // renders via i-carbon-* classes), inlined as SVG path data so the plugin
  // stays self-contained. Carbon icons use a 32x32 viewBox.
  const CARBON_ICONS = {
    chartLineSmooth: 'M13 15c1.485 0 2.554 1.497 3.686 3.081C17.998 19.918 19.486 22 22 22c5.67 0 7.78-10.79 8-12l-1.968-.358C27.55 12.282 25.394 20 22 20c-1.485 0-2.554-1.497-3.686-3.081C17.002 15.082 15.514 13 13 13c-4.186 0-7.445 7.404-9 11.762V2H2v26a2.003 2.003 0 0 0 2 2h26v-2H5.044c1.51-5.143 4.92-13 7.956-13',
    flow: 'M27 22.14V17a2 2 0 0 0-2-2h-8V9.86a4 4 0 1 0-2 0V15H7a2 2 0 0 0-2 2v5.14a4 4 0 1 0 2 0V17h18v5.14a4 4 0 1 0 2 0M8 26a2 2 0 1 1-2-2a2 2 0 0 1 2 2m6-20a2 2 0 1 1 2 2a2 2 0 0 1-2-2m12 22a2 2 0 1 1 2-2a2 2 0 0 1-2 2',
    fire: 'M24.832 16.969c-.272-.647-.581-1.38-.883-2.285c-.79-2.369 1.734-4.953 1.758-4.977l-1.414-1.414c-.14.14-3.423 3.478-2.242 7.023c.326.978.652 1.75.938 2.43A9.4 9.4 0 0 1 24 22a6.24 6.24 0 0 1-4.19 5.293a8.52 8.52 0 0 0-2.103-8l-1.044-1.044l-.582 1.357c-1.836 4.284-4.021 6.154-5.306 6.934A5.84 5.84 0 0 1 8 22a9.6 9.6 0 0 1 .929-3.629A11.3 11.3 0 0 0 10 14v-1.778c.874.36 2 1.303 2 3.778v2.604l1.743-1.935c3.112-3.454 2.463-7.567 1.206-10.308A4.486 4.486 0 0 1 18 11h2c0-5.537-4.579-7-7-7h-2l1.2 1.599c.137.185 2.862 3.927 1.353 7.688A4.94 4.94 0 0 0 9 10H8v4a9.6 9.6 0 0 1-.929 3.629A11.3 11.3 0 0 1 6 22c0 3.848 3.823 8 10 8s10-4.152 10-8a11.4 11.4 0 0 0-1.168-5.031M12.835 27.526a16.5 16.5 0 0 0 4.367-5.598a6.1 6.1 0 0 1 .257 5.971A11 11 0 0 1 16 28a10.3 10.3 0 0 1-3.165-.474',
    download: 'M26 24v4H6v-4H4v4a2 2 0 0 0 2 2h20a2 2 0 0 0 2-2v-4Zm0-10l-1.41-1.41L17 20.17V2h-2v18.17l-7.59-7.58L6 14l10 10z',
    activity: 'M12 29a1 1 0 0 1-.92-.62L6.33 17H2v-2h5a1 1 0 0 1 .92.62L12 25.28l8.06-21.63A1 1 0 0 1 21 3a1 1 0 0 1 .93.68L25.72 15H30v2h-5a1 1 0 0 1-.95-.68L21 7l-8.06 21.35A1 1 0 0 1 12 29',
    settings: [
      'M27 16.76v-1.53l1.92-1.68A2 2 0 0 0 29.3 11l-2.36-4a2 2 0 0 0-1.73-1a2 2 0 0 0-.64.1l-2.43.82a11 11 0 0 0-1.31-.75l-.51-2.52a2 2 0 0 0-2-1.61h-4.68a2 2 0 0 0-2 1.61l-.51 2.52a11.5 11.5 0 0 0-1.32.75l-2.38-.86A2 2 0 0 0 6.79 6a2 2 0 0 0-1.73 1L2.7 11a2 2 0 0 0 .41 2.51L5 15.24v1.53l-1.89 1.68A2 2 0 0 0 2.7 21l2.36 4a2 2 0 0 0 1.73 1a2 2 0 0 0 .64-.1l2.43-.82a11 11 0 0 0 1.31.75l.51 2.52a2 2 0 0 0 2 1.61h4.72a2 2 0 0 0 2-1.61l.51-2.52a11.5 11.5 0 0 0 1.32-.75l2.42.82a2 2 0 0 0 .64.1a2 2 0 0 0 1.73-1l2.28-4a2 2 0 0 0-.41-2.51ZM25.21 24l-3.43-1.16a8.9 8.9 0 0 1-2.71 1.57L18.36 28h-4.72l-.71-3.55a9.4 9.4 0 0 1-2.7-1.57L6.79 24l-2.36-4l2.72-2.4a8.9 8.9 0 0 1 0-3.13L4.43 12l2.36-4l3.43 1.16a8.9 8.9 0 0 1 2.71-1.57L13.64 4h4.72l.71 3.55a9.4 9.4 0 0 1 2.7 1.57L25.21 8l2.36 4l-2.72 2.4a8.9 8.9 0 0 1 0 3.13L27.57 20Z',
      'M16 22a6 6 0 1 1 6-6a5.94 5.94 0 0 1-6 6m0-10a3.91 3.91 0 0 0-4 4a3.91 3.91 0 0 0 4 4a3.91 3.91 0 0 0 4-4a3.91 3.91 0 0 0-4-4',
    ],
    locked: 'M24 14h-2V8a6 6 0 0 0-12 0v6H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V16a2 2 0 0 0-2-2M12 8a4 4 0 0 1 8 0v6h-8Zm12 20H8V16h16Z',
    unlocked: 'M24 14H12V8a4 4 0 0 1 8 0h2a6 6 0 0 0-12 0v6H8a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V16a2 2 0 0 0-2-2m0 14H8V16h16Z',
    save: 'm27.71 9.29l-5-5A1 1 0 0 0 22 4H6a2 2 0 0 0-2 2v20a2 2 0 0 0 2 2h20a2 2 0 0 0 2-2V10a1 1 0 0 0-.29-.71M12 6h8v4h-8Zm8 20h-8v-8h8Zm2 0v-8a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8H6V6h4v4a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V6.41l4 4V26Z',
    // trash-can has two paths.
    toolKit: 'M27 9h-3V6a2 2 0 0 0-2-2H10a2 2 0 0 0-2 2v3H5a3 3 0 0 0-3 3v14a2 2 0 0 0 2 2h24a2 2 0 0 0 2-2V12a3 3 0 0 0-3-3M10 6h12v3H10Zm18 20H4v-9h8v5h8v-5h8Zm-14-9h4v3h-4ZM4 15v-3a1 1 0 0 1 1-1h22a1 1 0 0 1 1 1v3Z',
    trashCan: [
      'M12 12h2v12h-2zm6 0h2v12h-2z',
      'M4 6v2h2v20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8h2V6Zm4 22V8h16v20Zm4-26h8v2h-8z',
    ],
  };

  function carbonIcon(name, size) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 32 32');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('bh-box-icon');
    const paths = [].concat(CARBON_ICONS[name]);
    for (const d of paths) {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d);
      p.setAttribute('fill', 'currentColor');
      svg.append(p);
    }
    return svg;
  }

  // Collapsible UI box (like playhound's Binaural panel): click the header
  // to fold the body away; the chevron shows the state.
  function makeCollapsibleBox(titleText, opts = {}) {
    const box = document.createElement('div');
    box.className = 'bh-control-box';
    if (opts.ariaHidden) box.setAttribute('aria-hidden', 'true');
    const header = document.createElement('div');
    header.className = 'bh-box-header';
    // Same indicator as playhound's own UiSection: a chevron-right that
    // rotates 90° to point down while open (carbon chevron--right shape).
    const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chev.setAttribute('viewBox', '0 0 32 32');
    chev.setAttribute('width', '12');
    chev.setAttribute('height', '12');
    chev.setAttribute('aria-hidden', 'true');
    chev.classList.add('bh-chev');
    const chevPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    // Carbon's chevron--right (32x32 viewBox), the icon playhound's UiSection uses.
    chevPath.setAttribute('d', 'M22 16L12 26l-1.4-1.4l8.6-8.6l-8.6-8.6L12 6z');
    chevPath.setAttribute('fill', 'currentColor');
    chev.append(chevPath);
    const icon = opts.icon ? carbonIcon(opts.icon, 15) : null;
    const title = document.createElement('span');
    title.className = 'bh-label';
    title.textContent = titleText;
    const body = document.createElement('div');
    body.className = 'bh-box-body';
    header.append(chev);
    if (icon) header.append(icon);
    header.append(title);
    const setCollapsed = (c) => {
      body.classList.toggle('bh-collapsed', c);
      chev.classList.toggle('bh-chev-closed', c);
      if (opts.onCollapsedChange) opts.onCollapsedChange(c);
    };
    header.onclick = () => {
      const collapsed = body.classList.toggle('bh-collapsed');
      chev.classList.toggle('bh-chev-closed', collapsed);
      if (opts.onCollapsedChange) opts.onCollapsedChange(collapsed);
      // Remember this box's state so it survives plugin reloads.
      boxCollapseState[titleText] = collapsed;
      ctx.storage.set('boxCollapsed', { ...boxCollapseState });
    };
    // Register for the deferred restore below (the saved map loads async).
    collapseApply[titleText] = setCollapsed;
    if (opts.collapsed) setCollapsed(true);
    box.append(header, body);
    return { box, body, header };
  }

  // Collapsible-box states (collapsed vs. expanded) are remembered between
  // plugin loads. The saved map arrives async, so each box registers its
  // setter in collapseApply and the restore — placed after all boxes exist —
  // applies whatever was saved. Untouched boxes keep their remembered state
  // in boxCollapseState so a later toggle of any box rewrites the full map.
  const boxCollapseState = {};
  const collapseApply = {};
  const boxCollapseSaved = ctx.storage.get('boxCollapsed');

  const motionBox = makeCollapsibleBox('Motion', { ariaHidden: true, icon: 'chartLineSmooth' });
  motionBox.body.append(traceCanvas, meterRow);

  // Window wide enough that even slow strokes (<15/min) contain reversals.
  const STAT_WINDOW_MS = 4000;
  const STAT_HYST = 0.05; // direction change must exceed 5% of travel
  function traceStats(now) {
    const pts = [];
    for (let i = traceSamples.length - 1; i >= 0; i--) {
      if (now - traceSamples[i].t > STAT_WINDOW_MS) break;
      pts.push(traceSamples[i]);
    }
    pts.reverse();
    if (pts.length < 2) return { spm: 0, depth: 0 };
    let max = -1;
    let min = 2;
    for (const s of pts) {
      if (s.p > max) max = s.p;
      if (s.p < min) min = s.p;
    }
    const depth = Math.max(0, Math.round((max - min) * 100));
    // Direction tracking with hysteresis. First commit to a direction once
    // the stroke moves STAT_HYST away from the reference point, then track
    // ONLY the active direction's extremum — the old version let both
    // trackers share one variable, which pulled the reference down with a
    // slow fall so the 5% check never fired and the rate read 0.
    // Every confirmed direction change is a half cycle; the rate comes from
    // the average half-cycle spacing between reversals.
    let dir = 0; // 0 uncommitted, 1 rising, -1 falling
    let ref = pts[0].p; // extremum the current move is measured from
    let reversals = 0;
    let firstRevT = 0;
    let lastRevT = 0;
    for (const s of pts) {
      if (dir === 0) {
        if (s.p - ref > STAT_HYST) {
          dir = 1;
          ref = s.p;
        } else if (ref - s.p > STAT_HYST) {
          dir = -1;
          ref = s.p;
        }
        continue;
      }
      if (dir > 0) {
        if (s.p > ref) ref = s.p;
        else if (ref - s.p > STAT_HYST) {
          dir = -1;
          ref = s.p;
          if (reversals === 0) firstRevT = s.t;
          reversals++;
          lastRevT = s.t;
        }
      } else {
        if (s.p < ref) ref = s.p;
        else if (s.p - ref > STAT_HYST) {
          dir = 1;
          ref = s.p;
          if (reversals === 0) firstRevT = s.t;
          reversals++;
          lastRevT = s.t;
        }
      }
    }
    const span = Math.max(500, now - pts[0].t);
    let spm;
    if (reversals >= 2 && lastRevT > firstRevT) {
      // Average spacing between reversals = half a cycle; spm = 30000/halfPeriod.
      const halfPeriod = (lastRevT - firstRevT) / (reversals - 1);
      spm = Math.round(30000 / halfPeriod);
    } else if (reversals === 1) {
      // One half cycle observed somewhere in the window: rough estimate.
      spm = Math.round(15000 / span);
    } else {
      spm = 0;
    }
    return { spm, depth };
  }

  function traceUpdateMeters(now) {
    const { spm, depth } = traceStats(now);
    rateMeter.val.textContent = `${spm}/min`;
    depthMeter.val.textContent = `${depth}%`;
    let ceiling = 300; // fallback if the readout is unavailable
    try {
      ceiling = ctx.motion.readout().maxSpm || ceiling;
    } catch (e) {
      /* keep fallback */
    }
    rateMeter.bar.style.width = `${Math.min(100, (spm / Math.max(1, ceiling)) * 100)}%`;
    depthMeter.bar.style.width = `${Math.min(100, depth)}%`;
  }

  let traceLastStats = 0;
  function traceTick(now) {
    if (now - traceLastColorRead > 500) {
      traceReadColors();
      traceLastColorRead = now;
    }
    traceDraw(now);
    if (now - traceLastStats > 250) {
      traceUpdateMeters(now);
      traceLastStats = now;
    }
    traceRaf = requestAnimationFrame(traceTick);
  }
  traceReadColors();
  traceUpdateMeters(performance.now());
  traceRaf = requestAnimationFrame(traceTick);

  // Gesture tracking: which gesture is active, derived from the compiled
  // gesture marks and the playback phase — freezes while paused and
  // stays correct across regeneration swaps.
  let gestureTrack = null; // [{at, name}] sorted by at
  let gesturePeriodMs = 0; // loop length (0 = one-shot)
  let gestureTimer = null;
  let gestureShown = '';

  function updateGesture() {
    if (!gestureTrack) {
      gestureShown = '';
      highlightActiveGesture();
      return;
    }
    let e = clockPhase();
    if (gesturePeriodMs > 0) e = ((e % gesturePeriodMs) + gesturePeriodMs) % gesturePeriodMs;
    let name = null;
    for (const m of gestureTrack) {
      if (m.at <= e) {
        // A nameless mark must never blank the highlight — keep the most
        // recent named phase instead.
        if (m.name != null) name = m.name;
      } else break;
    }
    const shown = name ?? '';
    if (shown !== gestureShown) {
      gestureShown = shown;
      highlightActiveGesture();
      syncGNameCap();
    }
  }

  function setGestureTrack(track, loopMs) {
    gestureTrack = track && track.length > 0 ? track : null;
    gesturePeriodMs = loopMs || 0;
    gestureShown = '';
    if (gestureTimer) clearInterval(gestureTimer);
    gestureTimer = gestureTrack ? setInterval(updateGesture, 200) : null;
    updateGesture();
  }

  function clearGestureTrack() {
    gestureTrack = null;
    gesturePeriodMs = 0;
    gestureShown = '';
    if (gestureTimer) clearInterval(gestureTimer);
    gestureTimer = null;
    highlightActiveGesture();
    syncGNameCap();
  }

  // Behavior section
  const bhSelect = document.createElement('select');
  rebuildOptions(bhSelect, behaviors);

  // Vertical arousal slider, Edgy-app style: tall track with a big knob,
  // percentage readout centered underneath.
  const arousalRow = document.createElement('div');
  arousalRow.className = 'bh-arousal';
  const arousalSlider = document.createElement('input');
  arousalSlider.type = 'range';
  arousalSlider.min = '0';
  arousalSlider.max = '100';
  arousalSlider.value = '0'; // always starts at 0%; any saved arousal is deliberately not restored
  // No text label — the slider's position and the % readout are self-
  // explanatory; a native tooltip covers accessibility.
  arousalSlider.title = 'Arousal (double-click for 100%)';
  const sliderWrap = document.createElement('div');
  sliderWrap.className = 'bh-vslider';
  sliderWrap.append(arousalSlider);
  const arousalValue = document.createElement('span');
  arousalValue.className = 'bh-value bh-arousal-value';
  arousalValue.textContent = `${arousalSlider.value}%`;
  // Capsule preset buttons under the slider: jump straight to a round
  // arousal level. Fires the same input/change events as dragging (or the
  // wheel / double-click), so the readout updates and a running behavior
  // regenerates via the debounced swap.
  const AROUSAL_PRESETS = [0, 25, 50, 75, 96, 100];
  const arousalPresetRow = document.createElement('div');
  arousalPresetRow.className = 'bh-arousal-presets';
  const arousalPresetBtns = AROUSAL_PRESETS.map((pct) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bh-arousal-preset';
    btn.textContent = `${pct}%`;
    btn.title = `Jump arousal to ${pct}%`;
    btn.addEventListener('click', () => {
      if (paused) return; // inactive while paused — leave the value alone
      if (Number(arousalSlider.value) === pct) return;
      arousalSlider.value = String(pct);
      arousalSlider.dispatchEvent(new Event('input'));
      arousalSlider.dispatchEvent(new Event('change'));
    });
    return btn;
  });
  // Split the capsules into two rows of three: 0/25/50 on top, 75/96/100
  // below. The flat btns array keeps its preset order so the active-value
  // highlight (indexed against AROUSAL_PRESETS) still lines up.
  const presetRowHalf = Math.ceil(AROUSAL_PRESETS.length / 2);
  [arousalPresetBtns.slice(0, presetRowHalf), arousalPresetBtns.slice(presetRowHalf)].forEach((rowBtns) => {
    const line = document.createElement('div');
    line.className = 'bh-arousal-preset-line';
    rowBtns.forEach((b) => line.append(b));
    arousalPresetRow.append(line);
  });
  arousalRow.append(sliderWrap, arousalValue, arousalPresetRow);

  const btnRow = document.createElement('div');
  btnRow.className = 'bh-row';
  const playBtn = document.createElement('button');
  playBtn.textContent = '▶ Start';
  playBtn.className = 'bh-btn';
  const pauseBtn = document.createElement('button');
  pauseBtn.textContent = '⏸ Pause';
  pauseBtn.className = 'bh-btn';
  pauseBtn.title = 'Pause — the device holds still and the pattern stays in place; press Start to resume from the same point.';
  pauseBtn.disabled = true;
  // The Start/Stop button is a toggle: it reads "▶ Start" while idle or
  // paused and flips to "■ Stop" whenever a behavior or orgasm is playing.
  let paused = false;
  // Debounced swap: while a behavior is looping, an arousal / behavior /
  // device-profile change regenerates the loop and swaps the points in — and
  // while a finish is running, a Range change re-bakes its tail — but only
  // after the changes have settled. Each change restarts the timer, so
  // a burst of small changes (a slider drag, a wheel streak, double-click +
  // drag) compiles once, at the final value, instead of once per event. The
  // new loop starts at the current phase (mod its new length) with a short
  // crossfade baked in (see withCrossfade), so the gesture timeline keeps
  // running and the motion glides into the new pattern instead of snapping.
  const REGEN_DEBOUNCE_MS = 500;
  let regenTimer = 0;
  function cancelRegen() {
    if (regenTimer) {
      clearTimeout(regenTimer);
      regenTimer = 0;
    }
  }
  function scheduleRegen() {
    if (paused || !direct) return;
    if (mode !== 'behavior' && mode !== 'orgasm') return;
    if (regenTimer) clearTimeout(regenTimer);
    regenTimer = setTimeout(() => {
      regenTimer = 0;
      if (paused || !direct) return;
      if (mode === 'behavior') {
        startBehaviorLoop({ keepPhase: true });
      } else if (mode === 'orgasm' && !orgasmIsRuin) {
        // A running finish re-bakes its tail from the device's live position
        // with the new settings and swaps it in (the old segment resolves
        // 'replaced' and is ignored). Ruin finishes are one-shot — there's
        // no timeline to swap, so the new settings just apply next time.
        continueOrgasmTail();
      }
    }, REGEN_DEBOUNCE_MS);
  }
  // "[Stopped] Other source is playing.": a takeover (panic, Motion-panel Stop, script taking the
  // stroke, another plugin) ended our session against our will. Shown small
  // next to the Motion box header until the user starts motion again.
  let forcedStop = false;
  const forceStopNote = document.createElement('span');
  forceStopNote.className = 'bh-label bh-label-stopped-notice';
  forceStopNote.textContent = 'Another source is playing and has priority';
  forceStopNote.hidden = true;
  motionBox.header.append(forceStopNote);
  function updateTransportButtons() {
    syncGNameCap();
    // Pause only makes sense for the looping behavior (an orgasm is a
    // one-shot build-up with no timeline to hold).
    // Pause stays labeled "Pause" and goes inactive once paused — only
    // Start resumes.
    pauseBtn.disabled = paused || mode !== 'behavior';
    // While paused the pattern is frozen mid-timeline: keep the arousal
    // slider and both dropdowns inactive so nothing can change underneath it.
    // The two preset dropdowns additionally stay inactive while a finish is
    // playing — its behavior/finish-mode choice is locked in until you press
    // Stop or Start (both of which refresh this and re-enable them).
    bhSelect.disabled = paused || mode === 'orgasm';
    ogSelect.disabled = paused || mode === 'orgasm' || ogLocked;
    arousalSlider.disabled = paused;
    arousalPresetBtns.forEach((btn) => { btn.disabled = paused; });
    // The Range slider stays active even while paused: changing it mid-pause
    // persists right away and takes effect at the next resume/re-bake, which
    // compiles and re-scales with the new range.
    // Device-profile controls freeze along with everything else; the custom
    // speed inputs are only active for the Custom profile.
    dpSelect.disabled = paused;
    dpMinInput.disabled = paused || dpSelect.value !== 'custom';
    dpMaxInput.disabled = paused || dpSelect.value !== 'custom';
    // The import controls are inert in both running states (started or paused);
    // only a fully stopped plugin allows importing.
    chooseBtn.disabled = paused || mode !== null;
    // manageBtn is declared further down (Import box creation); it exists by
    // the time any real state change happens, but not on the mount-time call.
    if (typeof manageBtn !== 'undefined') manageBtn.disabled = paused || mode !== null;
    // The transport toggle reads Stop while anything is playing. The accent
    // lighting (slider knob's color + outer glow) is reversed: it marks the
    // Start state instead, so the button glows while idle/paused and goes
    // plain while playing.
    const playing = mode !== null && !paused;
    // Which takeover note fits: a script driving (pause-resume flow) vs. any
    // other source having taken the stroke (forced stop).
    if (scriptDrivingSeen && mode !== null) {
      forceStopNote.textContent = 'A script is playing and has priority';
      forceStopNote.hidden = false;
    } else {
      forceStopNote.textContent = 'Another source is playing and has priority';
      forceStopNote.hidden = !forcedStop;
    }
    playBtn.textContent = playing ? '■ Stop' : '▶ Start';
    playBtn.title = playing
      ? 'Stop — glide the stroke back to your rest position, then hand control back to Manual.'
      : paused
        ? 'Resume — continue the pattern from the held point.'
        : 'Start the selected behavior.';
    playBtn.classList.toggle('bh-btn-active', !playing);
    // A playing script outranks any motion we start — we cannot override it —
    // so Start/Resume stay inactive while a scripted video drives the stroke.
    // scriptDrivingSeen is kept current by the onAxis poll. With no behaviors
    // in the catalog there is nothing a Start could play, so it stays inactive
    // too (a Stop of a running session is still allowed).
    const scriptBlock = !playing && scriptDrivingSeen;
    const noBehaviors = mode === null && !paused && behaviors.length === 0;
    playBtn.disabled = scriptBlock || noBehaviors;
    playBtn.title = noBehaviors
      ? 'No behaviors available — import one in the Import box.'
      : scriptBlock
        ? 'A scripted video is driving the motion — stop or switch it to start here.'
        : playing
        ? 'Stop — glide the stroke back to your rest position, then hand control back to Manual.'
        : paused
          ? 'Resume — continue the pattern from the held point.'
        : 'Start the selected behavior.';
    // Finish stays inactive while a scripted video drives (idle or script-paused
    // only), same as Start/Stop — and while a finish is already running.
    if (orgasmBtn) orgasmBtn.disabled = paused || scriptDrivingSeen || mode === null || mode === 'orgasm';
    if (orgasmHeaderBtn) orgasmHeaderBtn.disabled = paused || scriptDrivingSeen || mode === null || mode === 'orgasm';
  }

  // Compile the current behavior at the current arousal and hand it to the
  // device as a fresh direct-motion session — a fresh 5-minute loop every
  // time. With keepPhase, the new loop starts at the current phase (mod the
  // new length) so an in-flight regeneration doesn't rewind the gesture
  // timeline; with seam, a freshly compiled loop takes over where the last
  // one played out. Both crossfade from the device's real position onto the
  // new trajectory.
  function startBehaviorLoop(opts) {
    cancelRegen();
    const preset = behaviors.find((p) => p.id === behaviorSelId);
    if (!preset) {
      return;
    }
    let compiled;
    try {
      compiled = compileBehavior(preset.behavior, getArousal(), LOOP_MS, deviceProfile);
    } catch (e) {
      // A mid-loop regeneration failure would leave the UI claiming playback
      // with nothing following it — go back to idle.
      stopPlayback();
      return;
    }
    if (!compiled.actions || compiled.actions.length === 0) {
      stopPlayback();
      return;
    }
    // Scale into the limited stroke range (Range slider) before the seam /
    // crossfade / rebase machinery runs: the crossfade anchor is the
    // device's real position, already in scaled space, so the blend eases
    // from wherever the stroke is onto the limited trajectory.
    compiled.actions = scaleActions(compiled.actions);
    const period = compiled.actions[compiled.actions.length - 1].at;
    let actions = compiled.actions;
    let startPhase = 0;
    let crossfade = false;
    if (opts?.keepPhase) {
      // Mid-loop swap: continue at the current phase, and crossfade from the
      // device's real position onto the new trajectory so the change glides
      // instead of stopping and snapping.
      startPhase = clockPhase() % period;
      crossfade = true;
    } else if (opts?.resumePhaseMs != null || opts?.seam) {
      // Re-entering from a pause: continue at the phase that was
      // interrupted. Seam: a freshly compiled loop takes over at the top.
      // Either way, crossfade from the device's real position onto the new
      // trajectory.
      startPhase = (opts?.resumePhaseMs ?? 0) % period;
      crossfade = true;
    }
    if (crossfade) {
      const anchor = devicePosNow() ?? (curActions ? posAt(curActions, startPhase) : null);
      if (anchor != null) actions = withCrossfade(compiled.actions, startPhase, anchor);
    }
    // motion.direct points are "ms from now": rebase the track so the start
    // phase lands at 0; the stroke glides from wherever it is onto the first
    // remaining point.
    const playActions = rebaseFrom(actions, startPhase);
    setGestureTrack(compiled.gestures, period);
    mode = 'behavior';
    paused = false;
    forcedStop = false; // starting again clears the notice
    updateTransportButtons();
    const res = beginDirect({
      kind: 'behavior',
      actions: playActions,
      track: actions, // pre-rebase, absolute from loop start (crossfade anchors)
      startPhaseMs: startPhase,
    });
    if (res === 'failed' && mode === 'behavior') stopPlayback();
  }

  playBtn.onclick = (e) => {
    // The button sits inside the collapsible header — don't let the click
    // bubble up and toggle the box.
    e.stopPropagation();
    // Playing (behavior or finish): the button is Stop — end the motion.
    if (mode !== null && !paused) stopPlayback();
    else if (paused) resumeBehavior();
    else if (mode === null) startBehaviorLoop();
  };
  pauseBtn.onclick = () => pauseBehavior();

  // Pause: motion.direct has no pause — record the phase, then stop the
  // stroke where it is (the device holds still, the pattern stays in place).
  // The pending play() resolves 'stopped', which the result handler ignores
  // while paused. Resume re-enters through startBehaviorLoop at the saved
  // phase, crossfading from the held position onto the fresh trajectory.
  function pauseBehavior() {
    if (mode !== 'behavior' || paused || !direct) {
      return;
    }
    cancelRegen();
    phaseMs = clockPhase();
    paused = true;
    try {
      direct.stop();
    } catch (e) {
      // handle may already be gone
    }
    updateTransportButtons();
  }

  function resumeBehavior() {
    if (!paused || mode === null) return;
    const phase = phaseMs;
    paused = false;
    if (!direct) {
      // Lost the stroke while paused (Stop / panic): fall back to idle
      // rather than resuming into nothing.
      stopPlayback();
      return;
    }
    startBehaviorLoop({ resumePhaseMs: phase });
  }

  // Slide the stroke from wherever it is to the user's saved rest position
  // (motion.rest(), API 14) over REST_GLIDE_MS, then hand it back — instead
  // of dropping the stroke and letting the device snap to rest. If the rest
  // position or the current position is unknown, or the stroke is already at
  // rest, fall back to stopping and releasing at once.
  function glideToRest(d) {
    let rest = null;
    try {
      const r = ctx.motion.rest?.();
      if (r && typeof r.L0 === 'number' && isFinite(r.L0)) rest = clampNum(r.L0, 0, 1);
    } catch (err) {
      /* no rest readout on this host */
    }
    const cur = devicePosNow(); // 0-100
    if (rest == null || cur == null || Math.abs(cur / 100 - rest) < 0.005) {
      try {
        d.stop(); // hold where it is …
      } catch (err) {
        /* the handle may already be gone */
      }
      try {
        d.release(); // … and hand the stroke back
      } catch (err) {
        /* ignore */
      }
      return;
    }
    // move() glides from wherever the stroke is to `rest` over REST_GLIDE_MS.
    // The loop's own play() promise was already invalidated by stopPlayback's
    // generation bump, so nothing else reacts to this replacement. When the
    // glide settles — done, or cut short by a new session taking the stroke
    // over — the handle is released; release() on an ended handle is a no-op.
    try {
      d.move(rest, REST_GLIDE_MS)
        .then(() => {
          try {
            d.release();
          } catch (err) {
            /* already gone */
          }
        })
        .catch(() => {
          try {
            d.release();
          } catch (err) {
            /* ignore */
          }
        });
    } catch (err) {
      // The handle refused the move (e.g. it already ended): let go at once.
      try {
        d.stop();
      } catch (e2) {
        /* ignore */
      }
      try {
        d.release();
      } catch (e2) {
        /* ignore */
      }
    }
  }

  // Tear down whatever is playing and return to idle (any pending play()
  // result goes stale via the generation bump). A plugin-initiated stop (no
  // reason) slides the stroke gently back to the user's rest position before
  // handing the Manual source back (glideToRest). An optional reason lets go
  // at once — used when the session ended underneath us
  // (panic, Motion-panel Stop, another source took over, …).
  function stopPlayback(reason) {
    cancelRegen();
    const d = direct;
    directGen++; // any in-flight play() result for this cycle goes stale
    direct = null;
    if (d) {
      if (reason) {
        // The session ended underneath us: let go at once — where the device
        // settles from here is the host's call, not ours.
        try {
          d.stop(); // hold where it is …
        } catch (err) {
          /* the handle may already be gone */
        }
        try {
          d.release(); // … and hand the stroke back
        } catch (err) {
          /* ignore */
        }
      } else {
        glideToRest(d);
      }
    }
    paused = false;
    mode = null;
    curActions = null;
    orgasmBehavior = null;
    orgasmIsRuin = false;
    updateOgGestureList(); // restore the finish-mode capsule list ("Base")
    clearGestureTrack();
    const scriptBlock = scriptDrivingSeen;
    if (orgasmBtn) orgasmBtn.disabled = scriptBlock;
    if (orgasmHeaderBtn) orgasmHeaderBtn.disabled = scriptBlock;
    updateTransportButtons();
  }

  bhSelect.onchange = () => {
    const entry = behaviors.find((p) => p.id === bhSelect.value);
    if (!entry) return;
    behaviorSelId = entry.id;
    ctx.storage.set('behaviorId', entry.id);
    // Pair the orgasm preset with the same name as the chosen behavior, when
    // one exists; otherwise the current orgasm selection is left alone.
    if (!ogLocked) {
      const match = orgasms.find((p) => p.name === entry.name);
      if (match) {
        orgasmSelId = match.id;
        ogSelect.value = match.id;
        ctx.storage.set('orgasmId', match.id);
      }
    }
    syncOgNameCap();
    syncGNameCap();
    updateGestureList();
    // Swap in the new behavior immediately only if one is already looping;
    // otherwise (idle, paused, or mid-finish) wait for the Start button.
    if (mode === 'behavior' && !paused) startBehaviorLoop();
  };

  // Highlight the preset capsule matching the current value, if any.
  function updateArousalPresetHighlight() {
    arousalPresetBtns.forEach((btn, i) => {
      btn.classList.toggle('bh-arousal-preset-active', Number(arousalSlider.value) === AROUSAL_PRESETS[i]);
    });
  }
  updateArousalPresetHighlight(); // initial state (starts at 0%)

  arousalSlider.oninput = () => {
    arousalValue.textContent = `${arousalSlider.value}%`;
    updateArousalPresetHighlight();
    updateGestureList();
  };

  // Mousewheel anywhere in the arousal row adjusts arousal (scroll up =
  // increase) — including the empty space left and right of the slider, up
  // to the edges of the box the row fills. Fires the same input/change
  // events as dragging, so the % readout updates and a running behavior
  // recompiles.
  // Acceleration: after the first few ticks (WHEEL_ACCEL_DELAY) within
  // 400 ms, consecutive wheel ticks ramp the step up by 1% each
  // (2% → 3% → 4% … capped at 6% per tick); a pause resets it.
  const WHEEL_BASE_STEP = 2;
  const WHEEL_ACCEL_PER_TICK = 1;
  const WHEEL_MAX_STEP = 6;
  const WHEEL_ACCEL_DELAY = 6; // ticks at base speed before ramping starts
  const WHEEL_ACCEL_WINDOW_MS = 400;
  let wheelStreak = 0;
  let wheelLastTs = 0;
  let wheelDir = 0;
  arousalRow.addEventListener('wheel', (e) => {
    if (paused) return; // inactive while paused — leave the value (and native scrolling) alone
    e.preventDefault();
    const now = performance.now();
    const dir = e.deltaY < 0 ? 1 : -1;
    // Reset the streak (and thus the accel delay) on a direction change or
    // after a pause; only same-direction ticks within the window accumulate.
    if (dir !== wheelDir || now - wheelLastTs > WHEEL_ACCEL_WINDOW_MS) wheelStreak = 0;
    wheelDir = dir;
    wheelStreak += 1;
    wheelLastTs = now;
    const accelTicks = Math.max(0, wheelStreak - WHEEL_ACCEL_DELAY);
    const step = Math.min(WHEEL_MAX_STEP, WHEEL_BASE_STEP + WHEEL_ACCEL_PER_TICK * accelTicks);
    const next = Math.min(100, Math.max(0, Number(arousalSlider.value) + (e.deltaY < 0 ? step : -step)));
    if (next === Number(arousalSlider.value)) return;
    arousalSlider.value = String(next);
    arousalSlider.dispatchEvent(new Event('input'));
    arousalSlider.dispatchEvent(new Event('change'));
  }, { passive: false });
  // Double-click anywhere in the arousal row — the slider or the empty
  // space left/right of it — jumps straight to 100%, mirroring the wheel
  // regions. Fires the same input/change events as dragging, so the readout
  // updates and a running behavior regenerates and swaps its script.
  arousalRow.addEventListener('dblclick', () => {
    if (paused) return; // inactive while paused — leave the value alone
    if (arousalSlider.value === '100') return;
    arousalSlider.value = '100';
    arousalSlider.dispatchEvent(new Event('input'));
    arousalSlider.dispatchEvent(new Event('change'));
  });
  arousalSlider.onchange = () => {
    // Regenerate with the new arousal while looping (not while paused — the
    // paused timeline stays exactly as it was until resume or restart). The
    // swap waits for the changes to settle (see scheduleRegen) so a drag or
    // wheel streak compiles once, and keeps the current phase.
    if (mode === 'behavior' && !paused && behaviors.find((p) => p.id === behaviorSelId)) {
      scheduleRegen();
    }
  };

  // Orgasm section
  const ogSelect = document.createElement('select');
  rebuildOptions(ogSelect, orgasms);

  // Lock toggle beside the dropdown: while locked, picking a behavior does not
  // change the orgasm mode. State is saved and restored with the rest.
  const ogLockBtn = document.createElement('button');
  ogLockBtn.type = 'button';
  ogLockBtn.className = 'bh-og-lock';
  function renderOgLock() {
    ogLockBtn.textContent = '';
    ogLockBtn.append(carbonIcon(ogLocked ? 'locked' : 'unlocked', 14));
    ogLockBtn.classList.toggle('bh-og-lock-on', ogLocked);
    ogLockBtn.setAttribute('aria-pressed', String(ogLocked));
    ogLockBtn.title = ogLocked
      ? 'Finish mode locked — changing the behavior keeps it. Click to unlock.'
      : 'Finish mode unlocked — changing the behavior picks the matching mode. Click to lock.';
  }
  ogLockBtn.onclick = () => {
    ogLocked = !ogLocked;
    // Unlocking re-pairs: match the finish mode to the current behavior, if
    // one exists (same pairing the behavior dropdown performs).
    if (!ogLocked) {
      const behaviorName = behaviors.find((p) => p.id === behaviorSelId)?.name;
      const match = orgasms.find((p) => p.name === behaviorName);
      if (match) {
        orgasmSelId = match.id;
        ogSelect.value = match.id;
        ctx.storage.set('orgasmId', match.id);
      }
    }
    renderOgLock();
    updateTransportButtons();
    syncOgNameCap();
    ctx.storage.set('ogLocked', ogLocked);
  };
  renderOgLock();

  const ogRow = document.createElement('div');
  ogRow.className = 'bh-row bh-og-row';
  ogRow.append(ogSelect, ogLockBtn);

  // Header mirror of the Finish button, shown only while the Finish Mode box
  // is collapsed (created below, once the box exists; see .bh-box-header .bh-btn).
  let orgasmHeaderBtn = null;

  const orgasmBtn = document.createElement('button');
  orgasmBtn.className = 'bh-orgasm-btn';
  orgasmBtn.textContent = 'Finish';

  orgasmBtn.onclick = () => {
    const selected = orgasms.find((p) => p.id === orgasmSelId);
    if (!selected) {
      return;
    }
    // Ruin chance: when the Ruin toggle is on with a chance above 0, a roll
    // against the slider value may replace the selected finish mode with the
    // Ruin pattern (chance N => N% odds).
    let preset = selected;
    let isRuin = false;
    if (ruinOn && ruinChance > 0 && Math.random() * 100 < ruinChance) {
      preset = ruinPreset(deviceProfile);
      isRuin = true;
    }
    // Edgy bakes the finish from the device's live position (lastPosition),
    // so the sequence continues from wherever the stroke actually is instead
    // of snapping back to a fixed 50. Match that: prefer the freshest live
    // reading, fall back to the running script's position at the current
    // phase, then to 50 when there is nothing to read.
    let startPosition = devicePosNow();
    if (startPosition == null && mode !== null && curActions) {
      startPosition = posAt(curActions, clockPhase());
    }
    // Live reads come back in scaled (command) space; convert to pattern
    // space so the finish bakes around where the stroke actually is and
    // re-scales onto the same spot (see toPatternPos). The 50 fallback is a
    // pattern-space default, not a read, so it passes through as-is.
    if (startPosition != null) startPosition = toPatternPos(startPosition);
    else startPosition = 50;
    let compiled;
    try {
      compiled = compileOrgasm(preset.behavior, ORGASM_TAIL_MS, deviceProfile, startPosition);
    } catch (e) {
      return;
    }
    if (!compiled) {
      return;
    }
    if (!compiled.actions || compiled.actions.length === 0) {
      return;
    }
    // Scale into the limited stroke range (Range slider) — the same mapping
    // the behavior loops use.
    compiled.actions = scaleActions(compiled.actions);
    // Stop whatever is looping (a behavior loop or an earlier finish) — with a
    // reason, so the old session is released at once and the glide-to-rest
    // move doesn't race the finish's immediate play() (a fresh bake starts
    // from the device's live position anyway). The finish plays its baked
    // track, then keeps re-baking its tail from the device's position until
    // the user stops it (see continueOrgasmTail).
    stopPlayback('restart');
    mode = 'orgasm';
    paused = false;
    orgasmBehavior = preset.behavior;
    orgasmIsRuin = isRuin;
    updateOgGestureList(); // ruin shows the renamed base capsule only
    updateTransportButtons();
    setGestureTrack(compiled.gestures, 0);
    highlightActiveGesture();
    // Keep the button inactive while the finish runs — its tail continues
    // until the user stops it, and stopPlayback re-enables the button then.
    orgasmBtn.disabled = true;
    if (orgasmHeaderBtn) orgasmHeaderBtn.disabled = true;
    const res = beginDirect({ kind: 'orgasm', actions: compiled.actions, startPhaseMs: 0 });
    // 'done' (the track played out) and 'released'/'stopped' are handled by
    // handleDirectResult; a failed hand-over goes back to idle here, which
    // re-enables the button.
    if (res === 'failed' && mode === 'orgasm') stopPlayback();
  };

  // Import section
  // Hidden native picker; a styled button below opens it (the browser's own
  // "choose files / no file chosen" text can't be changed).
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.edgy,.json,application/json';
  fileInput.multiple = true;
  fileInput.className = 'bh-file';
  fileInput.style.display = 'none';
  const chooseBtn = document.createElement('button');
  chooseBtn.type = 'button';
  chooseBtn.className = 'bh-btn';
  chooseBtn.textContent = 'Import .edgy Files';
  // showPicker() is the explicit file-picker API; fall back to click() for older hosts.
  chooseBtn.onclick = () => {
    try {
      fileInput.showPicker();
    } catch (e) {
      fileInput.click();
    }
  };
  const manageBtn = document.createElement('button');
  manageBtn.className = 'bh-btn';
  manageBtn.textContent = 'Manage Imported';
  manageBtn.onclick = showManageReview;

  // Items are classified by content: funscript-orgasm-flagged items (and v1
  // combo presets) go to the Orgasm list, everything else to the Behavior
  // list. Parsing only collects candidates — nothing is added to the lists
  // until the review overlay's "Import" button is pressed.
  // Edgy's parseBehaviorFile/parseOrgasmDefFile validation: the file's version
  // must be an integer >= 1 (missing or non-integer -> invalidFile, skipped);
  // a version above the known range means "requires a newer version of The
  // Edgy" (behavior files cap at 2, funscript-orgasm files at 1).
  // Returns 'ok', 'invalidFile' or 'versionTooNew' (Edgy's error codes; the
  // import overlay shows their messages).
  function validateVersion(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return 'invalidFile';
    const v = json.version;
    if (!Number.isInteger(v) || v < 1) return 'invalidFile';
    if (json.type === 'funscript-orgasms') return v > 1 ? 'versionTooNew' : 'ok';
    return v > 2 ? 'versionTooNew' : 'ok';
  }

  const IMPORT_ERROR_MESSAGES = {
    invalidFile: 'Invalid file format',
    versionTooNew: 'This file requires a newer version of this plugin',
  };

  // Edgy's structural validation (parseBehaviorFile/parseOrgasmDefFile):
  // behaviors must be a non-empty array; each item needs string name + id.
  // Behavior files additionally require each item to have channels or
  // velocityCurve arrays; funscript-orgasm items only need name/id.
  // Returns the items, or null (invalidFile).
  function validateItems(json) {
    if (!Array.isArray(json.behaviors) || json.behaviors.length === 0) return null;
    const isFunscript = json.type === 'funscript-orgasms';
    for (const item of json.behaviors) {
      if (!item || typeof item !== 'object') return null;
      if (typeof item.name !== 'string' || typeof item.id !== 'string') return null;
      if (!isFunscript && !Array.isArray(item.channels) && !Array.isArray(item.velocityCurve)) {
        return null;
      }
    }
    return json.behaviors;
  }

  async function scanFiles(files) {
    const candidates = []; // {kind: 'behavior'|'orgasm', item}
    const errors = []; // {name, message} per failed file
    for (const file of files) {
      let json;
      try {
        json = JSON.parse(await file.text());
      } catch (e) {
        errors.push({ name: file.name ?? 'file', message: IMPORT_ERROR_MESSAGES.invalidFile });
        continue;
      }
      const ver = validateVersion(json);
      if (ver !== 'ok') {
        errors.push({ name: file.name ?? 'file', message: IMPORT_ERROR_MESSAGES[ver] });
        continue;
      }
      const items = validateItems(json);
      if (!items) {
        errors.push({ name: file.name ?? 'file', message: IMPORT_ERROR_MESSAGES.invalidFile });
        continue;
      }
      // Gesture pool for gestureIds references: union of all items' gestures.
      const pool = [];
      for (const item of items) {
        for (const g of [...(item.gestures ?? []), ...(item.orgasmGestures ?? [])]) {
          if (g && !pool.some((p) => p.id === g.id)) pool.push(g);
        }
      }
      for (const item of items) {
        const resolved = resolveGestureRefs(item, pool);
        if (resolved.isFunscriptOrgasm === true) {
          candidates.push({ kind: 'orgasm', item });
        } else {
          candidates.push({ kind: 'behavior', item });
          const flat = flattenStroke(migrateBehaviorToChannels(resolved));
          if (flat.orgasmVelocityCurve) {
            // v1 combo presets double as orgasm definitions.
            candidates.push({ kind: 'orgasm', item });
          }
        }
      }
    }
    return { candidates, errors };
  }

  // Review overlay (styled like the welcome overlay): every candidate with a
  // checkbox (checked by default); "Import" adds the checked ones and
  // persists them in one step.
  let importOverlayEl = null;
  let importOverlayKey = null;
  function hideImportReview() {
    if (!importOverlayEl) return;
    if (importOverlayKey) window.removeEventListener('keydown', importOverlayKey);
    importOverlayEl.remove();
    importOverlayEl = null;
    importOverlayKey = null;
    if (!welcomeEl && !manageOverlayEl) root.classList.remove('bh-overlay-open');
  }

  function showImportReview(candidates, errors = []) {
    hideImportReview();
    const el = document.createElement('div');
    el.className = 'bh-import-overlay';
    const title = document.createElement('h3');
    title.textContent = 'What would you like to import?';
    const list = document.createElement('div');
    list.className = 'bh-import-list';
    const rows = [];
    const addSection = (headingText, kind) => {
      const section = candidates.filter((c) => c.kind === kind);
      if (section.length === 0) return;
      const heading = document.createElement('label');
      heading.className = 'bh-import-heading';
      const allCb = document.createElement('input');
      allCb.type = 'checkbox';
      allCb.checked = true;
      // "[All]" toggles every checkbox of this section's type.
      allCb.onchange = () => {
        for (const r of rows) if (r.kind === kind) r.cb.checked = allCb.checked;
      };
      heading.append(allCb, document.createTextNode(` ${headingText}`));
      list.appendChild(heading);
      for (const { item } of section) {
        const label = document.createElement('label');
        label.className = 'bh-import-item';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        const name = document.createElement('span');
        const presetName = item.name ?? item.id ?? 'Untitled';
        name.textContent = presetName;
        label.append(cb, name);
        // Flag presets whose name (the unique id) matches an existing entry —
        // importing them would overwrite it.
        const existing = kind === 'orgasm' ? orgasms : behaviors;
        if (existing.some((p) => p.name === presetName)) {
          const warn = document.createElement('span');
          warn.className = 'bh-import-warn';
          warn.textContent = ' - Already exists. Overwrite?';
          label.appendChild(warn);
        }
        list.appendChild(label);
        rows.push({ cb, kind, item });
      }
    };
    addSection('Behaviors', 'behavior');
    addSection('Finish Modes', 'orgasm');
    const btn = document.createElement('button');
    btn.className = 'bh-btn bh-btn-active';
    btn.textContent = 'Import';
    btn.onclick = async () => {
      for (const { cb, kind, item } of rows) {
        if (cb.checked) addPreset(kind === 'orgasm' ? orgasms : behaviors, item, 'imported');
      }
      // Refresh selects.
      rebuildOptions(bhSelect, behaviors);
      rebuildOptions(ogSelect, orgasms);
      // Sync the id-based selections to the dropdowns (first-import defaults to
      // the first entry), so playback and the gesture lists follow the select.
      behaviorSelId = bhSelect.value || null;
      orgasmSelId = ogSelect.value || null;
      updateImportNote();
      updateGestureList();
      updateTransportButtons(); // the list length gates Start in updateTransportButtons
      hideImportReview();
      try {
        await persistImports(); // persist the checked imports immediately
      } catch (e) {
        /* they stay in memory */
      }
    };
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'bh-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.onclick = hideImportReview;
    const btnRow = document.createElement('div');
    btnRow.className = 'bh-import-btn-row';
    btnRow.append(btn, cancelBtn);
    el.append(title, list, btnRow);
    if (errors.length > 0) {
      const heading = document.createElement('label');
      heading.className = 'bh-import-heading';
      heading.textContent = 'Failed imports';
      el.appendChild(heading);
      const listEl = document.createElement('ol');
      listEl.className = 'bh-import-errors';
      for (const { name, message } of errors) {
        const li = document.createElement('li');
        li.textContent = `${name} failed to import: ${message}`;
        listEl.appendChild(li);
      }
      el.appendChild(listEl);
    }
    importOverlayKey = (e) => {
      if (e.key === 'Escape') hideImportReview();
    };
    window.addEventListener('keydown', importOverlayKey);
    // Show the whole message: scroll the panel back to its top (the scroll
    // container is the element wrapping the root; see the panel's mount).
    root.parentElement?.scrollTo({ top: 0 });
    importOverlayEl = el;
    root.classList.add('bh-overlay-open');
    root.appendChild(el);
  }

  // Options are shown sorted alphabetically by name; each option's value is
  // the preset's id, so the selection survives list reorders/length changes.
  function rebuildOptions(select, list) {
    const prev = select.value;
    select.innerHTML = '';
    const entries = [...list];
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    for (const p of entries) select.appendChild(new Option(`${p.icon} ${p.name}`, String(p.id)));
    // Keep the selection sensible after rebuild.
    select.value = entries.some((p) => String(p.id) === prev) ? prev : String(entries[0]?.id ?? '');
  }

  const importNote = document.createElement('div');
  importNote.className = 'bh-note';
  // "N behaviors · M finish modes": totals per list.
  function updateImportNote() {
    importNote.textContent = `${behaviors.length} behaviors · ${orgasms.length} finish modes`;
  }
  updateImportNote();

  fileInput.onchange = async () => {
    const files = Array.from(fileInput.files ?? []);
    fileInput.value = '';
    const { candidates, errors } = await scanFiles(files);
    if (candidates.length > 0) showImportReview(candidates, errors);
    else if (errors.length > 0) showImportErrors(errors);
  };

  // Error overlay: which file failed and why, with a single close button.
  let importErrorEl = null;
  let importErrorKey = null;
  function hideImportErrors() {
    if (!importErrorEl) return;
    if (importErrorKey) window.removeEventListener('keydown', importErrorKey);
    importErrorEl.remove();
    importErrorEl = null;
    importErrorKey = null;
    if (!welcomeEl && !manageOverlayEl) root.classList.remove('bh-overlay-open');
  }
  function showImportErrors(errors) {
    hideImportErrors();
    const el = document.createElement('div');
    el.className = 'bh-import-overlay';
    const title = document.createElement('h3');
    title.textContent = 'Failed to import';
    el.appendChild(title);
    for (const { name, message } of errors) {
      const row = document.createElement('div');
      row.className = 'bh-import-item';
      row.textContent = `${name}: ${message}`;
      el.appendChild(row);
    }
    const btnRow = document.createElement('div');
    btnRow.className = 'bh-import-btn-row';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'bh-btn bh-btn-active';
    closeBtn.textContent = 'Close';
    closeBtn.onclick = hideImportErrors;
    btnRow.appendChild(closeBtn);
    el.appendChild(btnRow);
    importErrorKey = (e) => {
      if (e.key === 'Escape') hideImportErrors();
    };
    window.addEventListener('keydown', importErrorKey);
    root.parentElement?.scrollTo({ top: 0 });
    root.classList.add('bh-overlay-open');
    root.appendChild(el);
    importErrorEl = el;
  }

  // Manage Imported overlay: lists every imported preset with checkboxes and
  // a two-click-to-confirm "Delete" button that removes the checked entries
  // and closes the overlay.
  let manageOverlayEl = null;
  let manageOverlayKey = null;
  let manageArmTimer = null;

  function hideManageReview() {
    if (!manageOverlayEl) return;
    if (manageOverlayKey) window.removeEventListener('keydown', manageOverlayKey);
    if (manageArmTimer) clearTimeout(manageArmTimer);
    manageOverlayEl.remove();
    manageOverlayEl = null;
    manageOverlayKey = null;
    manageArmTimer = null;
    if (!welcomeEl && !importOverlayEl) root.classList.remove('bh-overlay-open');
  }

  function showManageReview() {
    hideManageReview();
    const el = document.createElement('div');
    el.className = 'bh-import-overlay';
    const title = document.createElement('h3');
    title.textContent = 'What would you like to delete?';
    const list = document.createElement('div');
    list.className = 'bh-import-list';
    const rows = [];
    const addSection = (headingText, source) => {
      const section = source.filter((p) => p.source === 'imported');
      if (section.length === 0) return;
      const heading = document.createElement('label');
      heading.className = 'bh-import-heading';
      const allCb = document.createElement('input');
      allCb.type = 'checkbox';
      const sectionRows = [];
      allCb.onchange = () => {
        for (const r of sectionRows) r.cb.checked = allCb.checked;
      };
      heading.append(allCb, document.createTextNode(` ${headingText}`));
      list.appendChild(heading);
      for (const p of section) {
        const label = document.createElement('label');
        label.className = 'bh-import-item';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        const name = document.createElement('span');
        name.textContent = p.name;
        label.append(cb, name);
        list.appendChild(label);
        sectionRows.push({ cb, entry: p });
        rows.push({ cb, entry: p, source });
      }
    };
    addSection('Behaviors', behaviors);
    addSection('Finish Modes', orgasms);
    const delBtn = document.createElement('button');
    delBtn.className = 'bh-btn bh-btn-active';
    delBtn.textContent = 'Delete';
    const delText = delBtn.lastChild;
    const disarm = () => {
      if (manageArmTimer) clearTimeout(manageArmTimer);
      manageArmTimer = null;
      delText.nodeValue = ' Delete';
      delBtn.classList.remove('armed');
    };
    delBtn.onclick = () => {
      const checked = rows.filter((r) => r.cb.checked);
      if (checked.length === 0) return;
      if (!delBtn.classList.contains('armed')) {
        delBtn.classList.add('armed');
        delText.nodeValue = ' Click again to confirm';
        manageArmTimer = setTimeout(disarm, 4000);
        return;
      }
      disarm();
      for (const { entry, source } of checked) {
        const i = source.indexOf(entry);
        if (i >= 0) source.splice(i, 1);
      }
      if (!behaviors.some((p) => p.id === behaviorSelId)) behaviorSelId = behaviors[0]?.id ?? null;
      if (!orgasms.some((p) => p.id === orgasmSelId)) orgasmSelId = orgasms[0]?.id ?? null;
      ctx.storage.set('behaviorId', behaviorSelId);
      ctx.storage.set('orgasmId', orgasmSelId);
      rebuildOptions(bhSelect, behaviors);
      rebuildOptions(ogSelect, orgasms);
      bhSelect.value = String(behaviorSelId ?? '');
      ogSelect.value = String(orgasmSelId ?? '');
      updateImportNote();
      updateGestureList();
      updateTransportButtons();
      syncOgNameCap();
      syncBhNameCap();
      syncGNameCap();
      hideManageReview();
      persistImports().catch(() => {});
    };
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'bh-btn';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.onclick = hideManageReview;
    const btnRow = document.createElement('div');
    btnRow.className = 'bh-import-btn-row';
    btnRow.append(delBtn, cancelBtn);
    el.append(title, list, btnRow);
    manageOverlayKey = (e) => {
      if (e.key === 'Escape') hideManageReview();
    };
    window.addEventListener('keydown', manageOverlayKey);
    root.parentElement?.scrollTo({ top: 0 });
    manageOverlayEl = el;
    root.classList.add('bh-overlay-open');
    root.appendChild(el);
  }

  ogSelect.onchange = () => {
    orgasmSelId = ogSelect.value;
    ctx.storage.set('orgasmId', orgasmSelId);
    syncOgNameCap();
    updateOgGestureList();
  };

  // ----- stroke range (the "Range" slider) -----
  // Limits the top of the stroke — the bottom stays pinned at 0% — the same
  // way playhound's device-tab axis range limits each axis (lo + pos *
  // (hi - lo), with lo held at 0). Every compiled position is scaled by
  // range/100 on its way to the device; see rangeScale / scaleActions /
  // toPatternPos in the playback section. The row itself is appended into the
  // Behavior box below the arousal controls (the gesture capsules now live in
  // the Gestures box). The slider stays active even while paused — a mid-pause change persists and
  // takes effect at the next resume/re-bake. A single row with a label, a
  // horizontal slider and a live value readout — same treatment as the Ruin
  // chance row. The value persists via ctx.storage (restored in
  // restorePersisted()).
  const midGroup = document.createElement('div');
  midGroup.className = 'bh-group-box';
  const midRow = document.createElement('div');
  midRow.className = 'bh-ruin-chance';
  const midLabel = document.createElement('span');
  midLabel.className = 'bh-ruin-chance-label';
  midLabel.textContent = 'Range';
  const midValue = document.createElement('span');
  midValue.className = 'bh-hold-value';
  midValue.textContent = '100%';
  const midSlider = document.createElement('input');
  midSlider.type = 'range';
  midSlider.className = 'bh-hold-slider';
  midSlider.min = '0';
  midSlider.max = '100';
  midSlider.step = '1';
  midSlider.value = '100';
  midSlider.title = 'Stroke range — top of the stroke (0–100%), bottom stays at 0%';
  let range = 100;
  // Mousewheel support: one wheel notch steps the slider by 5 (scroll up to
  // raise, scroll down to lower), mirroring a drag. preventDefault stops the
  // page from scrolling while the cursor is over the slider.
  midSlider.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
      if (!dir) return;
      const step = 5;
      midSlider.value = String(
        Math.max(
          Number(midSlider.min),
          Math.min(Number(midSlider.max), Number(midSlider.value) + dir * step),
        ),
      );
      midSlider.dispatchEvent(new Event('input'));
      midSlider.dispatchEvent(new Event('change'));
    },
    { passive: false },
  );
  midSlider.oninput = () => {
    // Live readout while dragging; the committed value is persisted on change.
    midValue.textContent = `${midSlider.value}%`;
  };
  midSlider.onchange = () => {
    range = Math.max(0, Math.min(100, Math.round(Number(midSlider.value)) || 0));
    midSlider.value = String(range);
    midValue.textContent = `${range}%`;
    ctx.storage.set('range', range);
    // Regenerate with the new range while a behavior is looping or a finish
    // is running. The swap waits for the changes to settle (see scheduleRegen)
    // and crossfades from the device's real position onto the newly limited
    // trajectory; a running finish re-bakes its tail from the live position.
    // While paused (behavior only) the value still persists — the paused
    // pattern stays put and picks the new range up at the next resume, which
    // recompiles and re-scales. Ruin finishes are one-shot, so a range change
    // during one applies to the next finish.
    if (!paused && (mode === 'behavior' || mode === 'orgasm')) scheduleRegen();
  };
  midRow.append(midLabel, midSlider, midValue);
  midGroup.append(midRow);

  // ----- persistence -----

  // Write the imported-preset lists to storage (called by the review
  // overlay's "Import" button).
  function persistImports() {
    return ctx.storage.set('imported', {
      behaviors: behaviors.filter((p) => p.source === 'imported'),
      orgasms: orgasms.filter((p) => p.source === 'imported'),
    });
  }

  const importBtnRow = document.createElement('div');
  importBtnRow.className = 'bh-row';

  // ----- device profile -----
  // Physical speed limits of the device, applied to generated moves the same
  // way The Edgy does (see DEVICE_PROFILES / applyDeviceProfile near the top
  // of the file). Changes to a running behavior recompile at the next gesture
  // boundary; while idle they simply apply on the next Start/Finish.

  // Custom speeds live here even while another profile is selected, so
  // switching back to Custom restores what was entered (like The Edgy, whose
  // fields keep their values). Starter values for a first-time Custom
  // selection (40 / 150); saved values override these once restored.
  // Clearing either speed field restores its starter value on blur/change.
  let customMin = 40;
  let customMax = 150;
  let deviceProfile = profileById('custom'); // default: Custom (first-time users)

  // Label above the profile dropdown, styled like the box titles.
  const dpLabel = document.createElement('span');
  dpLabel.className = 'bh-label';
  dpLabel.textContent = 'Device Profile';

  const dpSelect = document.createElement('select');
  for (const p of DEVICE_PROFILES) dpSelect.appendChild(new Option(p.name, p.id));
  dpSelect.value = 'custom'; // first-time default; restorePersisted overrides if saved
  dpSelect.title = 'Physical speed limits of your device';

  const dpMinInput = document.createElement('input');
  dpMinInput.type = 'number';
  dpMinInput.min = '1';
  dpMinInput.max = '100';
  dpMinInput.step = '1';
  dpMinInput.value = String(customMin);
  const dpMaxInput = document.createElement('input');
  dpMaxInput.type = 'number';
  dpMaxInput.min = '100';
  dpMaxInput.max = '1000';
  dpMaxInput.step = '1';
  dpMaxInput.value = String(customMax);

  function dpField(labelText, input) {
    const wrap = document.createElement('label');
    wrap.className = 'bh-dp-field';
    const span = document.createElement('span');
    span.textContent = labelText;
    wrap.append(span, input);
    return wrap;
  }
  const dpCustomRow = document.createElement('div');
  dpCustomRow.className = 'bh-row';
  dpCustomRow.append(
    dpField('Min speed', dpMinInput),
    dpField('Max speed', dpMaxInput),
  );


  // Rebuild the active profile object from the UI.
  function refreshDeviceProfile() {
    const base = profileById(dpSelect.value);
    deviceProfile =
      base.id === 'custom'
        ? { ...base, minVelocityPctPerS: customMin, maxVelocityPctPerS: Math.max(customMax, customMin) }
        : base;
    // Every profile shows its numeric speeds in the boxes. (The boxes stay
    // inactive for all non-Custom profiles — updateTransportButtons handles
    // disabled.)
    dpMinInput.type = 'number';
    dpMaxInput.type = 'number';
    if (base.id === 'custom') {
      // Custom: the user's own values (kept across profile switches).
      dpMinInput.value = String(customMin);
      dpMaxInput.value = String(customMax);
    } else {
      // Handy v1 / v2: show the profile's own speeds. The fields stay
      // disabled (updateTransportButtons), so nothing can overwrite them.
      dpMinInput.value = String(base.minVelocityPctPerS);
      dpMaxInput.value = String(base.maxVelocityPctPerS);
    }
    // Sync the disabled state too: this is the only refresh point that runs
    // on mount, dropdown changes and restore — updateTransportButtons() alone
    // is only reached from the transport click handlers.
    updateTransportButtons();
  }
  function persistDeviceProfile() {
    ctx.storage.set('deviceProfile', { id: deviceProfile.id, min: customMin, max: customMax });
  }
  function deviceProfileChanged() {
    refreshDeviceProfile();
    persistDeviceProfile();
    // Regenerate and swap the script into a running behavior right away.
    if (mode === 'behavior' && !paused) scheduleRegen();
  }

  dpSelect.onchange = deviceProfileChanged;
  // The 1-100 / 100-1000 clamps are intentional (the HTML min/max attrs
  // enforce the same). Clearing a field restores its starter value (40 / 150).
  dpMinInput.onchange = () => {
    const v = Number(dpMinInput.value);
    customMin = dpMinInput.value === '' || !Number.isFinite(v) ? 40 : Math.max(1, Math.min(100, Math.round(v)));
    dpMinInput.value = String(customMin);
    deviceProfileChanged();
  };
  dpMaxInput.onchange = () => {
    const v = Number(dpMaxInput.value);
    customMax = dpMaxInput.value === '' || !Number.isFinite(v) ? 150 : Math.max(100, Math.min(1000, Math.round(v)));
    dpMaxInput.value = String(customMax);
    deviceProfileChanged();
  };
  refreshDeviceProfile();

  // Restore persisted state. storage.get() is async (IndexedDB), so imports
  // and selections are applied once the values arrive; on a stale index both
  // lists fall back to item 0.
  async function restorePersisted() {
    try {
      const [saved, sb, so, lock, dpSaved, ruinSaved, followSaved, rangeSaved] = await Promise.all([
        ctx.storage.get('imported'),
        ctx.storage.get('behaviorId'),
        ctx.storage.get('orgasmId'),
        ctx.storage.get('ogLocked'),
        ctx.storage.get('deviceProfile'),
        ctx.storage.get('ruin'),
        ctx.storage.get('followPause'),
        ctx.storage.get('range'),
      ]);
      ogLocked = lock === true;
      renderOgLock();
      for (const item of saved?.behaviors ?? []) {
        try {
          behaviors.push({ ...item, source: 'imported', behavior: migrateBehaviorToChannels(item.behavior) });
        } catch (e) {
          // skip bad imported behavior
        }
      }
      for (const item of saved?.orgasms ?? []) {
        try {
          // Strip the old " (orgasm)" suffix from names persisted by earlier versions.
          const name = typeof item.name === 'string' ? item.name.replace(/ \(orgasm\)$/, '') : item.name;
          orgasms.push({ ...item, name, source: 'imported', behavior: migrateBehaviorToChannels(item.behavior) });
        } catch (e) {
          // skip bad imported orgasm
        }
      }
      rebuildOptions(bhSelect, behaviors);
      rebuildOptions(ogSelect, orgasms);
      updateImportNote();

      behaviorSelId = behaviors.find((p) => p.id === sb)?.id ?? behaviors[0]?.id ?? null;
      orgasmSelId = orgasms.find((p) => p.id === so)?.id ?? orgasms[0]?.id ?? null;
      bhSelect.value = String(behaviorSelId ?? '');
      ogSelect.value = String(orgasmSelId ?? '');
      if (sb !== behaviorSelId) ctx.storage.set('behaviorId', behaviorSelId);
      if (so !== orgasmSelId) ctx.storage.set('orgasmId', orgasmSelId);

      // Device profile: validate the saved id, restore the custom speeds
      // (invalid/missing values fall back to the defaults above).
      const dpBase = profileById(typeof dpSaved?.id === 'string' ? dpSaved.id : 'custom');
      const dpMin = Number(dpSaved?.min);
      const dpMax = Number(dpSaved?.max);
      customMin = Number.isFinite(dpMin) ? Math.max(1, Math.min(100, Math.round(dpMin))) : customMin;
      customMax = Number.isFinite(dpMax) ? Math.max(100, Math.min(1000, Math.round(dpMax))) : customMax;
      dpMinInput.value = String(customMin);
      dpMaxInput.value = String(customMax);
      dpSelect.value = dpBase.id;
      refreshDeviceProfile();

      // Ruin: restore the saved on/off state and chance value (invalid/
      // missing values fall back to the defaults above).
      ruinOn = ruinSaved?.on === true;
      const ruinChanceSaved = Number(ruinSaved?.chance);
      ruinChance = Number.isFinite(ruinChanceSaved)
        ? Math.max(0, Math.min(100, Math.round(ruinChanceSaved)))
        : ruinChance;
      ruinSlider.value = String(ruinChance);
      ruinChanceValue.textContent = `${ruinChance}%`;
      renderRuin();

      // Range slider: restore the saved value (invalid/missing values fall
      // back to the default above).
      const rangeNum = Number(rangeSaved);
      range = Number.isFinite(rangeNum) ? Math.max(0, Math.min(100, Math.round(rangeNum))) : range;
      midSlider.value = String(range);
      midValue.textContent = `${range}%`;

      // Follow video: restore the saved on/off state (missing falls back to off).
      followPause = followSaved === true;
      renderFollowPause();

      updateGestureList();
      updateTransportButtons(); // an empty restored list disables Start
      syncOgNameCap();
      syncBhNameCap();
      syncGNameCap();
    } catch (e) {
      // ignore restore failures
    }
  }
  restorePersisted();

  // Collapsible boxes: behavior, gestures, orgasm, import.
  // Declared first: syncGNameCap reads it and can be called during mount
  // (updateTransportButtons -> updateGestureList) before the box's other
  // siblings are created below.
  const gesturesBox = makeCollapsibleBox('Gestures', {
    icon: 'activity',
    onCollapsedChange: () => syncGNameCap(),
  });
  const controlBox = makeCollapsibleBox('Behavior', {
    icon: 'flow',
    onCollapsedChange: () => syncBhNameCap(),
  });
  // Group the arousal slider and its percentage preset buttons into one
  // rounded inner box (same treatment as the finish-mode groups).
  const arousalGroup = document.createElement('div');
  arousalGroup.className = 'bh-group-box';
  arousalGroup.append(arousalRow);
  // The Range slider row (midGroup) is built earlier — see "stroke range"
  // above — and lands here below the arousal controls (the append order
  // below decides the layout).
  controlBox.body.append(bhSelect, arousalGroup, midGroup);
  // Gestures: the probability-list capsules get their own collapsible box,
  // kept right after the Behavior box they describe (same inner-group
  // treatment as the other boxes).
  const gestureGroup = document.createElement('div');
  gestureGroup.className = 'bh-group-box';
  gestureGroup.append(gestureListBox);
  gesturesBox.body.append(gestureGroup);
  // Name capsule for the Gestures box: shows the current behavior's first
  // gesture name (the loop is pre-compiled, so there's no per-move callback
  // to read a live gesture from).
  var gCapReady = false; // flip true once gesturesBox is initialized below
  const gNameCap = document.createElement('span');
  gNameCap.className = 'bh-og-cap';
  function syncGNameCap() {
    // TDZ guard: refreshDeviceProfile() runs syncGNameCap at mount, before
    // gesturesBox is initialized. `var` hoists (undefined at entry), so the
    // flag check is safe from the TDZ — a const/let would throw.
    if (!gCapReady) return;
    const collapsed = gesturesBox.body.classList.contains('bh-collapsed');
    // The gesture currently playing, from the live track (behavior loop OR
    // finish mode — the compiled track tags every move with its gesture).
    // Base strokes carry no name: nothing shows for them.
    const name = gestureShown || '';
    gNameCap.textContent = name;
    gNameCap.classList.add('bh-og-cap-hidden');
    if (!collapsed || !gNameCap.textContent) return;
    gNameCap.classList.remove('bh-og-cap-hidden'); // measure while visible
    const titleEl = gesturesBox.header.querySelector('.bh-label');
    const t = titleEl.getBoundingClientRect();
    const b = gesturesBox.header.getBoundingClientRect();
    const capW = gNameCap.offsetWidth;
    if (b.right - t.right - 12 < capW) gNameCap.classList.add('bh-og-cap-hidden');
  }
  window.addEventListener('resize', syncGNameCap);
  new ResizeObserver(syncGNameCap).observe(gesturesBox.header);
  gesturesBox.header.append(gNameCap);
  gCapReady = true;
  syncGNameCap();
  // Child box: capsules for the selected finish mode's orgasmGestures.
  const ogGestureGroup = document.createElement('div');
  ogGestureGroup.className = 'bh-group-box';
  ogGestureGroup.append(ogGestureListBox);
  gesturesBox.body.append(ogGestureGroup);
  // The Start/Stop transport toggle lives in the box header, right-aligned
  // on the title row (see the .bh-box-header .bh-btn CSS).
  // Name capsule: shows the selected behavior's name between the header
  // title and the transport button, but only while the box is collapsed AND
  // there is enough horizontal room for it (measured in syncBhNameCap below).
  const bhNameCap = document.createElement('span');
  bhNameCap.className = 'bh-og-cap';
  function syncBhNameCap() {
    const collapsed = controlBox.body.classList.contains('bh-collapsed');
    const sel = behaviors.find((p) => p.id === behaviorSelId);
    bhNameCap.textContent = sel?.name ?? '';
    bhNameCap.classList.add('bh-og-cap-hidden');
    if (collapsed && bhNameCap.textContent) {
      bhNameCap.classList.remove('bh-og-cap-hidden'); // measure while visible
      // Room between the title and the button (same logic as syncOgNameCap).
      const titleEl = controlBox.header.querySelector('.bh-label');
      const t = titleEl.getBoundingClientRect();
      const b = playBtn.getBoundingClientRect();
      const capW = bhNameCap.offsetWidth;
      if (b.left - t.right - 12 < capW) bhNameCap.classList.add('bh-og-cap-hidden');
    }
    // The button's auto margin follows the capsule: whichever element is
    // visible right-most keeps it (one at a time).
    playBtn.classList.toggle('bh-header-right', bhNameCap.classList.contains('bh-og-cap-hidden'));
  }
  window.addEventListener('resize', syncBhNameCap);
  new ResizeObserver(syncBhNameCap).observe(controlBox.header);
  syncBhNameCap();
  // Order matters: the capsule must come before the right-aligned button so
  // the button stays last (matches the Finish Mode header layout).
  controlBox.header.append(bhNameCap, playBtn);
  updateGestureList();

  const orgasmBox = makeCollapsibleBox('Finish Mode', {
    icon: 'fire',
    // Keep the header button's visibility in sync with the box state — this
    // also covers the deferred restore of a saved collapsed state.
    onCollapsedChange: (c) => {
      if (orgasmHeaderBtn) {
        orgasmHeaderBtn.classList.toggle('bh-header-btn-hidden', !c);
        // Expanded: the hidden mirror button regains the auto margin so it
        // keeps reserving the right slot (capsule is hidden then anyway).
        orgasmHeaderBtn.classList.toggle(
          'bh-header-right',
          ogNameCap.classList.contains('bh-og-cap-hidden'),
        );
      }
      syncOgNameCap();
    },
  });
  // Header "Finish" button: the big Finish button's look (.bh-orgasm-btn),
  // shrunk to fit the header row and right-aligned (see the
  // .bh-box-header .bh-orgasm-btn CSS), so the finish stays one click away
  // while the box is collapsed.
  orgasmHeaderBtn = document.createElement('button');
  orgasmHeaderBtn.type = 'button';
  orgasmHeaderBtn.className = 'bh-orgasm-btn';
  orgasmHeaderBtn.textContent = 'Finish';
  orgasmHeaderBtn.title = 'Finish';
  // Hidden (not removed) while expanded, so the header keeps a constant
  // height and the title doesn't shift up/down on collapse toggles.
  // Name capsule: shows the selected finish mode's name between the header
  // title and the button, but only while the box is collapsed AND there is
  // enough horizontal room for it (measured in syncOgNameCap below).
  const ogNameCap = document.createElement('span');
  ogNameCap.className = 'bh-og-cap';
  function syncOgNameCap() {
    const collapsed = orgasmBox.body.classList.contains('bh-collapsed');
    const sel = orgasms.find((p) => p.id === orgasmSelId);
    ogNameCap.textContent = sel?.name ?? '';
    ogNameCap.classList.add('bh-og-cap-hidden');
    if (collapsed && ogNameCap.textContent) {
      ogNameCap.classList.remove('bh-og-cap-hidden'); // measure while visible
      // Room between the title and the button. Both rects are in viewport
      // coordinates; offsetWidth is the capsule's own width (it no longer
      // stretches, so this is its natural width).
      const titleEl = orgasmBox.header.querySelector('.bh-label');
      const t = titleEl.getBoundingClientRect();
      const b = orgasmHeaderBtn.getBoundingClientRect();
      const capW = ogNameCap.offsetWidth;
      if (b.left - t.right - 12 < capW) ogNameCap.classList.add('bh-og-cap-hidden');
    }
    // The button's auto margin follows the capsule (see syncBhNameCap).
    orgasmHeaderBtn.classList.toggle(
      'bh-header-right',
      ogNameCap.classList.contains('bh-og-cap-hidden'),
    );
  }
  window.addEventListener('resize', syncOgNameCap);
  new ResizeObserver(syncOgNameCap).observe(orgasmBox.header);
  orgasmHeaderBtn.classList.add('bh-header-btn-hidden');
  syncOgNameCap();
  orgasmHeaderBtn.onclick = (e) => {
    // The button sits inside the collapsible header — don't let the click
    // bubble up and toggle the box.
    e.stopPropagation();
    // Reuse the main Finish handler; while a finish runs the main button is
    // disabled, and a disabled button ignores .click(), so both stay in sync.
    orgasmBtn.click();
  };
  orgasmBox.header.append(ogNameCap, orgasmHeaderBtn);
  // Group the Finish button and the mode dropdown + lock into one rounded
  // inner box so they read as a single unit (same treatment as the Ruin box
  // below).
  const orgasmGroup = document.createElement('div');
  orgasmGroup.className = 'bh-group-box';
  orgasmGroup.append(orgasmBtn, ogRow);
  orgasmBox.body.append(orgasmGroup);

  // Ruin: a rounded inner box below the finish-mode controls, with a
  // heading, an on/off switch, and — while the switch is on — a horizontal
  // "Chance" slider (0–100). Both the switch state and the chance value
  // persist via ctx.storage (restored in restorePersisted()).
  const ruinHead = document.createElement('div');
  ruinHead.className = 'bh-ruin-head';
  const ruinLabel = document.createElement('span');
  ruinLabel.className = 'bh-label';
  ruinLabel.textContent = 'Ruin';
  const ruinSwitch = document.createElement('button');
  ruinSwitch.type = 'button';
  ruinSwitch.className = 'bh-switch';
  ruinSwitch.setAttribute('role', 'switch');
  ruinSwitch.setAttribute('aria-checked', 'false');
  ruinSwitch.title = 'Turn Ruin on/off';
  ruinHead.append(ruinLabel, ruinSwitch);

  let ruinOn = false;
  let ruinChance = 50;
  const ruinChanceRow = document.createElement('div');
  ruinChanceRow.className = 'bh-ruin-chance';
  const ruinChanceLabel = document.createElement('span');
  ruinChanceLabel.className = 'bh-ruin-chance-label';
  ruinChanceLabel.textContent = 'Chance';
  const ruinChanceValue = document.createElement('span');
  ruinChanceValue.className = 'bh-hold-value';
  ruinChanceValue.textContent = `${ruinChance}%`;
  const ruinSlider = document.createElement('input');
  ruinSlider.type = 'range';
  ruinSlider.className = 'bh-hold-slider';
  ruinSlider.min = '0';
  ruinSlider.max = '100';
  ruinSlider.step = '1';
  ruinSlider.value = '50'; // default; restorePersisted() overrides if one was saved
  ruinSlider.title = 'Ruin chance (0–100)';
  ruinSlider.oninput = () => {
    // Live readout while dragging; the committed value is clamped on change.
    ruinChanceValue.textContent = `${ruinSlider.value}%`;
  };
  ruinSlider.onchange = () => {
    ruinChance = Math.max(0, Math.min(100, Math.round(Number(ruinSlider.value)) || 0));
    ruinSlider.value = String(ruinChance);
    ruinChanceValue.textContent = `${ruinChance}%`;
    ctx.storage.set('ruin', { on: ruinOn, chance: ruinChance });
  };
  ruinChanceRow.append(ruinChanceLabel, ruinSlider, ruinChanceValue);

  function renderRuin() {
    ruinSwitch.classList.toggle('bh-switch-on', ruinOn);
    ruinSwitch.setAttribute('aria-checked', String(ruinOn));
    // The chance row only exists while Ruin is on (hidden via style so the
    // flex display isn't overridden by the hidden attribute's default).
    ruinChanceRow.style.display = ruinOn ? 'flex' : 'none';
  }
  ruinSwitch.onclick = () => {
    ruinOn = !ruinOn;
    renderRuin();
    ctx.storage.set('ruin', { on: ruinOn, chance: ruinChance });
  };
  renderRuin();

  const ruinGroup = document.createElement('div');
  ruinGroup.className = 'bh-group-box';
  ruinGroup.append(ruinHead, ruinChanceRow);
  orgasmBox.body.append(ruinGroup);

  const deviceBox = makeCollapsibleBox('Settings', { icon: 'settings' });

  const dpGroup = document.createElement('div');
  dpGroup.className = 'bh-group-box';

  // Child group inside Settings: a "Playback" section box, shown above the
  // Device Profile group. Its "Follow video" toggle pauses the plugin's
  // motion whenever the user pauses the video and resumes it when they
  // play again (the same pause and resume the ⏸ Pause / ▶ Start buttons
  // perform). The toggle persists via ctx.storage (restored in
  // restorePersisted()).
  const playbackGroup = document.createElement('div');
  playbackGroup.className = 'bh-group-box';
  const playbackLabel = document.createElement('span');
  playbackLabel.className = 'bh-label';
  playbackLabel.textContent = 'Playback';
  playbackGroup.append(playbackLabel);

  const followHead = document.createElement('div');
  followHead.className = 'bh-group-head';
  const followLabel = document.createElement('span');
  followLabel.className = 'bh-label bh-label-plain';
  followLabel.textContent = 'Follow video';
  const followSwitch = document.createElement('button');
  followSwitch.type = 'button';
  followSwitch.className = 'bh-switch';
  followSwitch.setAttribute('role', 'switch');
  followSwitch.setAttribute('aria-checked', 'false');
  followSwitch.title = 'Pause the motion when the video is paused or stopped, and resume it when the video plays again';
  followHead.append(followLabel, followSwitch);
  playbackGroup.append(followHead);
  deviceBox.body.append(playbackGroup);

  let followPause = false;
  function renderFollowPause() {
    followSwitch.classList.toggle('bh-switch-on', followPause);
    followSwitch.setAttribute('aria-checked', String(followPause));
  }
  followSwitch.onclick = () => {
    followPause = !followPause;
    renderFollowPause();
    ctx.storage.set('followPause', followPause);
  };
  renderFollowPause();

  // Watch the player: while Follow video is on, a playing → paused
  // transition pauses our motion too, and paused → playing resumes it from
  // the held spot (the same pause and resume the ⏸ Pause / ▶ Start buttons
  // perform). onChange also fires for other state changes (volume, mute,
  // …), so only the playing flag's transitions act.
  // Switching videos flips playing false → true back-to-back with no gap; a
  // real pause lingers. Only pause (and later resume) once a pause has been
  // held a moment, so switching videos doesn't interrupt our motion.
  const PAUSE_CONFIRM_MS = 100;
  let videoWasPlaying = ctx.player.state().playing;
  let pauseConfirmTimer = 0;
  // True only when WE paused the motion for the video (follow-video pause).
  // A video-play resume acts on this flag alone, so a pause the user made
  // manually (Pause button / script takeover) is never auto-resumed by a
  // later play. Cleared on every pause→play flip either way.
  let followVideoPaused = false;
  function clearPauseConfirm() {
    if (pauseConfirmTimer) { clearTimeout(pauseConfirmTimer); pauseConfirmTimer = 0; }
  }
  const offPlayerChange = ctx.player.onChange(() => {
    const playing = ctx.player.state().playing;
    const was = videoWasPlaying;
    videoWasPlaying = playing;
    if (!followPause) { clearPauseConfirm(); return; }
    if (was && !playing) {
      // Pause: wait a moment — if playback comes back on its own (video
      // switch), it wasn't a pause and we never interrupt.
      clearPauseConfirm();
      pauseConfirmTimer = setTimeout(() => {
        pauseConfirmTimer = 0;
        if (
          followPause &&
          !ctx.player.state().playing &&
          mode === 'behavior' &&
          !paused
        ) {
          pauseBehavior();
          followVideoPaused = true;
        }
      }, PAUSE_CONFIRM_MS);
    } else if (!was && playing) {
      clearPauseConfirm();
      const ours = followVideoPaused;
      followVideoPaused = false;
      if (ours && paused && !scriptDrivingSeen) resumeBehavior();
    }
  });

  // Group the label, profile dropdown, and custom-speed fields into one
  // rounded inner box so they read as a single unit inside the section.
  dpGroup.append(dpLabel, dpSelect, dpCustomRow);
  deviceBox.body.append(dpGroup);

  const importBox = makeCollapsibleBox('Import', { icon: 'download' });
  importBox.body.append(fileInput, chooseBtn, importBtnRow, importNote);
  // TEMP (dev only): master debug flag
  const DEBUG_MODE = false;

  // Welcome overlay: a layer over every box inside the panel's scroll
  // container, shown over the full space of the side panel. Shown on every
  // activation until the user has imported at least one preset; the debug box
  // can reopen it.
  let welcomeEl = null;
  function showWelcome() {
    if (welcomeEl) return;
    const el = document.createElement('div');
    el.className = 'bh-welcome';
    el.innerHTML = `
      <div class="bh-welcome-header">
        <h3>Welcome to Edgy Behavior!</h3>
        <h5>There are two things you must do to enjoy this plugin.</h5>
      </div>
      <div class="bh-welcome-body">
        <div class="bh-welcome-item">
        <h4 class="bh-welcome-h4">Setup Your Device Profile</h4>
        <p>The default Min and Max speeds are set very conservatively to prevent damage or harm.
        Pick one of the two built-in Handy profiles
        or enter the limits for your specific device.</p>
        </div>
        <div class="bh-welcome-item">
        <h4 class="bh-welcome-h4-import">Import .edgy files</h4>
        <p>This plugin aims to faithfully recreate the motion engine from TheEdgy.app by playing
        back the motion data stored inside an .edgy file.</p>
        <p>There are a few ways to get .edgy files:</p>
        <ol>
          <li>Download the stock presets used on TheEdgy.app <a href="https://github.com/vpfruitly/edgybehavior/releases/tag/edgyexport">here</a>.</li>
          <li>Create your own custom presets on <a href="https://theedgy.app/">TheEdgy.app</a> and export them to an .edgy file.</li>
          <li>Purchase additional packs from the creator of TheEdgy <a href="https://ko-fi.com/glavious/shop">here</a>.</li>
        </ol>
        <p>I think the additional packs from <a href="https://ko-fi.com/glavious">Glavious</a> are well worth it and I encourage you to reward his work as the creator of the .edgy file format.</p>
        </div>
        <div class="bh-welcome-buttons">
          <button class="bh-welcome-dismiss bh-btn bh-btn-active">Let's go!</button>
        </div>
      </div>
    `;
    el.querySelector('.bh-welcome-h4')?.prepend(carbonIcon('settings', 13));
    el.querySelector('.bh-welcome-h4-import')?.prepend(carbonIcon('save', 13));
    const h5 = el.querySelector('.bh-welcome-header h5');
    if (h5) {
      const chevL = 'M14 6l-10 10l10 10l1.4-1.4L6.8 16l8.6-8.6z';
      const chevR = 'M18 6l10 10l-10 10l-1.4-1.4l8.6-8.6l-8.6-8.6z';
      const mk = (d) => {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 32 32');
        svg.setAttribute('width', '72');
        svg.setAttribute('height', '72');
        svg.setAttribute('aria-hidden', 'true');
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', d);
        p.setAttribute('fill', 'currentColor');
        svg.append(p);
        return svg;
      };
      h5.prepend(mk(chevR));
      h5.append(mk(chevL));
    }
    el.querySelector('.bh-welcome-dismiss').onclick = hideWelcome;
    // Show the whole message: scroll the panel back to its top. The scroll
    // container is the element wrapping the root (see the panel's mount).
    root.parentElement?.scrollTo({ top: 0 });
    welcomeEl = el;
    root.classList.add('bh-overlay-open');
    root.appendChild(el);
  }
  function hideWelcome() {
    if (!welcomeEl) return;
    welcomeEl.remove();
    root.classList.remove('bh-overlay-open');
    welcomeEl = null;
  }

  // Debug box: wipes every persisted key and reloads the page, putting the
  // plugin back to a first-install state. The storage API has no clear-all,
  // so each key this plugin writes is deleted by name; the reload is the
  // re-activation the docs have no API for.
  const debugBox = makeCollapsibleBox('Debug', { icon: 'toolKit' });
  const resetBtn = document.createElement('button');
  resetBtn.className = 'bh-btn';
  resetBtn.textContent = 'Reset State';
  resetBtn.onclick = async () => {
    for (const key of ['imported', 'behaviorId', 'orgasmId', 'ogLocked',
      'deviceProfile', 'ruin', 'followPause', 'range', 'boxCollapsed', 'boxOrder']) {
      try {
        ctx.storage.del(key);
      } catch (e) {
        /* ignore */
      }
    }
    location.reload();
  };
  const welcomeBtn = document.createElement('button');
  welcomeBtn.className = 'bh-btn';
  welcomeBtn.textContent = 'Show Welcome';
  welcomeBtn.onclick = showWelcome;
  debugBox.body.append(resetBtn, welcomeBtn);

  root.append(
    motionBox.box,
    gesturesBox.box,
    controlBox.box,
    orgasmBox.box,
    deviceBox.box,
    importBox.box,
    ...(DEBUG_MODE ? [debugBox.box] : []),
  );

  // Apply the saved box states now that every box has registered its setter.
  boxCollapseSaved.then((saved) => {
    if (!saved || typeof saved !== 'object') return;
    for (const [key, collapsed] of Object.entries(saved)) {
      boxCollapseState[key] = !!collapsed;
      collapseApply[key]?.(!!collapsed);
    }
  });

  // ----- Drag-to-reorder the boxes (order persists between loads) -----
  // Grab a box by its header and drag it past its siblings; the new order is
  // saved to storage and re-applied on the next plugin load. Header buttons
  // (Start/Stop, the collapsed Finish mirror) never start a drag, and a drag
  // swallows the header's collapse-toggle click so the two gestures don't
  // fight over the same press.
  const boxEls = [...root.children].filter((el) => el.classList.contains('bh-control-box'));
  const boxTitleOf = (el) => el.querySelector('.bh-box-header .bh-label')?.textContent ?? '';
  const boxByTitle = new Map(boxEls.map((el) => [boxTitleOf(el), el]));

  function applyBoxOrder(order) {
    if (!Array.isArray(order)) return;
    // Saved titles first (in the saved order); any box not in the saved order
    // (e.g. one added by a future version) keeps its default spot at the end.
    const ordered = order.map((t) => boxByTitle.get(t)).filter(Boolean);
    const rest = [...root.children].filter((el) => !ordered.includes(el));
    for (const el of [...ordered, ...rest]) root.append(el);
  }
  const boxOrderSaved = ctx.storage.get('boxOrder');
  boxOrderSaved.then(applyBoxOrder);

  const BOX_DRAG_THRESHOLD = 5; // px before a press counts as a drag, not a click
  let boxDrag = null; // {box, pointerId, x0, y0, active}
  let lastBoxDragEnd = 0;

  // Drag tracking lives on the window, not the header: the dragged box gets
  // pointer-events: none while dragging, and pointer capture can fail or stop
  // delivering (e.g. the pointer leaves the window), which would otherwise
  // leave the box stuck faded with its drag state wedged. Window listeners
  // see pointerup/pointercancel wherever the pointer ends up.
  function boxDragMove(e) {
    if (!boxDrag || e.pointerId !== boxDrag.pointerId) return;
    const dx = e.clientX - boxDrag.x0;
    const dy = e.clientY - boxDrag.y0;
    if (!boxDrag.active) {
      if (Math.hypot(dx, dy) < BOX_DRAG_THRESHOLD) return;
      boxDrag.active = true;
      boxDrag.box.classList.add('bh-box-dragging');
    }
    e.preventDefault();
    // Live reorder: whichever sibling sits under the pointer (the dragged
    // box itself has pointer-events: none while dragging) swaps place based
    // on whether the pointer is above or below its midpoint.
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const target = under && under.closest('.bh-control-box');
    if (!target || target === boxDrag.box || !root.contains(target)) return;
    const rect = target.getBoundingClientRect();
    const before = e.clientY < rect.top + rect.height / 2;
    root.insertBefore(boxDrag.box, before ? target : target.nextSibling);
  }
  function boxDragEnd(e) {
    if (!boxDrag) return;
    // Pointer events carry the drag's pointerId; blur (the fallback end) has
    // none, so only reject events that explicitly belong to another pointer.
    if (e && e.pointerId != null && e.pointerId !== boxDrag.pointerId) return;
    const { box: dragged, active } = boxDrag;
    boxDrag = null;
    window.removeEventListener('pointermove', boxDragMove);
    window.removeEventListener('pointerup', boxDragEnd);
    window.removeEventListener('pointercancel', boxDragEnd);
    window.removeEventListener('blur', boxDragEnd);
    dragged.classList.remove('bh-box-dragging');
    if (!active) return;
    lastBoxDragEnd = Date.now();
    ctx.storage.set('boxOrder', [...root.children].map(boxTitleOf));
  }

  for (const box of boxEls) {
    const header = box.querySelector('.bh-box-header');
    header.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !e.isPrimary) return;
      if (e.target.closest('button')) return; // header buttons keep their own clicks
      if (boxDrag) boxDragEnd(); // a second press replaces any stale drag
      boxDrag = { box, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, active: false };
      window.addEventListener('pointermove', boxDragMove);
      window.addEventListener('pointerup', boxDragEnd);
      window.addEventListener('pointercancel', boxDragEnd);
      window.addEventListener('blur', boxDragEnd);
    });
    // A drag ends with a click on the header — swallow it so it doesn't also
    // toggle the box's collapsed state.
    const origClick = header.onclick;
    header.onclick = (ev) => {
      if (Date.now() - lastBoxDragEnd < 350) return;
      origClick?.(ev);
    };
  }

  // Pause is hidden from the UI for now (pauseBehavior/resumeBehavior and
  // the button's state handling stay in place); it's simply not added to
  // the row. The Start/Stop button moved into the Behavior box header.
  importBtnRow.append(manageBtn);

  ctx.ui.panel({
    title: 'Edgy Behavior',
    icon: ICON,
    mount(el) {
      // playhound's plugin-panel host and drawer clip overflow without
      // offering scroll, so wrap the panel in a scroll container. The root
      // stays a plain block child inside it at its natural height — making
      // the root itself the scroller would let its flex children (the
      // collapsible boxes) shrink and get clipped instead of scrolling.
      const scroll = document.createElement('div');
      scroll.className = 'bh-scroll';
      scroll.appendChild(root);
      el.appendChild(scroll);
    },
  });

  ctx.ui.style(`
    /* Scroll wrapper for the panel: fills the host's height, scrolls when the
       content is taller. playhound's global ::-webkit-scrollbar styling picks
       this up automatically. */
    .bh-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
    .bh-root { position: relative; display: flex; flex-direction: column; gap: 8px; padding: 4px 2px; font-size: 13px; color: var(--text); min-height: 100%; }
    /* Hide the boxes while an overlay is shown so it's the only thing drawn
       there (keeps the resize strip clean and hover highlight visible). */
    .bh-root.bh-overlay-open .bh-control-box { visibility: hidden; }
    .bh-label { font-weight: 600; opacity: 0.85; margin-top: 2px; }
    /* Non-bold label variant (e.g. "Follow video" in the Settings box). */
    .bh-label-plain { font-weight: 400; }
    /* Same look as playhound's MotionInspector warning (“A script is playing
       and has priority”): small warn-colored text with a warning icon, no box. */
    /* playhound's UiBadge warn tint: bg-warn/14 text-warn, 11px, h-5 px-2,
       radius-sm (6px). No border — the tint is the whole look. */
    .bh-label-stopped-notice {
      font-weight: 500; font-size: 10px;
      color: var(--warn);
      background: color-mix(in srgb, var(--warn) 14%, transparent);
      border-radius: 6px;
      padding: 1px 8px;
      white-space: nowrap;
      margin-left: auto;
    }
    .bh-row { display: flex; align-items: center; gap: 8px; }
    .bh-og-row { gap: 4px; }
    .bh-og-row select { flex: 1; min-width: 0; }
    /* Bare icon button: no border, no background — just the lock glyph. */
    .bh-og-lock {
      flex: 0 0 auto; display: inline-flex; align-items: center;
      padding: 2px; border: none; background: none; cursor: pointer;
      color: var(--text); opacity: 0.7;
    }
    .bh-og-lock:hover { opacity: 1; }
    .bh-og-lock-on { color: var(--accent); opacity: 1; }
    .bh-row input[type="range"] { flex: 1; }
    .bh-arousal { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 4px 0; }
    /* Vertical slider: a horizontal range rotated -90° so max is on top. */
    .bh-vslider { position: relative; width: 26px; height: 150px; }
    .bh-vslider input[type="range"] {
      position: absolute; top: 50%; left: 50%;
      width: 150px; height: 26px; margin: 0;
      transform: translate(-50%, -50%) rotate(-90deg);
      -webkit-appearance: none; appearance: none;
      background: transparent; cursor: pointer;
      /* Outer glow around the whole slider (track + knob): drop-shadow
         follows the rendered shape, unlike box-shadow. */
      filter: drop-shadow(0 0 6px var(--accent));
    }
    .bh-vslider input[type="range"]::-webkit-slider-runnable-track {
      /* ~80% of the knob's on-screen width (28px incl. border). */
      height: 22px; border-radius: 11px; background: var(--border);
    }
    .bh-vslider input[type="range"]::-webkit-slider-thumb {
      -webkit-appearance: none; appearance: none;
      /* NOTE: the slider is rotated -90°, so these axes are swapped on
         screen: thumb width = knob's vertical extent, thumb height = its
         horizontal extent. margin-top centers the thumb on the 22px track:
         (22 - (height + 2px border)) / 2. */
      width: 14px; height: 26px; margin-top: -3px;
      border: 1px solid var(--text); border-radius: 6px;
      background: var(--accent); cursor: grab;
    }
    .bh-vslider input[type="range"]::-moz-range-track {
      height: 22px; border-radius: 11px; background: var(--border);
    }
    .bh-vslider input[type="range"]::-moz-range-thumb {
      width: 14px; height: 26px; border: 1px solid var(--text); border-radius: 6px;
      background: var(--accent); cursor: grab;
    }
    .bh-value { min-width: 38px; text-align: right; font-variant-numeric: tabular-nums; opacity: 0.8; }
    /* Must come after .bh-value to win the tie (same specificity). */
    .bh-arousal-value {
      min-width: 0;
      text-align: center;
      font-variant-numeric: tabular-nums;
      /* Soft outer glow, matching the active-gesture halo. */
      color: var(--accent);
      text-shadow: 0 0 6px color-mix(in srgb, var(--accent) 45%, transparent);
    }
    /* Capsule preset buttons under the arousal slider (0/25/50/75/96/100%).
       Same pill shape as the gesture-list capsules; the one matching the
       current value gets the accent border/glow. */
    .bh-arousal-presets { display: flex; flex-direction: column; gap: 6px; }
    .bh-arousal-preset-line { display: flex; gap: 6px; justify-content: center; }
    .bh-arousal-preset {
      padding: 3px 11px; border-radius: 99px; font-size: 10px; /* matches the gesture-name capsules below */
      border: 1px solid var(--border); background: var(--bg-850); color: var(--text);
      cursor: pointer; font-variant-numeric: tabular-nums;
      transition: border-color 0.15s ease, color 0.15s ease;
    }
    .bh-arousal-preset:hover { border-color: var(--accent); }
    .bh-arousal-preset-active {
      border-color: var(--accent); color: var(--accent);
      text-shadow: 0 0 6px color-mix(in srgb, var(--accent) 45%, transparent);
    }
    .bh-arousal-preset:disabled { opacity: 0.4; cursor: default; }
    .bh-arousal-preset:disabled:hover { border-color: var(--border); }
    .bh-root select, .bh-root input[type="file"], .bh-root input[type="number"] {
      width: 100%; background: var(--bg-850); color: var(--text);
      border: 1px solid var(--border); border-radius: var(--radius-md); padding: 6px 8px;
      transition: opacity 0.15s ease;
    }
    /* Inactive dropdown/input (e.g. while paused): faded out so it reads as
       unavailable, matching the disabled-button treatment. */
    .bh-root select:disabled, .bh-root input[type="number"]:disabled {
      opacity: 0.4; cursor: default;
    }
    .bh-hold-value { font-variant-numeric: tabular-nums; opacity: 0.8; }
    /* Horizontal slider: themed track + knob matching the vertical arousal
       slider (used by the Ruin chance row). */
    .bh-hold-slider {
      -webkit-appearance: none; appearance: none;
      width: 100%; height: 22px; margin: 0;
      background: transparent; cursor: pointer;
    }
    .bh-hold-slider::-webkit-slider-runnable-track {
      height: 12px; border-radius: 6px; background: var(--border);
    }
    .bh-hold-slider::-webkit-slider-thumb {
      -webkit-appearance: none; appearance: none;
      /* margin-top centers the 22px knob on the 12px track: (12 - 22) / 2. */
      width: 14px; height: 22px; margin-top: -5px;
      border: 1px solid var(--text); border-radius: 6px;
      background: var(--accent); cursor: grab;
    }
    .bh-hold-slider::-moz-range-track {
      height: 12px; border-radius: 6px; background: var(--border);
    }
    .bh-hold-slider::-moz-range-thumb {
      width: 14px; height: 22px;
      border: 1px solid var(--text); border-radius: 6px;
      background: var(--accent); cursor: grab;
    }
    /* Inner group box: a label + its controls packed into one rounded
       panel inside a section (used by the Ruin and Device Profile groups). */
    .bh-group-box {
      display: flex; flex-direction: column; gap: 6px;
      border: 1px solid var(--border); border-radius: var(--radius-md);
      padding: 8px;
    }
    /* Ruin heading row: section title + on/off switch pushed to the right. */
    .bh-ruin-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .bh-ruin-head .bh-label { margin-top: 0; }
    /* Generic group heading row: label on the left, switch on the right. */
    .bh-group-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .bh-group-head .bh-label { margin-top: 0; }
    /* On/off switch: pill track with a sliding knob; accent fill when on. */
    .bh-switch {
      position: relative; flex: 0 0 auto; width: 34px; height: 18px;
      padding: 0; border: 1px solid var(--border); border-radius: 99px;
      background: var(--bg-850); cursor: pointer;
    }
    .bh-switch::after {
      content: ''; position: absolute; top: 2px; left: 2px;
      width: 12px; height: 12px; border-radius: 50%;
      background: var(--text); opacity: 0.5;
      transition: left 0.15s ease, opacity 0.15s ease;
    }
    .bh-switch-on { background: var(--accent); border-color: var(--accent); }
    .bh-switch-on::after { left: 18px; background: var(--bg-base); opacity: 1; }
    /* Chance row: label + slider + % readout; hidden while Ruin is off. */
    .bh-ruin-chance { display: flex; align-items: center; gap: 8px; }
    .bh-ruin-chance-label { flex: 0 0 auto; font-size: 11px; opacity: 0.7; }
    /* Device-profile custom speeds: two half-width labeled fields side by side. */
    .bh-dp-row { display: flex; gap: 8px; }
    .bh-dp-field { flex: 1; display: flex; flex-direction: column; gap: 3px; min-width: 0; }
    .bh-dp-field span { font-size: 11px; opacity: 0.7; }
    .bh-btn {
      flex: 1; padding: 8px 10px; border-radius: var(--radius-md);
      border: 1px solid var(--border); background: var(--bg-850); color: var(--text); cursor: pointer;
    }
    .bh-btn:hover { border-color: var(--accent); }
    .bh-btn:disabled { opacity: 0.4; cursor: default; }
    .bh-btn:disabled:hover { border-color: var(--border); }
    /* Lit transport state (applied to the Start/Stop button while it reads
       Start): the button fills with the slider knob's accent color, and the
       label inverts against it. --bg-base is the
       opposite of --text in every theme (near-black on dark themes, near-
       white on light ones), so the label always flips correctly. */
    .bh-btn-active {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--bg-base);
      /* Same outer glow as the slider knob, around the whole button. */
      box-shadow: 0 0 6px var(--accent);
    }
    .bh-btn-active:hover { border-color: var(--accent); }
    .bh-save, .bh-delete { font-size: 12px; opacity: 0.9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: inline-flex; align-items: center; justify-content: center; gap: 5px; }
    .bh-save .bh-box-icon, .bh-delete .bh-box-icon { opacity: 0.8; }
    .bh-delete.armed { border-color: #ff5050; color: #ff8080; }
    .bh-orgasm-btn {
      padding: 16px 12px; font-size: 18px; font-weight: 800; letter-spacing: 1px;
      border-radius: var(--radius-md); border: 1px solid var(--border);
      background: linear-gradient(180deg, rgba(255,80,80,0.25), rgba(255,80,80,0.12));
      color: var(--text); cursor: pointer;
    }
    .bh-orgasm-btn:hover { border-color: #ff5050; filter: brightness(1.15); }
    .bh-orgasm-btn:active { filter: brightness(0.95); }
    .bh-orgasm-btn:disabled { opacity: 0.4; cursor: default; }
    .bh-orgasm-btn:disabled:hover { border-color: var(--border); filter: none; }
    .bh-control-box { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-850); overflow: hidden; }
    .bh-box-header { display: flex; align-items: center; gap: 6px; padding: 7px 9px; cursor: pointer; user-select: none; }
    /* Box being dragged to reorder: translucent and click-through so the
       element under the pointer is the drop target, not the dragged box. */
    .bh-box-dragging { opacity: 0.4; pointer-events: none; }
    .bh-box-header:hover { background: rgba(255, 255, 255, 0.05); }
    .bh-box-header .bh-label { margin-top: 0; }
    /* Transport toggle in a box header: right-aligned, compact, and it
       doesn't stretch (overriding .bh-btn's flex: 1). */
    .bh-box-header .bh-btn {
      flex: 0 0 auto; padding: 3px 10px; font-size: 12px;
    }
    /* Header Finish button (collapsed Finish Mode box): the big
       .bh-orgasm-btn's red-gradient look, shrunk to fit the header row. */
    .bh-box-header .bh-orgasm-btn {
      flex: 0 0 auto; padding: 3px 10px; font-size: 12px;
    }
    /* Selected finish mode's name capsule in the collapsed box header
       (between the title and the Finish button). */
    .bh-box-header .bh-og-cap {
      flex: 0 0 auto; margin-left: auto; font-size: 10px;
      padding: 1px 8px; text-align: right;
      border-radius: 6px; border: 1px solid var(--border); background: transparent;
      white-space: nowrap; max-width: 220px;
      overflow: hidden; text-overflow: ellipsis;
    }
    .bh-box-header .bh-og-cap, .bh-box-header .bh-og-cap > * { opacity: 0.85; }
    .bh-box-header .bh-og-cap-hidden { display: none; }
    /* Keep the header button's box in the layout while invisible (see JS). */
    .bh-box-header .bh-header-btn-hidden { visibility: hidden; }
    /* Expanded state (capsule hidden): the header button regains the auto
       margin so it stays right-aligned (see the sync*NameCap toggles). */
    .bh-box-header .bh-header-right { margin-left: auto; }
    .bh-box-icon { flex-shrink: 0; opacity: 0.7; }
    .bh-chev { flex-shrink: 0; opacity: 0.55; transform: rotate(90deg); transition: transform 200ms; }
    .bh-chev-closed { transform: none; }
    .bh-box-body { display: flex; flex-direction: column; gap: 6px; padding: 2px 8px 8px; }
    .bh-collapsed { display: none; }
    /* Gesture probability list (selected behavior at current arousal) */
    /* Gesture probability list (selected behavior at current arousal):
       capsules that pack as many per line as fit, then wrap. */
    .bh-gesture-list { max-height: 160px; overflow-y: auto; display: flex; flex-wrap: wrap; align-content: flex-start; justify-content: center; gap: 6px; }
    .bh-gl-row { display: inline-flex; align-items: baseline; gap: 6px; font-size: 10px; padding: 3px 10px; border-radius: 99px; border: 1px solid var(--border); background: var(--bg-850); white-space: nowrap; }
    /* The name is sized for its BOLD variant at all times: a hidden bold
       ghost (::after, same grid cell) reserves the extra width the active
       state's font-weight 600 would otherwise add, so activating a gesture
       never changes the capsule's size or causes wrap jumping. */
    .bh-gl-name {
      display: inline-grid;
      opacity: 0.85;
      max-width: 180px;
    }
    .bh-gl-name-t,
    .bh-gl-name::after {
      grid-area: 1 / 1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .bh-gl-name::after {
      content: attr(data-name);
      font-weight: 600;
      visibility: hidden;
    }
    /* Reserve three characters' width (two digits + the % sign) so no
       percentage — single digit, double, or 100% — changes the capsule's
       width and causes re-wrapping as arousal changes. */
    .bh-gl-pct { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--accent); flex-shrink: 0; min-width: 3ch; text-align: right; }
    .bh-gl-empty { opacity: 0.6; font-size: 12px; text-align: center; padding: 2px 0; }
    /* Finish-mode gesture capsules: same capsule look, no percentage column
       and a roomier cap since finish modes can carry many gestures. */
    .bh-og-gl { max-height: 220px; justify-content: center; }
    /* The gesture currently playing is highlighted in the list, with a very
       subtle outer glow (single tight, semi-transparent halo). */
    .bh-gl-active {
      border-color: color-mix(in srgb, var(--accent) 45%, transparent);
    }
    .bh-gl-active .bh-gl-name {
      color: var(--accent);
      font-weight: 600;
      opacity: 1;
      text-shadow: 0 0 4px color-mix(in srgb, var(--accent) 35%, transparent);
    }
    .bh-trace { display: block; width: 100%; height: 72px; border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-850); }
    .bh-meter-row { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .bh-meter { flex: 1; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
    .bh-meter-top { display: flex; justify-content: space-between; font-size: 11px; opacity: 0.7; }
    .bh-meter-top b { font-weight: 600; font-variant-numeric: tabular-nums; }
    .bh-bar { height: 4px; border-radius: 99px; background: rgba(255, 255, 255, 0.08); overflow: hidden; }
    .bh-bar i { display: block; height: 100%; width: 0; background: var(--accent); border-radius: inherit; transition: width 200ms; }
    .bh-note { font-size: 11px; opacity: 0.65; text-align: center; }
    /* Welcome overlay: covers the scroll container's visible area (and the
       boxes), opaque, dismiss button pinned to the bottom. */
    .bh-welcome {
      /* 6px left gap so PlayHound's panel resize grab zone stays usable. */
      position: absolute; inset: 0 0 0 6px; z-index: 10;
      display: flex; flex-direction: column;
      padding: 16px 12px 0;
      background: var(--bg-850); color: var(--text);
      font-size: 13px; line-height: 1.5;
    }
    .bh-welcome-header { flex: 0 0 auto; margin-bottom: 8px; }
    .bh-welcome h3 { margin: 0 0 4px; font-size: 20px; text-align: center; text-decoration: underline; filter: drop-shadow(0 0 6px currentColor); }
    .bh-welcome-header p { margin: 0 0 10px; opacity: 0.85; text-align: center; text-align: justify; }
    .bh-welcome-body { flex: 1 1 auto; overflow-y: auto; min-height: 0; display: flex; flex-direction: column; gap: 16px; }
    .bh-welcome-item { border: 1px solid var(--border); border-radius: var(--radius-md); background: var(--bg-850); padding: 7px 9px; }
    .bh-welcome-body p { margin: 0 0 10px; }
    .bh-welcome-header h5 { margin: 0 0 10px; font-size: 14px; display: flex; align-items: center; justify-content: center; gap: 10px; text-align: center; color: #6fb3c9; filter: drop-shadow(0 0 6px currentColor); }
    .bh-welcome-item p { opacity: 0.85; text-align: justify; }
    .bh-welcome-item p + p { margin-top: 0; }
    .bh-welcome-body h4 { margin: 0 0 4px; font-size: 13px; font-weight: bold; text-decoration: underline; display: flex; align-items: center; gap: 5px; }
    .bh-welcome-body h4 svg { flex: 0 0 auto; }
    .bh-welcome-body ol { margin: 4px 10px 0 10px; padding-left: 18px; list-style: decimal; opacity: 0.85; }
    .bh-welcome-body li { list-style: decimal outside; }
    .bh-welcome-body li { margin: 0 0 4px; }
    .bh-welcome-body a { color: var(--accent); text-decoration: none; }
    .bh-welcome-buttons { margin-top: 24px; flex: 0 0 auto; }
    .bh-welcome-dismiss { display: block; margin: 0 auto; }
    /* Import review overlay: same treatment as the welcome overlay, with a
       scrollable checkbox list between the title and the action button. */
    .bh-import-overlay {
      position: absolute; inset: 0 0 0 6px; z-index: 11;
      display: flex; flex-direction: column;
      padding: 16px 12px 10px;
      background: var(--bg-850); color: var(--text);
      font-size: 13px; line-height: 1.5;
    }
    .bh-import-overlay h3 { margin: 0 0 12px; font-size: 15px; flex: 0 0 auto; }
    .bh-import-list {
      max-height: 100%; min-height: 0; overflow-y: auto;
      display: flex; flex-direction: column; gap: 2px;
    }
    .bh-import-item { display: flex; align-items: center; gap: 6px; cursor: pointer; }
    .bh-import-heading {
      font-weight: 600; opacity: 0.85; margin-top: 24px; padding-top: 0;
      border-bottom: 1px solid var(--border); padding-bottom: 2px;
      cursor: pointer;
    }
    label.bh-import-heading { cursor: default; }
    .bh-import-heading input { margin-right: 5px; }
    /* The first heading (Behaviors) sits right below the overlay title. */
    .bh-import-list .bh-import-heading:first-child { margin-top: 0; }
    /* Overlay titles ("What would you like to import/delete?"): centered,
       with extra bottom padding, underlined with an outer glow (same
       drop-shadow treatment as the welcome overlay). */
    .bh-import-overlay h3 {
      margin: 0 0 10px; padding-bottom: 8px; text-align: center;
      text-decoration: underline;
      filter: drop-shadow(0 0 6px currentColor);
    }
    /* A heading right after a row (Finish Modes after Behaviors) keeps 24px. */
    .bh-import-item input[type='checkbox'] { flex: 0 0 auto; }
    .bh-import-item span {
      min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      opacity: 0.85;
    }
    .bh-import-btn-row { display: flex; gap: 6px; margin-top: 24px; flex: 0 0 auto; }
    .bh-import-errors { list-style: none; margin: 4px 0 0 0; padding: 0; opacity: 0.85; }
    .bh-import-btn-row .bh-btn { flex: 0 0 auto; }
    .bh-import-overlay .bh-delete { flex: 0 0 auto; align-self: flex-start; margin-top: 8px; }
  `);

  // Show the welcome overlay until the user has imported at least one preset;
  // once imported presets exist, it is never shown again.
  if (DEBUG_MODE) showWelcome();
  else ctx.storage.get('imported').then((saved) => {
    const importedCount = (saved?.behaviors?.length ?? 0) + (saved?.orgasms?.length ?? 0);
    if (importedCount === 0) showWelcome();
  });

  return () => {
    hideWelcome();
    hideImportReview();
    hideManageReview();
    if (gestureTimer) clearInterval(gestureTimer);
    clearInterval(scriptPollTimer);
    if (manageArmTimer) clearTimeout(manageArmTimer);
    clearPauseConfirm();
    cancelAnimationFrame(traceRaf);
    offTraceAxis();
    offPlayerChange(); // stop watching the player for pauses
    stopPlayback(); // stops the stroke, releases it and clears the regen timer
  };
}