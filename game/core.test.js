const assert = require("assert");
const TypingGame = require("./core.js");

function seeded(seed) {
  let value = seed >>> 0;
  return function () {
    value = (value * 1664525 + 1013904223) >>> 0;
    return value / 4294967296;
  };
}

function testNoTripleRepeat() {
  for (let seed = 1; seed <= 40; seed += 1) {
    const problem = TypingGame.makeProblem(60, seeded(seed));
    assert.equal(problem.length, 60);
    assert.ok(/^[123]+$/.test(problem));
    for (let index = 2; index < problem.length; index += 1) {
      assert.ok(!(problem[index] === problem[index - 1] && problem[index] === problem[index - 2]));
    }
  }
}

function testWrongThenCorrectWithoutDelete() {
  const state = TypingGame.createState({ rng: () => 0.1, length: 12 });
  const first = state.problem[0];
  const wrong = first === "1" ? 2 : 1;
  assert.equal(TypingGame.applyInput(state, wrong, 1000), true);
  assert.equal(state.pos, 0);
  assert.equal(state.mistakes, 1);
  assert.equal(state.wrong, String(wrong));
  assert.equal(TypingGame.applyInput(state, Number(first), 1100), true);
  assert.equal(state.pos, 1);
  assert.equal(state.mistakes, 1);
  assert.equal(state.wrong, "");
  assert.equal(state.score, 0);
}

function testDeleteColumnIgnored() {
  const state = TypingGame.createState({ rng: () => 0.2, length: 12 });
  assert.equal(TypingGame.applyInput(state, 4, 1000), false);
  assert.equal(state.status, "idle");
  assert.equal(TypingGame.applyInput(state, Number(state.problem[0]), 1000), true);
  assert.equal(state.pos, 1);
  assert.equal(TypingGame.applyInput(state, 4, 1100), false);
  assert.equal(state.pos, 1);
}

function testIgnoreAfterTenSeconds() {
  const state = TypingGame.createState({ rng: () => 0.3, length: 20, duration: 10000 });
  TypingGame.applyInput(state, Number(state.problem[0]), 0);
  TypingGame.applyInput(state, Number(state.problem[1]), 100);
  assert.equal(state.pos, 2);
  assert.equal(TypingGame.applyInput(state, Number(state.problem[2]), 10000), false);
  assert.equal(state.status, "done");
  assert.equal(state.score, 2);
  assert.equal(TypingGame.applyInput(state, Number(state.problem[2]), 10050), false);
  assert.equal(state.pos, 2);
}

function testBestScore() {
  assert.deepEqual(TypingGame.updateBest(0, 12), { best: 12, improved: true });
  assert.deepEqual(TypingGame.updateBest(12, 9), { best: 12, improved: false });
  assert.deepEqual(TypingGame.updateBest(12, 15), { best: 15, improved: true });
}

testNoTripleRepeat();
testWrongThenCorrectWithoutDelete();
testDeleteColumnIgnored();
testIgnoreAfterTenSeconds();
testBestScore();
console.log("ok");
