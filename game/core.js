const TypingGame = (function () {
  const DEFAULT_LENGTH = 60;
  const DEFAULT_DURATION = 10000;

  function build(prefix, length, rng) {
    let out = prefix;
    const target = prefix.length + length;
    while (out.length < target) {
      const base = rng() < 0.5 ? "123" : "321";
      const start = Math.floor(rng() * 3);
      const segLength = 3 + Math.floor(rng() * 10);
      for (let i = 0; i < segLength && out.length < target; i += 1) {
        const ch = base[(start + i) % 3];
        if (out.endsWith(ch + ch)) continue;
        out += ch;
      }
    }
    return out.slice(prefix.length);
  }

  function makeProblem(length, rng, prefix) {
    return build(prefix || "", length || DEFAULT_LENGTH, rng || Math.random);
  }

  function createState(options) {
    const opts = options || {};
    const rng = opts.rng || Math.random;
    return {
      problem: makeProblem(opts.length || DEFAULT_LENGTH, rng, ""),
      rng: rng,
      chunk: opts.length || DEFAULT_LENGTH,
      pos: 0,
      wrong: "",
      mistakes: 0,
      status: "idle",
      startedAt: 0,
      duration: opts.duration || DEFAULT_DURATION,
      score: 0
    };
  }

  function expire(state, now) {
    if (state.status !== "running") return false;
    if (now - state.startedAt < state.duration) return false;
    state.status = "done";
    state.score = state.pos;
    return true;
  }

  function applyInput(state, column, now) {
    if (state.status === "done") return false;
    if (expire(state, now)) return false;
    if (column === 4) {
      if (state.status !== "running") return false;
      if (state.wrong) state.wrong = "";
      else if (state.pos > 0) state.pos -= 1;
      else return false;
      return true;
    }
    if (column !== 1 && column !== 2 && column !== 3) return false;
    if (state.status === "idle") {
      state.status = "running";
      state.startedAt = now;
    }
    if (state.wrong) return false;
    const digit = String(column);
    if (state.problem[state.pos] === digit) {
      state.pos += 1;
      if (state.pos >= state.problem.length) {
        state.problem += makeProblem(state.chunk, state.rng, state.problem);
      }
    } else {
      state.wrong = digit;
      state.mistakes += 1;
    }
    return true;
  }

  function updateBest(best, score) {
    const prev = Number.isFinite(best) && best > 0 ? best : 0;
    return score > prev ? { best: score, improved: true } : { best: prev, improved: false };
  }

  return {
    makeProblem: makeProblem,
    createState: createState,
    applyInput: applyInput,
    expire: expire,
    updateBest: updateBest
  };
})();
if (typeof module !== "undefined") module.exports = TypingGame;
