const test = require("node:test");
const assert = require("node:assert/strict");
const RhythmGame = require("./core.js");

function seeded(seed) {
  let value = seed >>> 0;
  return function () {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

function fixedState() {
  return RhythmGame.createState({
    notes: [
      { id: 0, t: 1000, column: 1, result: null, delta: 0 },
      { id: 1, t: 2000, column: 2, result: null, delta: 0 },
      { id: 2, t: 3000, column: 4, result: null, delta: 0 }
    ]
  });
}

test("chart uses whole beats, valid lanes, and reachable one-beat jumps", () => {
  for (let seed = 1; seed <= 50; seed += 1) {
    const notes = RhythmGame.makeChart(seeded(seed));
    assert.ok(notes.length >= 25 && notes.length <= 70, "note count " + notes.length);
    for (let index = 0; index < notes.length; index += 1) {
      const note = notes[index];
      assert.ok(note.column >= 1 && note.column <= 4);
      assert.ok(note.t <= 40000);
      if (index === 0) continue;
      const gap = note.t - notes[index - 1].t;
      const beats = gap / RhythmGame.BEAT;
      assert.ok(Math.abs(beats - Math.round(beats)) < 0.01, "gap " + gap);
      assert.ok(beats >= 0.99 && beats <= 2.01);
      if (beats < 1.5) assert.ok(Math.abs(note.column - notes[index - 1].column) <= 1);
      if (index >= 2) {
        const same = note.column === notes[index - 1].column && note.column === notes[index - 2].column;
        assert.equal(same, false);
      }
    }
  }
});

test("hits are judged by timing window and wrong lanes are strays", () => {
  const state = fixedState();
  assert.equal(RhythmGame.hit(state, 1, 0, 0).kind, "ignored");
  RhythmGame.start(state, 10000);
  assert.equal(RhythmGame.hit(state, 2, 11000, 0).kind, "stray");
  const perfect = RhythmGame.hit(state, 1, 11050, 0);
  assert.equal(perfect.kind, "perfect");
  assert.equal(perfect.delta, 50);
  const good = RhythmGame.hit(state, 2, 11800, 0);
  assert.equal(good.kind, "good");
  assert.equal(good.delta, -200);
  assert.equal(state.combo, 2);
  assert.equal(state.stray, 1);
  assert.equal(state.score, RhythmGame.computeScore(1, 1, 2));
});

test("offset cancels input latency", () => {
  const state = fixedState();
  RhythmGame.start(state, 0);
  const late = RhythmGame.hit(state, 1, 1200, 150);
  assert.equal(late.kind, "perfect");
  assert.equal(late.delta, 50);
});

test("notes past the window become misses and reset the combo", () => {
  const state = fixedState();
  RhythmGame.start(state, 0);
  RhythmGame.hit(state, 1, 1000, 0);
  assert.equal(state.combo, 1);
  const missed = RhythmGame.update(state, 2000 + RhythmGame.GOOD + 1);
  assert.equal(missed.length, 1);
  assert.equal(missed[0].id, 1);
  assert.equal(state.combo, 0);
  assert.equal(state.maxCombo, 1);
  assert.equal(RhythmGame.hit(state, 2, 2000 + RhythmGame.GOOD + 2, 0).kind, "stray");
});

test("song ends after the tail and summary adds up", () => {
  const state = fixedState();
  RhythmGame.start(state, 0);
  RhythmGame.hit(state, 1, 1000, 0);
  RhythmGame.hit(state, 4, 3100, 0);
  RhythmGame.update(state, state.endAt);
  assert.equal(state.status, "done");
  const summary = RhythmGame.summary(state);
  assert.equal(summary.perfect + summary.good + summary.miss, summary.notes);
  assert.equal(summary.perfect, 2);
  assert.equal(summary.miss, 1);
  assert.equal(summary.maxCombo, 1);
  assert.equal(summary.score, 2 * 100 + 1 * 10);
  assert.equal(summary.grade, "C");
  assert.equal(RhythmGame.hit(state, 1, state.endAt + 10, 0).kind, "ignored");
});

test("full perfect run reaches max score", () => {
  const state = RhythmGame.createState({ rng: seeded(7) });
  RhythmGame.start(state, 0);
  state.notes.forEach((note) => {
    assert.equal(RhythmGame.hit(state, note.column, note.t, 0).kind, "perfect");
  });
  RhythmGame.update(state, state.endAt);
  assert.equal(state.score, RhythmGame.maxScore(state));
  assert.equal(RhythmGame.summary(state).grade, "S");
});
