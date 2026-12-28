/* =============================================================================
   BARCODE 라이브 액티비티 + 소프트 물방울 모션
   -----------------------------------------------------------------------------
   · 상단 중앙 플로팅 유리 캡슐(축소) ↔ 상세 패널(확장)
   · 각 페이지의 실제 DOM 상태를 읽어 표시한다. (게임 점수/타이머, 대시보드 폴링,
     설정 저장 상태, 런처 요약)  페이지 스크립트는 건드리지 않는다.
   · 물방울: body 레벨 재사용 요소 1개. transform/opacity 만 애니메이션.
   · prefers-reduced-motion: reduce 이면 장식 모션을 모두 끈다.
   참고: DESIGN_PRINCIPLES.md(모션 토큰·대비·상태 표시), affectui(밀도·타이포),
        motion/ola(스프링감 있는 값 전환), animejs(타임라인 사고방식).
   ========================================================================== */
(function () {
  "use strict";

  var EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  var byId = function (id) { return document.getElementById(id); };
  var textOf = function (el) { return el ? (el.textContent || "").trim() : ""; };
  var numOf = function (el) { return Number(textOf(el).replace(/[^0-9.-]/g, "")); };

  /* ─────────────────────────── 뷰 (캡슐 + 패널) ─────────────────────────── */

  var view = null;
  var api = null;
  var current = { title: "", rows: [], actions: [] };

  function chevronSvg() {
    return (
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 6 8 10.5 12.5 6"/></svg>'
    );
  }

  function buildShell(title) {
    var host = document.createElement("div");
    host.className = "la-host";
    host.id = "live-activity";
    host.dataset.tone = "idle";

    host.innerHTML =
      '<button type="button" class="la-pill" id="la-toggle" aria-expanded="false" aria-controls="la-panel">' +
        '<span class="la-dot" aria-hidden="true"></span>' +
        '<span class="la-id">' +
          '<span class="la-kicker" id="la-kicker">대기</span>' +
          '<span class="la-title" id="la-title"></span>' +
        "</span>" +
        '<span class="la-metrics" id="la-metrics"></span>' +
        '<span class="la-chevron" aria-hidden="true">' + chevronSvg() + "</span>" +
      "</button>" +
      '<div class="la-panel liquid-glass-elevated" id="la-panel" role="region" aria-label="라이브 상태 상세" hidden>' +
        '<div class="la-panel-head"><h2 id="la-panel-title"></h2><span id="la-panel-stamp"></span></div>' +
        '<dl class="la-rows" id="la-rows"></dl>' +
        '<div class="la-actions" id="la-actions"></div>' +
        '<p class="la-note" id="la-note"></p>' +
      "</div>";

    var titleEl = host.querySelector("#la-title");
    titleEl.textContent = title;
    document.body.appendChild(host);

    var refs = {
      host: host,
      pill: host.querySelector("#la-toggle"),
      kicker: host.querySelector("#la-kicker"),
      title: titleEl,
      metrics: host.querySelector("#la-metrics"),
      panel: host.querySelector("#la-panel"),
      panelTitle: host.querySelector("#la-panel-title"),
      stamp: host.querySelector("#la-panel-stamp"),
      rows: host.querySelector("#la-rows"),
      actions: host.querySelector("#la-actions"),
      note: host.querySelector("#la-note"),
      metricSlots: [],
      rowSlots: {},
      open: false,
      closeTimer: 0
    };

    refs.pill.addEventListener("click", function () { togglePanel(refs); });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && refs.open) {
        closePanel(refs);
        refs.pill.focus();
      }
    });

    document.addEventListener("pointerdown", function (event) {
      if (!refs.open) return;
      if (refs.host.contains(event.target)) return;
      closePanel(refs);
    });

    refs.panelTitle.textContent = title;
    return refs;
  }

  function openPanel(refs) {
    if (refs.open) return;
    refs.open = true;
    refs.pill.setAttribute("aria-expanded", "true");
    window.clearTimeout(refs.closeTimer);
    refs.panel.hidden = false;
    if (!reduceMotion.matches && refs.panel.animate) {
      refs.panel.animate(
        [
          { opacity: 0, transform: "translate3d(0,-7px,0) scale(0.985)" },
          { opacity: 1, transform: "translate3d(0,0,0) scale(1)" }
        ],
        { duration: 260, easing: EASE }
      );
    }
  }

  function closePanel(refs) {
    if (!refs.open) return;
    refs.open = false;
    refs.pill.setAttribute("aria-expanded", "false");
    if (!reduceMotion.matches && refs.panel.animate) {
      var anim = refs.panel.animate(
        [
          { opacity: 1, transform: "translate3d(0,0,0) scale(1)" },
          { opacity: 0, transform: "translate3d(0,-6px,0) scale(0.99)" }
        ],
        { duration: 180, easing: "cubic-bezier(0.4, 0, 1, 1)" }
      );
      anim.onfinish = function () {
        if (!refs.open) refs.panel.hidden = true;
      };
      refs.closeTimer = window.setTimeout(function () {
        if (!refs.open) refs.panel.hidden = true;
      }, 320);
    } else {
      refs.panel.hidden = true;
    }
  }

  function togglePanel(refs) {
    if (refs.open) closePanel(refs);
    else openPanel(refs);
  }

  function setText(el, value) {
    var next = value == null ? "" : String(value);
    if (el && el.textContent !== next) el.textContent = next;
  }

  /* ─────────────────────────── 갱신 ─────────────────────────── */

  function ensureMetricSlots(refs, count) {
    while (refs.metricSlots.length < count) {
      var wrap = document.createElement("span");
      wrap.className = "la-metric";
      var b = document.createElement("b");
      var i = document.createElement("i");
      wrap.appendChild(b);
      wrap.appendChild(i);
      refs.metrics.appendChild(wrap);
      refs.metricSlots.push({ wrap: wrap, b: b, i: i });
    }
  }

  function ensureRowSlots(refs, rows) {
    var seen = {};
    rows.forEach(function (row) {
      seen[row.key] = true;
      var slot = refs.rowSlots[row.key];
      if (!slot) {
        var dt = document.createElement("dt");
        var dd = document.createElement("dd");
        dt.textContent = row.label;
        refs.rows.appendChild(dt);
        refs.rows.appendChild(dd);
        slot = refs.rowSlots[row.key] = { dd: dd, label: row.label };
      } else if (slot.label !== row.label) {
        slot.label = row.label;
      }
      setText(slot.dd, row.value);
    });
    Object.keys(refs.rowSlots).forEach(function (key) {
      if (seen[key]) return;
      var slot = refs.rowSlots[key];
      if (slot.dd.previousSibling) slot.dd.previousSibling.remove();
      slot.dd.remove();
      delete refs.rowSlots[key];
    });
  }

  function setActions(refs, actions) {
    refs.actions.textContent = "";
    actions.forEach(function (action) {
      var el;
      if (action.href) {
        el = document.createElement("a");
        el.href = action.href;
        el.className = "liquid-btn liquid-btn-ghost";
      } else {
        el = document.createElement("button");
        el.type = "button";
        el.className = "liquid-btn liquid-btn-ghost";
        el.addEventListener("click", function () {
          var target = typeof action.click === "string" ? byId(action.click) : null;
          if (target) target.click();
          else if (typeof action.run === "function") action.run();
        });
      }
      el.textContent = action.label;
      refs.actions.appendChild(el);
    });
    refs.actions.hidden = actions.length === 0;
  }

  function render(state) {
    if (!view) return;
    var refs = view;
    refs.host.dataset.tone = state.tone || "idle";
    setText(refs.kicker, state.kicker || "");
    if (state.title) setText(refs.title, state.title);

    var metrics = state.metrics || [];
    ensureMetricSlots(refs, metrics.length);
    refs.metricSlots.forEach(function (slot, index) {
      var metric = metrics[index];
      if (!metric) {
        slot.wrap.hidden = true;
        return;
      }
      slot.wrap.hidden = false;
      slot.wrap.classList.toggle("is-accent", Boolean(metric.accent));
      setText(slot.b, metric.value);
      setText(slot.i, metric.unit || "");
    });

    ensureRowSlots(refs, state.rows || []);

    if (state.stamp != null) setText(refs.stamp, state.stamp);
    if (state.note) {
      setText(refs.note, state.note.text || "");
      refs.note.className = "la-note" + (state.note.tone ? " is-" + state.note.tone : "");
      refs.note.hidden = !state.note.text;
    } else {
      refs.note.hidden = true;
    }
    if (state.refreshActions && typeof state.refreshActions === "function") {
      state.refreshActions();
    }
  }

  /* ─────────────────────────── 토스트 ─────────────────────────── */

  var toastEl = null;
  var toastTimer = 0;

  function toast(message, tone) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "la-toast";
      toastEl.setAttribute("role", "status");
      toastEl.setAttribute("aria-live", "polite");
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = message;
    toastEl.className = "la-toast" + (tone ? " is-" + tone : "");
    if (!reduceMotion.matches && toastEl.animate) {
      toastEl.animate(
        [
          { opacity: 0, transform: "translate(-50%,10px)" },
          { opacity: 1, transform: "translate(-50%,0)" }
        ],
        { duration: 220, easing: EASE, fill: "forwards" }
      );
    } else {
      toastEl.style.opacity = "1";
      toastEl.style.transform = "translate(-50%,0)";
    }
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      if (!reduceMotion.matches && toastEl.animate) {
        var out = toastEl.animate(
          [
            { opacity: 1, transform: "translate(-50%,0)" },
            { opacity: 0, transform: "translate(-50%,8px)" }
          ],
          { duration: 200, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" }
        );
        out.onfinish = function () { toastEl.style.opacity = "0"; };
      } else {
        toastEl.style.opacity = "0";
      }
    }, 2100);
  }

  /* ─────────────────────────── 소프트 물방울 ─────────────────────────── */

  var dropEl = null;
  var dropAnims = [];

  function ensureDrop() {
    if (dropEl) return dropEl;
    dropEl = document.createElement("div");
    dropEl.className = "la-droplet";
    dropEl.setAttribute("aria-hidden", "true");
    dropEl.innerHTML = '<span class="la-drop-core"></span><span class="la-drop-rim"></span>';
    document.body.appendChild(dropEl);
    return dropEl;
  }

  function playDrop(x, y, size) {
    if (reduceMotion.matches) return;
    var el = ensureDrop();
    var core = el.firstElementChild;
    var rim = el.lastElementChild;
    dropAnims.forEach(function (anim) { try { anim.cancel(); } catch (e) {} });
    dropAnims = [];

    el.style.transform = "translate3d(" + x + "px," + y + "px,0)";
    el.style.opacity = "1";
    core.style.width = size + "px";
    core.style.height = size + "px";
    rim.style.width = size + "px";
    rim.style.height = size + "px";

    // 전역 easing 은 linear 로 두고, 구간별 easing 으로 '톡' 터지는 감각만 남긴다.
    // (전역에 ease-out 을 걸면 첫 프레임에 이미 끝까지 진행돼 버린다)
    // 크기는 dropSize() 에서 최대 72px 로 캡 → 최종 지름 100px 안팎. 인접 글자를 덮지 않는다.
    dropAnims.push(
      core.animate(
        [
          { transform: "translate(-50%,-50%) scale(0.2)", opacity: 0, easing: "cubic-bezier(0.2, 0.9, 0.3, 1)" },
          { transform: "translate(-50%,-50%) scale(1)", opacity: 0.72, offset: 0.36, easing: "cubic-bezier(0.4, 0, 0.9, 1)" },
          { transform: "translate(-50%,-50%) scale(1.25)", opacity: 0, offset: 1 }
        ],
        { duration: 440, easing: "linear" }
      )
    );
    dropAnims.push(
      rim.animate(
        [
          { transform: "translate(-50%,-50%) scale(0.55)", opacity: 0, easing: "cubic-bezier(0.2, 0.9, 0.3, 1)" },
          { transform: "translate(-50%,-50%) scale(0.96)", opacity: 0.36, offset: 0.44, easing: "cubic-bezier(0.4, 0, 0.9, 1)" },
          { transform: "translate(-50%,-50%) scale(1.36)", opacity: 0, offset: 1 }
        ],
        { duration: 460, delay: 50, easing: "linear", fill: "backwards" }
      )
    );
    var fade = el.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: 200,
      delay: 290,
      easing: "linear",
      fill: "forwards"
    });
    fade.onfinish = function () { el.style.opacity = "0"; };
    dropAnims.push(fade);
  }

  var popState = new WeakMap();

  function popDown(el) {
    if (reduceMotion.matches || !el.animate) return;
    var style = window.getComputedStyle(el);
    if (style.transform !== "none") return;
    var anim = el.animate([{ transform: "scale(0.982)" }], {
      duration: 120,
      easing: "cubic-bezier(0.4, 0, 1, 1)",
      fill: "forwards"
    });
    popState.set(el, anim);
  }

  function popUp(el) {
    var held = popState.get(el);
    if (held) {
      try { held.cancel(); } catch (e) {}
      popState.delete(el);
    }
    if (reduceMotion.matches || !el.animate) return;
    if (window.getComputedStyle(el).transform !== "none") return;
    el.animate(
      [
        { transform: "scale(0.99)", offset: 0 },
        { transform: "scale(1.003)", offset: 0.55 },
        { transform: "scale(1)", offset: 1 }
      ],
      { duration: 230, easing: EASE }
    );
  }

  function dropSize(rect) {
    var near = Math.max(rect.height * 1.25, Math.min(rect.width, 120) * 0.36);
    return Math.max(36, Math.min(72, near));
  }

  function liquidTarget(node) {
    if (!node || node.nodeType !== 1) return null;
    var el = node.closest("button, a.liquid-pill, .liquid-btn, [data-liquid]");
    if (!el) return null;
    if (el.disabled) return null;
    if (el.closest(".cam-store")) return null;
    if (el.hasAttribute("data-no-liquid")) return null;
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return null;
    return el;
  }

  function installLiquid() {
    document.addEventListener(
      "pointerdown",
      function (event) {
        if (event.button !== undefined && event.button > 0) return;
        var el = liquidTarget(event.target);
        if (!el) return;
        var rect = el.getBoundingClientRect();
        playDrop(event.clientX, event.clientY, dropSize(rect));
        popDown(el);
      },
      { passive: true }
    );

    ["pointerup", "pointercancel", "pointerleave", "blur"].forEach(function (type) {
      document.addEventListener(
        type,
        function (event) {
          var el = liquidTarget(event.target);
          if (el) popUp(el);
        },
        true
      );
    });

    // 키보드로 실행(Enter/Space)했을 때는 요소 중앙에서 물방울을 띄운다.
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" && event.key !== " ") return;
      var el = liquidTarget(event.target);
      if (!el) return;
      var rect = el.getBoundingClientRect();
      playDrop(rect.left + rect.width / 2, rect.top + rect.height / 2, dropSize(rect));
      popDown(el);
      window.setTimeout(function () { popUp(el); }, 110);
    });

    document.addEventListener("click", function (event) {
      if (event.detail !== 0) return;
      var el = liquidTarget(event.target);
      if (!el) return;
      var rect = el.getBoundingClientRect();
      playDrop(rect.left + rect.width / 2, rect.top + rect.height / 2, dropSize(rect));
    });
  }

  /* ─────────────────────────── 페이지 어댑터 ─────────────────────────── */

  function isOpen(id) {
    var el = byId(id);
    return el ? !el.hasAttribute("hidden") : false;
  }

  var adapters = {};

  /* ── 게임 ─────────────────────────────────────────────────────────────── */
  adapters.game = function () {
    var lastTime = "";
    var lastTimeAt = 0;

    function readRunning(now) {
      var time = textOf(byId("g-time"));
      if (time !== lastTime) {
        lastTime = time;
        lastTimeAt = now;
      }
      return now - lastTimeAt < 420;
    }

    return {
      title: "숫자 타자",
      interval: 130,
      actions: [
        { label: "참가자 변경", click: "student-change" },
        { label: "카메라 설정", href: "/settings/" },
        { label: "리더보드", href: "/dashboard/" }
      ],
      sample: function () {
        var now = performance.now();
        var running = readRunning(now);
        var entryOpen = isOpen("entry-modal");
        var resultOpen = isOpen("g-result");
        var live = running && !entryOpen;
        document.body.classList.toggle("game-running", live);

        var time = textOf(byId("g-time")) || "10.0";
        var length = textOf(byId("g-length")) || "0";
        var streak = textOf(byId("g-streak")) || "0";
        var speed = textOf(byId("g-speed")) || "0.0";
        var mistakes = textOf(byId("g-mistakes")) || "0";
        var best = textOf(byId("g-best")) || "0";
        var player = textOf(byId("student-current")) || "학번 입력 대기";
        var hand = textOf(byId("hand-status")) || "손 인식 대기";
        var camera = textOf(byId("status")) || "카메라 대기";
        var save = textOf(byId("r-save"));

        var cameraBad = /실패|없습니다|지원하지/.test(camera);
        var handBad = /못했|실패/.test(hand);
        var tone = "idle";
        var kicker = "대기";
        var note = null;

        if (entryOpen) {
          kicker = "참가자 등록";
          tone = "idle";
          note = { text: "학번을 등록하거나 연습 모드로 시작하세요.", tone: "" };
        } else if (resultOpen) {
          kicker = "종료";
          tone = "ok";
          note = {
            text: save || "결과 창이 열려 있습니다.",
            tone: /못했|실패/.test(save) ? "error" : ""
          };
        } else if (live) {
          kicker = "플레이 중";
          tone = "live";
          note = { text: "남은 시간 " + time + "초 · 1·2·3·지우기 입력을 받고 있습니다.", tone: "" };
        } else {
          kicker = "준비";
          tone = cameraBad || handBad ? "warn" : "ok";
          note = cameraBad || handBad
            ? { text: camera + " · " + hand, tone: "warn" }
            : { text: "1·2·3 중 하나를 누르면 10초가 시작됩니다.", tone: "" };
        }

        return {
          tone: tone,
          kicker: kicker,
          title: player,
          metrics: [
            { value: time, unit: "초" },
            { value: length, unit: "자", accent: true }
          ],
          stamp: live ? "실시간" : "",
          rows: [
            { key: "player", label: "참가자", value: player },
            { key: "time", label: "남은 시간", value: time + "초" },
            { key: "length", label: "길이", value: length + "자" },
            { key: "streak", label: "연속", value: streak },
            { key: "speed", label: "초당 글자", value: speed },
            { key: "mistakes", label: "틀린 횟수", value: mistakes },
            { key: "best", label: "최고 기록", value: best + "자" },
            { key: "camera", label: "카메라", value: camera },
            { key: "hand", label: "손 인식", value: hand }
          ],
          note: note
        };
      }
    };
  };

  /* ── 대시보드 ─────────────────────────────────────────────────────────── */
  adapters.dashboard = function () {
    var lastValue = "";
    var lastAt = Date.now();
    var seenAt = 0;

    return {
      title: "리더보드",
      interval: 900,
      actions: [
        { label: "기록 추가", click: "fabBtn" },
        { label: "편집 모드", click: "editBtn" },
        { label: "게임 열기", href: "/game/" }
      ],
      sample: function () {
        var count = textOf(byId("statCount")) || "0명";
        var best = textOf(byId("statBest")) || "—";
        var avg = textOf(byId("statAvg")) || "—";
        var plays = textOf(byId("listCount")) || "";
        var wrap = byId("listWrap");
        var failed = Boolean(wrap && wrap.querySelector(".no-result"));

        var signature = count + "|" + best + "|" + avg + "|" + plays + "|" + (failed ? 1 : 0);
        var now = Date.now();
        if (signature !== lastValue) {
          lastValue = signature;
          lastAt = now;
        }
        seenAt = now;

        var tone = failed ? "error" : "live";
        var kicker = failed ? "서버 연결 실패" : "자동 갱신 중";
        var note = failed
          ? { text: "server.py 실행 상태를 확인하세요.", tone: "error" }
          : { text: "3초마다 SQLite 기록을 다시 읽습니다.", tone: "" };

        var ago = Math.max(0, Math.round((seenAt - lastAt) / 1000));
        return {
          tone: tone,
          kicker: kicker,
          title: "리더보드",
          metrics: [
            { value: count.replace("명", ""), unit: "명" },
            { value: best.replace("자", ""), unit: "자", accent: true }
          ],
          stamp: failed ? "오프라인" : "3초 주기",
          rows: [
            { key: "count", label: "참가자", value: count },
            { key: "best", label: "최고 기록", value: best },
            { key: "avg", label: "평균 기록", value: avg },
            { key: "plays", label: "누적 플레이", value: plays || "—" },
            { key: "poll", label: "자동 새로고침", value: "3초" },
            { key: "ago", label: "마지막 변화", value: ago === 0 ? "방금" : ago + "초 전" }
          ],
          note: note
        };
      }
    };
  };

  /* ── 설정 ─────────────────────────────────────────────────────────────── */
  adapters.settings = function () {
    var savedAt = 0;
    var savedLabel = "";

    function markSaved(label) {
      savedAt = Date.now();
      savedLabel = label;
      toast(label + " 저장했습니다", "ok");
    }

    function installSaveWatch() {
      var panel = byId("calibration");
      if (!panel) return;
      panel.addEventListener("input", function (event) {
        if (event.target && event.target.type === "range") markSaved("눌림 보정");
      });
      panel.addEventListener("click", function (event) {
        var target = event.target && event.target.closest("button");
        if (!target) return;
        if (target.id === "cal-reset") markSaved("보정 초기화");
        else if (target.id === "cal-measure-air" || target.id === "cal-measure-down") {
          toast("높이를 측정하는 중입니다", "");
        } else markSaved("눌림 보정");
      });
      var clear = byId("clear-input");
      if (clear) {
        clear.addEventListener("click", function () {
          savedAt = Date.now();
          savedLabel = "입력 지우기";
        });
      }
    }

    return {
      title: "카메라 설정",
      interval: 420,
      install: installSaveWatch,
      actions: [
        { label: "게임 열기", href: "/game/" },
        { label: "눌림 측정", click: "cal-measure-down" },
        { label: "공중 측정", click: "cal-measure-air" }
      ],
      sample: function () {
        var camera = textOf(byId("status")) || "카메라 확인 중";
        var hand = textOf(byId("hand-status")) || "손 인식 확인 중";
        var calState = textOf(byId("cal-state")) || "대기";
        var press = textOf(byId("cal-press-out")) || "0.12";
        var release = textOf(byId("cal-release-out")) || "0.02";
        var depth = textOf(byId("cal-depth")) || "-";
        var column = textOf(byId("cal-col")) || "-";

        var camCount = (camera.match(/(\d+)\s*대/) || [])[1] || "0";
        var bad = /실패|없습니다|지원하지/.test(camera + " " + hand);
        var saving = Date.now() - savedAt < 1800;
        var ago = savedAt ? Math.round((Date.now() - savedAt) / 1000) : -1;

        var tone = bad ? "error" : saving ? "busy" : camCount === "0" ? "warn" : "ok";
        var kicker = bad ? "연결 오류" : saving ? "저장됨" : "연결됨";

        return {
          tone: tone,
          kicker: kicker,
          title: "카메라 설정",
          metrics: [
            { value: camCount, unit: "대" },
            { value: calState, unit: "", accent: true }
          ],
          stamp: saving ? "방금 저장" : ago >= 0 ? ago + "초 전 저장" : "변경 없음",
          rows: [
            { key: "camera", label: "카메라", value: camera },
            { key: "hand", label: "손 인식", value: hand },
            { key: "cal", label: "눌림판 상태", value: calState },
            { key: "depth", label: "현재 깊이", value: depth },
            { key: "column", label: "감지 칸", value: column },
            { key: "press", label: "눌림 기준", value: press },
            { key: "release", label: "뗌 기준", value: release },
            { key: "saved", label: "최근 저장", value: savedLabel || "—" }
          ],
          note: bad
            ? { text: camera, tone: "error" }
            : saving
            ? { text: savedLabel + " 값을 localStorage 에 저장했습니다.", tone: "ok" }
            : { text: "슬라이더와 버튼 변경은 즉시 저장됩니다.", tone: "" }
        };
      }
    };
  };

  /* ── 런처(/) ──────────────────────────────────────────────────────────── */
  adapters.index = function () {
    var summary = null;
    var failed = false;

    function load() {
      fetch("/api/dashboard?game=typing")
        .then(function (res) {
          if (!res.ok) throw new Error("http " + res.status);
          return res.json();
        })
        .then(function (data) {
          summary = data.summary || null;
          failed = false;
          tick();
        })
        .catch(function () {
          failed = true;
          summary = null;
          tick();
        });
    }

    return {
      title: "가상 키보드",
      interval: 4000,
      install: load,
      actions: [{ label: "게임 시작", href: "/game/" }, { label: "리더보드", href: "/dashboard/" }],
      sample: function () {
        var count = summary ? summary.participants : 0;
        var best = summary && summary.best != null ? summary.best : null;
        var avg = summary && summary.average != null ? summary.average : null;
        var plays = summary ? summary.total_plays : 0;
        var tone = failed ? "warn" : summary ? "ok" : "idle";
        return {
          tone: tone,
          kicker: failed ? "서버 꺼짐" : summary ? "로컬 서버 연결됨" : "확인 중",
          title: "가상 키보드",
          metrics: [
            { value: count, unit: "명" },
            best == null ? { value: "—", unit: "" } : { value: best, unit: "자", accent: true }
          ],
          stamp: "127.0.0.1:8765",
          rows: [
            { key: "server", label: "기록 서버", value: failed ? "응답 없음" : "SQLite 연결" },
            { key: "count", label: "참가자", value: count + "명" },
            { key: "best", label: "최고 기록", value: best == null ? "—" : best + "자" },
            { key: "avg", label: "평균 기록", value: avg == null ? "—" : avg + "자" },
            { key: "plays", label: "누적 플레이", value: plays + "회" }
          ],
          note: failed
            ? { text: "터미널에서 python3 server.py 를 실행하면 기록이 연결됩니다.", tone: "warn" }
            : { text: "같은 Wi-Fi 노트북에서도 접속할 수 있습니다.", tone: "" }
        };
      }
    };
  };

  /* ─────────────────────────── 부트 ─────────────────────────── */

  function pickAdapter() {
    var path = location.pathname.replace(/\/index\.html$/, "/");
    if (path === "/" || path === "") return "index";
    if (path.indexOf("/dashboard") === 0) return "dashboard";
    if (path.indexOf("/game") === 0) return "game";
    if (path.indexOf("/settings") === 0) return "settings";
    return "";
  }

  var timer = 0;
  var lastState = null;

  function tick() {
    if (!api) return;
    if (document.hidden) return;
    var state = api.sample();
    if (state) lastState = state;
    if (state) render(state);
  }

  function start(name) {
    var factory = adapters[name];
    if (!factory) return;
    var config = factory();
    view = buildShell(config.title);
    api = config;
    current = config;
    setActions(view, config.actions || []);
    if (typeof config.install === "function") config.install();
    tick();
    timer = window.setInterval(tick, config.interval || 500);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) return;
      tick();
    });
  }

  window.BarcodeLiveActivity = {
    toast: toast,
    update: function () { tick(); },
    get state() { return lastState; },
    get expanded() { return view ? view.open : false; }
  };

  installLiquid();

  /* 아주 낮은 사양에서만 유리를 정적 표면으로 낮춘다(기본값은 리퀴드 글래스). */
  function applyQualityMode() {
    var params = new URLSearchParams(location.search);
    var lite;
    if (params.get("glass") === "1") lite = false;
    else if (params.get("lite") === "1") lite = true;
    else {
      var cores = navigator.hardwareConcurrency || 8;
      var mem = navigator.deviceMemory || 8;
      var saveData = Boolean(navigator.connection && navigator.connection.saveData);
      lite = saveData || cores <= 2 || mem <= 2;
    }
    document.documentElement.classList.toggle("lite", lite);
  }

  function boot() {
    applyQualityMode();
    var name = pickAdapter();
    if (name) start(name);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
