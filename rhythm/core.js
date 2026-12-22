const RhythmGame = (function () {
  const BPM = 100;
  const BEAT = 60000 / BPM;
  const LENGTH = 40000;
  const FIRST_BEAT = 4;
  const TRAVEL = 1800;
  const PERFECT = 120;
  const GOOD = 250;
  const TAIL = 1500;
  const POINTS = { perfect: 100, good: 50 };
  const COMBO_POINTS = 10;

  function pickColumn(rng, previous, beforePrevious, nearOnly) {
    const choices = [];
    for (let column = 1; column <= 4; column += 1) {
      if (column === previous && column === beforePrevious) continue;
      if (nearOnly && previous && Math.abs(column - previous) > 1) continue;
      choices.push(column);
    }
    return choices[Math.min(choices.length - 1, Math.floor(rng() * choices.length))];
  }

  // Gaps are whole beats; one-beat gaps only go to a neighbouring lane so a hand can reach it.
  function makeChart(rng, options) {
    const opts = options || {};
    const random = rng || Math.random;
    const length = opts.length || LENGTH;
    const beat = opts.beat || BEAT;
    const notes = [];
    let beatIndex = FIRST_BEAT;
    let previous = 0;
    let beforePrevious = 0;
    let gap = 2;
    while (beatIndex * beat <= length) {
      const column = pickColumn(random, previous, beforePrevious, gap === 1);
      notes.push({ id: notes.length, t: Math.round(beatIndex * beat), column: column, result: null, delta: 0 });
      beforePrevious = previous;
      previous = column;
      const progress = (beatIndex * beat) / length;
      const quick = progress < 0.3 ? 0 : progress < 0.65 ? 0.3 : 0.55;
      gap = random() < quick ? 1 : 2;
      beatIndex += gap;
    }
    return notes;
  }

  function createState(options) {
    const opts = options || {};
    const notes = opts.notes || makeChart(opts.rng || Math.random, opts);
    const last = notes.length ? notes[notes.length - 1].t : 0;
    return {
      notes: notes,
      beat: opts.beat || BEAT,
      travel: opts.travel || TRAVEL,
      status: "idle",
      startedAt: 0,
      endAt: last + TAIL,
      cursor: 0,
      perfect: 0,
      good: 0,
      miss: 0,
      stray: 0,
      combo: 0,
      maxCombo: 0,
      score: 0
    };
  }

  function computeScore(perfect, good, maxCombo) {
    return perfect * POINTS.perfect + good * POINTS.good + maxCombo * COMBO_POINTS;
  }

  function maxScore(state) {
    return computeScore(state.notes.length, 0, state.notes.length);
  }

  function accuracy(state) {
    const judged = state.perfect + state.good + state.miss;
    if (!judged) return 0;
    return (state.perfect + state.good * 0.5) / judged;
  }

  function grade(value) {
    if (value >= 0.95) return "S";
    if (value >= 0.85) return "A";
    if (value >= 0.7) return "B";
    if (value >= 0.5) return "C";
    return "D";
  }

  function songTime(state, now) {
    if (state.status === "idle") return 0;
    return now - state.startedAt;
  }

  function start(state, now) {
    if (state.status !== "idle") return false;
    state.status = "running";
    state.startedAt = now;
    return true;
  }

  function refreshScore(state) {
    state.score = computeScore(state.perfect, state.good, state.maxCombo);
  }

  function advanceCursor(state) {
    while (state.cursor < state.notes.length && state.notes[state.cursor].result) state.cursor += 1;
  }

  // Marks notes that went past the good window as missed and ends the song after the tail.
  function update(state, now) {
    const missed = [];
    if (state.status !== "running") return missed;
    const time = songTime(state, now);
    for (let index = state.cursor; index < state.notes.length; index += 1) {
      const note = state.notes[index];
      if (note.t - time > GOOD) break;
      if (note.result) continue;
      if (time - note.t > GOOD) {
        note.result = "miss";
        note.delta = time - note.t;
        state.miss += 1;
        state.combo = 0;
        missed.push(note);
      }
    }
    advanceCursor(state);
    refreshScore(state);
    if (time >= state.endAt) state.status = "done";
    return missed;
  }

  // offset is subtracted from the input time to cancel input latency.
  function hit(state, column, now, offset) {
    if (state.status !== "running") return { kind: "ignored" };
    if (column < 1 || column > 4) return { kind: "ignored" };
    update(state, now);
    if (state.status !== "running") return { kind: "ignored" };
    const time = songTime(state, now) - (offset || 0);
    let best = null;
    for (let index = state.cursor; index < state.notes.length; index += 1) {
      const note = state.notes[index];
      if (note.t - time > GOOD) break;
      if (note.result || note.column !== column) continue;
      const delta = time - note.t;
      if (Math.abs(delta) > GOOD) continue;
      if (!best || Math.abs(delta) < Math.abs(best.delta)) best = { note: note, delta: delta };
    }
    if (!best) {
      state.stray += 1;
      return { kind: "stray", column: column };
    }
    const kind = Math.abs(best.delta) <= PERFECT ? "perfect" : "good";
    best.note.result = kind;
    best.note.delta = best.delta;
    state[kind] += 1;
    state.combo += 1;
    if (state.combo > state.maxCombo) state.maxCombo = state.combo;
    advanceCursor(state);
    refreshScore(state);
    return { kind: kind, column: column, note: best.note, delta: Math.round(best.delta) };
  }

  function updateBest(best, score) {
    const prev = Number.isFinite(best) && best > 0 ? best : 0;
    return score > prev ? { best: score, improved: true } : { best: prev, improved: false };
  }

  function summary(state) {
    const value = accuracy(state);
    return {
      score: state.score,
      perfect: state.perfect,
      good: state.good,
      miss: state.miss,
      stray: state.stray,
      maxCombo: state.maxCombo,
      notes: state.notes.length,
      accuracy: value,
      grade: grade(value),
      durationMs: Math.round(state.endAt)
    };
  }

  return {
    BEAT: BEAT,
    TRAVEL: TRAVEL,
    PERFECT: PERFECT,
    GOOD: GOOD,
    makeChart: makeChart,
    createState: createState,
    computeScore: computeScore,
    maxScore: maxScore,
    accuracy: accuracy,
    grade: grade,
    songTime: songTime,
    start: start,
    update: update,
    hit: hit,
    updateBest: updateBest,
    summary: summary
  };
})();
if (typeof module !== "undefined") module.exports = RhythmGame;
