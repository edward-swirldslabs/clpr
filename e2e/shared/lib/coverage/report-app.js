// Renders coverage.json (embedded as #coverage-data) into the static report.
// Plain DOM, no dependencies; every label from the data goes in via textContent.
(function () {
  "use strict";
  const report = JSON.parse(document.getElementById("coverage-data").textContent);
  const app = document.getElementById("app");

  function el(tag, attrs, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of children.flat()) {
      if (c === undefined || c === null || c === false) continue;
      e.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
    }
    return e;
  }
  const code = (t) => el("code", { text: t });
  const num = (n) => (n === undefined || n === null ? "" : Number(n).toLocaleString());
  const pct = (n, d) => (d ? Math.round((100 * n) / d) + "%" : "–");
  function mark(kind, label) {
    const icon = kind === "hit" ? "✓" : kind === "miss" ? "✗" : "!";
    return el("span", { class: "mark " + kind }, el("span", { class: "icon", "aria-hidden": "true", text: icon }), label);
  }
  function table(headers, rows, opts) {
    const t = el("table", { class: (opts && opts.class) || "" });
    t.appendChild(
      el("thead", {}, el("tr", {}, headers.map((h) => el("th", { class: h.num ? "num" : "", text: h.label || h })))),
    );
    const body = el("tbody");
    for (const r of rows) body.appendChild(el("tr", {}, r.map((c, i) => el("td", { class: headers[i].num ? "num" : "" }, c))));
    t.appendChild(body);
    return t;
  }
  function tile(value, label) {
    return el("div", { class: "tile" }, el("div", { class: "value", text: value }), el("div", { class: "label", text: label }));
  }

  // ── tooltip (shared) ─────────────────────────────────────────────
  // Inside .viz-root so it inherits the theme's custom properties.
  const tooltip = el("div", { id: "tooltip", role: "tooltip" });
  app.appendChild(tooltip);
  function tipAt(x, y, build) {
    tooltip.replaceChildren(...build());
    tooltip.style.display = "block";
    tooltip.style.left = Math.min(x + 12, window.innerWidth - 380) + "px";
    tooltip.style.top = y + 12 + "px";
  }
  function showTip(evt, build) {
    const r = evt.target.getBoundingClientRect();
    const x = evt.clientX !== undefined && evt.type === "pointermove" ? evt.clientX : r.right;
    const y = evt.clientY !== undefined && evt.type === "pointermove" ? evt.clientY : r.bottom;
    tipAt(x, y, build);
  }
  function hideTip() {
    tooltip.style.display = "none";
  }

  // ── header ───────────────────────────────────────────────────────
  const run = report.run || {};
  const header = el("div", {});
  header.appendChild(el("h1", { text: "API surface coverage" + (run.product ? " — " + run.product : "") }));
  const meta = [];
  if (run.shard) meta.push("shard " + run.shard);
  if (run.lane) meta.push("lane " + run.lane);
  if (run.category) meta.push(run.category);
  if (run.scenarios && run.scenarios.length) meta.push("scenarios: " + run.scenarios.join(", "));
  meta.push("generated " + report.generatedAt);
  header.appendChild(el("div", { class: "secondary", text: meta.join(" · ") }));
  if (run.runUrl) header.appendChild(el("div", {}, el("a", { href: run.runUrl, text: "CI run " + (run.runId || "") })));
  const themeSel = el(
    "select",
    {
      "aria-label": "Theme",
      onchange: (e) => {
        const v = e.target.value;
        if (v === "auto") document.documentElement.removeAttribute("data-theme");
        else document.documentElement.setAttribute("data-theme", v);
      },
    },
    el("option", { value: "auto", text: "Theme: system" }),
    el("option", { value: "light", text: "Theme: light" }),
    el("option", { value: "dark", text: "Theme: dark" }),
  );
  // `#theme=light` / `#theme=dark` pins the theme for a shared link.
  const pinned = (location.hash.match(/theme=(light|dark)/) || [])[1];
  if (pinned) {
    document.documentElement.setAttribute("data-theme", pinned);
    themeSel.value = pinned;
  }
  header.appendChild(el("div", { class: "toolbar" }, themeSel));
  app.appendChild(header);

  // ── executive summary ────────────────────────────────────────────
  // coverage.json `summary` (summary.ts): covered / total per area and the
  // overall, their equal-weight mean. The trend is `trend` (the nightlies
  // before this run) plus this run.
  const AREAS = [
    ["grpc", "gRPC methods"],
    ["clprTx", "CLPR transaction types"],
    ["evmFunctions", "EVM contract functions"],
    ["evmEvents", "EVM events"],
  ];
  const DAY_MS = 86400000;
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = (iso) => {
    const d = new Date(iso);
    return MONTHS[d.getUTCMonth()] + " " + d.getUTCDate();
  };
  const areaPct = (a) => (100 * a.covered) / a.total;
  // A change in percentage points: signed, one decimal, `.0` dropped (as in render-md.ts).
  function pp(d) {
    const r = Math.round(d * 10) / 10;
    return r === 0 ? "no change" : (r > 0 ? "+" : "−") + Math.abs(r) + "pp";
  }
  function delta(d, suffix) {
    const r = Math.round(d * 10) / 10;
    const dir = r > 0 ? "up" : r < 0 ? "down" : "flat";
    return el("div", { class: "delta " + dir }, el("span", { class: "icon", "aria-hidden": "true", text: r > 0 ? "↑" : r < 0 ? "↓" : "→" }), pp(d) + suffix);
  }
  const SVG_NS = "http://www.w3.org/2000/svg";
  function svg(tag, attrs, ...children) {
    const e = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === "text") e.textContent = v;
      else e.setAttribute(k, String(v));
    }
    for (const c of children.flat()) if (c) e.appendChild(c);
    return e;
  }

  if (report.summary) renderSummary(report.summary);

  function renderSummary(s) {
    const present = AREAS.filter(([id]) => s.areas[id]);
    const labels = present.map(([, label]) => label);
    const trend = (report.trend || []).filter((p) => typeof p.overall === "number");
    const last = trend[trend.length - 1];
    const section = el("section", { class: "exec", "aria-label": "Executive summary" });

    const hero = el(
      "div",
      { class: "hero" },
      el("div", { class: "label", text: "Overall API coverage" }),
      el("div", { class: "value", text: s.overall === null ? "–" : Math.round(s.overall) + "%" }),
    );
    if (s.overall !== null && last) hero.appendChild(delta(s.overall - last.overall, " vs the baseline (" + day(last.at) + ")"));
    else hero.appendChild(el("div", { class: "muted", text: "no baseline run to compare with yet" }));
    hero.appendChild(el("div", { class: "muted", text: "mean of " + present.length + " area" + (present.length === 1 ? "" : "s") }));
    const text = el("div", { class: "exec-text" });
    text.appendChild(
      el("p", {
        text:
          "How much of the CLPR API surface this run exercised" +
          (labels.length ? ", in " + labels.length + " areas: " + labels.slice(0, -1).join(", ") + (labels.length > 1 ? " and " : "") + labels[labels.length - 1] + ". " : ". ") +
          "The overall figure gives each area the same weight. Report-only: there is no target.",
      }),
    );
    const partial = (report.sources || []).filter((x) => x.status !== "ok").length;
    if (partial) text.appendChild(el("p", {}, mark("warn", partial + (partial === 1 ? " input was" : " inputs were") + " missing or partial, so these numbers undercount (see What this report read).")));
    section.appendChild(el("div", { class: "exec-head" }, hero, text));

    if (present.length) {
      section.appendChild(el("h3", { class: "eyebrow", text: "Coverage by area — this run" }));
      const tiles = el("div", { class: "area-tiles" });
      for (const [id, label] of present) {
        const a = s.areas[id];
        tiles.appendChild(
          el(
            "div",
            { class: "area-tile" },
            el("div", { class: "label", text: label }),
            el("div", { class: "value" }, Math.round(areaPct(a)) + "%", el("span", { class: "count", text: num(a.covered) + "/" + num(a.total) })),
            el("div", { class: "meter", "aria-hidden": "true" }, el("span", { style: "width:" + areaPct(a).toFixed(1) + "%" })),
          ),
        );
      }
      section.appendChild(tiles);
      if (s.areas.evmFunctions || s.areas.evmEvents) {
        section.appendChild(
          el("div", {
            class: "muted note",
            text: "The EVM areas count the contracts the run touched, delegatecall modules once; the contracts it never touched are listed under EVM contracts.",
          }),
        );
      }
    }

    section.appendChild(el("h3", { class: "eyebrow", text: "Overall coverage trend" }));
    // In the page before the trend renders: the chart takes its width from its container.
    app.appendChild(section);
    renderTrend(section, s, trend);
  }

  function renderTrend(section, s, trend) {
    const points = trend.map((p) => Object.assign({}, p, { t: Date.parse(p.at) }));
    if (s.overall !== null) {
      points.push({ at: report.generatedAt, t: Date.parse(report.generatedAt), overall: s.overall, areas: s.areas, runId: run.runId, runUrl: run.runUrl, current: true });
    }
    const RANGES = [
      ["last", "Since the baseline run"],
      ["30", "30 days"],
      ["60", "60 days"],
      ["90", "90 days"],
    ];
    let range = "30";
    const buttons = RANGES.map(([r, label]) =>
      el("button", {
        type: "button",
        "data-range": r,
        "aria-pressed": String(r === range),
        text: label,
        onclick: () => {
          range = r;
          for (const b of buttons) b.setAttribute("aria-pressed", String(b.dataset.range === r));
          render();
        },
      }),
    );
    section.appendChild(el("div", { class: "seg", role: "group", "aria-label": "Trend range" }, buttons));
    const card = el("div", { class: "card trend" });
    const body = el("div");
    const caption = el("div", { class: "caption" });
    const tableBody = el("div");
    const details = el("details", {}, el("summary", { text: "Show as table" }), tableBody);
    card.appendChild(body);
    card.appendChild(caption);
    card.appendChild(details);
    section.appendChild(card);
    render();
    let frame = 0;
    window.addEventListener("resize", () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(render);
    });

    function inRange() {
      if (range === "last") return points.slice(-2);
      const since = points[points.length - 1].t - Number(range) * DAY_MS;
      return points.filter((p) => p.t >= since);
    }

    function render() {
      const pts = points.length ? inRange() : [];
      if (pts.length < 2) {
        body.replaceChildren(
          el("div", {
            class: "muted",
            text: !trend.length
              ? "No baseline report yet, so there is no trend to draw."
              : range === "last"
                ? "Not enough reports to compare yet."
                : "No baseline report in the last " + range + " days.",
          }),
        );
        caption.replaceChildren();
        details.hidden = true;
        return;
      }
      details.hidden = false;
      const first = pts[0];
      const end = pts[pts.length - 1];
      body.replaceChildren(chart(pts, body.clientWidth));
      caption.replaceChildren(delta(end.overall - first.overall, " from " + day(first.at) + " to " + (end.current ? "this run" : day(end.at))));
      const cols = AREAS.filter(([id]) => pts.some((p) => (p.areas || {})[id]));
      tableBody.replaceChildren(
        table(
          ["Date (UTC)", "Run", { label: "Overall", num: true }].concat(cols.map(([, label]) => ({ label: label, num: true }))),
          pts
            .slice()
            .reverse()
            .map((p) => {
              const id = p.runId ? "run " + p.runId : "–";
              return [
                p.at.slice(0, 10),
                el("span", {}, p.runUrl ? el("a", { href: p.runUrl, text: id }) : id, p.current ? " (this run)" : ""),
                p.overall.toFixed(1) + "%",
              ].concat(cols.map(([cid]) => {
                const a = (p.areas || {})[cid];
                return a ? Math.round(areaPct(a)) + "% (" + a.covered + "/" + a.total + ")" : "–";
              }));
            }),
        ),
      );
    }
  }

  // Overall % over time: a time-scaled x axis, y fixed at 0-100%. Drawn at the
  // container's width (one viewBox unit per pixel), so the text keeps its size.
  function chart(pts, width) {
    const W = Math.max(360, Math.round(width) || 1040);
    const H = 260;
    const L = 44;
    const R = 56;
    const T = 12;
    const B = 28;
    // At least a day wide, so points from the same day don't divide by zero.
    const span = pts[pts.length - 1].t - pts[0].t;
    const pad = span < DAY_MS ? (DAY_MS - span) / 2 : 0;
    const x0 = pts[0].t - pad;
    const x1 = pts[pts.length - 1].t + pad;
    const X = (t) => L + ((t - x0) / (x1 - x0)) * (W - L - R);
    const Y = (v) => T + (1 - v / 100) * (H - T - B);
    const root = svg("svg", {
      viewBox: "0 0 " + W + " " + H,
      tabindex: "0",
      "aria-label": "Overall coverage by report; the left and right arrow keys step through the reports",
    });
    for (let v = 0; v <= 100; v += 20) {
      root.appendChild(svg("line", { class: v === 0 ? "baseline" : "grid", x1: L, x2: W - R, y1: Y(v), y2: Y(v) }));
      root.appendChild(svg("text", { class: "tick", x: L - 8, y: Y(v), "text-anchor": "end", "dominant-baseline": "middle", text: v + "%" }));
    }
    // Date ticks under data points: up to five, at least 90 units apart; the last one always shows.
    const want = Math.min(5, pts.length);
    const ticks = [];
    for (let k = 0; k < want; k++) {
      const i = Math.round((k * (pts.length - 1)) / Math.max(1, want - 1));
      const x = X(pts[i].t);
      const tooClose = () => ticks.length && x - ticks[ticks.length - 1].x < 90;
      if (k < want - 1 && tooClose()) continue;
      while (tooClose()) ticks.pop();
      ticks.push({ x: x, label: pts[i].current ? "this run" : day(pts[i].at) });
    }
    for (const tk of ticks) root.appendChild(svg("text", { class: "tick", x: tk.x, y: H - 8, "text-anchor": "middle", text: tk.label }));

    const coords = pts.map((p) => [X(p.t), Y(p.overall)]);
    const line = coords.map((c) => c[0].toFixed(1) + "," + c[1].toFixed(1)).join(" ");
    root.appendChild(svg("path", { class: "wash", d: "M" + coords[0][0].toFixed(1) + "," + Y(0) + " L" + line.replace(/ /g, " L") + " L" + coords[coords.length - 1][0].toFixed(1) + "," + Y(0) + " Z" }));
    root.appendChild(svg("polyline", { class: "line", points: line }));
    const cross = svg("line", { class: "crosshair", y1: T, y2: H - B, visibility: "hidden" });
    root.appendChild(cross);
    const dots = coords.map((c) => svg("circle", { class: "dot", cx: c[0], cy: c[1], r: 4 }));
    for (const d of dots) root.appendChild(d);
    const end = pts[pts.length - 1];
    root.appendChild(svg("text", { class: "end-label", x: coords[coords.length - 1][0] + 10, y: coords[coords.length - 1][1], "dominant-baseline": "middle", text: Math.round(end.overall) + "%" }));

    let active = -1;
    function show(i, cx, cy) {
      if (active >= 0) dots[active].setAttribute("r", 4);
      active = i;
      dots[i].setAttribute("r", 6);
      cross.setAttribute("x1", coords[i][0]);
      cross.setAttribute("x2", coords[i][0]);
      cross.setAttribute("visibility", "visible");
      const p = pts[i];
      tipAt(cx, cy, () =>
        [
          el("strong", { text: p.overall.toFixed(1) + "%" }),
          el("div", { text: "overall · " + day(p.at) + (p.current ? " · this run" : " · baseline") }),
          p.runId ? el("div", { class: "secondary", text: "run " + p.runId }) : null,
        ]
          .concat(AREAS.filter(([id]) => (p.areas || {})[id]).map(([id, label]) => el("div", { class: "secondary", text: Math.round(areaPct(p.areas[id])) + "% " + label })))
          .filter(Boolean),
      );
    }
    function clear() {
      if (active >= 0) dots[active].setAttribute("r", 4);
      active = -1;
      cross.setAttribute("visibility", "hidden");
      hideTip();
    }
    // The point's position on screen, for the keyboard (the pointer has its own).
    function at(i) {
      const r = root.getBoundingClientRect();
      const k = r.width / W;
      return [r.left + coords[i][0] * k, r.top + coords[i][1] * k];
    }
    root.addEventListener("pointermove", (e) => {
      const r = root.getBoundingClientRect();
      const x = ((e.clientX - r.left) * W) / r.width;
      let best = 0;
      for (let i = 1; i < coords.length; i++) if (Math.abs(coords[i][0] - x) < Math.abs(coords[best][0] - x)) best = i;
      show(best, e.clientX, e.clientY);
    });
    root.addEventListener("pointerleave", clear);
    root.addEventListener("blur", clear);
    root.addEventListener("focus", () => {
      const i = active >= 0 ? active : pts.length - 1;
      show(i, ...at(i));
    });
    root.addEventListener("keydown", (e) => {
      const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
      if (!step) return;
      e.preventDefault();
      const i = Math.min(pts.length - 1, Math.max(0, (active >= 0 ? active : pts.length - 1) + step));
      show(i, ...at(i));
    });
    return root;
  }

  // ── what the report read ─────────────────────────────────────────
  // One row per input, in plain words: if one is missing or partial, the numbers below undercount.
  const sourceRows = [];
  const status = (s) =>
    s.status === "ok" ? mark("hit", "read") : mark(s.status === "missing" ? "miss" : "warn", s.status === "missing" ? "missing" : "partial");
  const built = (s) => (s.schema ? s.schema.repo + (s.schema.sha ? " @ " + s.schema.sha.slice(0, 10) : "") : "");
  for (const s of report.sources || []) {
    const notes = [];
    if (s.kind === "hiero-blocks") {
      if (s.blocks) notes.push(num(s.blocks.count) + " blocks (" + s.blocks.first + "–" + s.blocks.last + ")");
      if (s.softwareVersion) notes.push("node " + s.softwareVersion);
      if ((s.skew || []).length) notes.push((s.skew || []).length + " fields didn't match the node's protos (see coverage.json)");
      if (s.undecodableBlocks) notes.push(num(s.undecodableBlocks) + " blocks could not be decoded");
    }
    if (s.reason) notes.push(s.reason);
    const net = s.kind === "evm-chain" ? s.id.replace(/^evm-/, "") : s.id;
    // A Hiero node without an EVM has no contracts to look up.
    if (s.kind === "evm-chain" && !s.scanned && !((report.evm || {}).networks || {})[net]?.transactions) continue;
    const what =
      s.kind === "hiero-blocks"
        ? net + ": the node's block stream (its transactions, results and state changes)"
        : s.scanned
          ? net + ": the chain's blocks, transactions and logs"
          : net + ": contract code lookups over JSON-RPC (to name the contracts in its block stream)";
    sourceRows.push({ net, order: s.kind === "hiero-blocks" ? 0 : s.scanned ? 3 : 2, row: [what, status(s), notes.join(" · "), built(s)] });
  }
  for (const [id, g] of Object.entries(report.grpc || {})) {
    const note =
      g.phaseSplit === "ok"
        ? "before and after the tests"
        : g.phaseSplit === "node-restarted"
          ? "the node restarted during the tests: counts are lower bounds"
          : "after the tests only: counts include setup";
    sourceRows.push({ net: id, order: 1, row: [id + ": the node's gRPC call counters", mark(g.phaseSplit === "ok" ? "hit" : "warn", "read"), note, ""] });
  }
  const files = (run.testFiles || []).length;
  sourceRows.sort((a, b) => a.net.localeCompare(b.net) || a.order - b.order);
  const rows = sourceRows.map((r) => r.row);
  rows.push([
    "Test timing windows (which test file ran when)",
    files ? mark("hit", "read") : mark("warn", "missing"),
    files ? files + " test files" : "hits can't be split into setup and tests",
    "",
  ]);
  app.appendChild(el("h2", { text: "What this report read" }));
  app.appendChild(
    el(
      "div",
      { class: "card" },
      el("div", { class: "secondary", text: "The inputs collected from this run. If one is missing or partial, the numbers below undercount." }),
      table(["Input", "Status", "Details", "Built from"], rows),
    ),
  );

  // ── change since the baseline ────────────────────────────────────
  if (report.diff) {
    const d = report.diff;
    app.appendChild(el("h2", { text: "Since the baseline run" + (d.baselineRunId ? " (run " + d.baselineRunId + ")" : "") }));
    const tiles = el("div", { class: "tiles" });
    tiles.appendChild(tile(num(d.newlyCovered.length), "newly covered"));
    tiles.appendChild(tile(num(d.newlyLost.length), "no longer covered"));
    tiles.appendChild(tile(num(d.newUncoveredSurface.length), "new surface, never exercised"));
    app.appendChild(tiles);
    const card = el("div", { class: "card" });
    if (d.newlyLost.length) {
      card.appendChild(el("h3", { text: "No longer covered" }));
      card.appendChild(
        table(
          ["Key", "Covered last time by", "Those suites now"],
          d.newlyLost.map((l) => [
            code(l.key),
            l.baselineSuites.join(", ") || "–",
            Object.entries(l.suiteExits).map(([s, e]) =>
              el("div", {}, e === null ? mark("warn", s + ": did not run") : e === 0 ? mark("hit", s + ": passed") : mark("miss", s + ": failed")),
            ),
          ]),
        ),
      );
    }
    for (const [title, keys] of [["New surface, never exercised", d.newUncoveredSurface], ["Newly covered", d.newlyCovered]]) {
      if (!keys.length) continue;
      const det = el("details", {}, el("summary", { text: title + " (" + keys.length + ")" }));
      det.appendChild(el("div", {}, keys.map((k) => el("div", {}, code(k)))));
      card.appendChild(det);
    }
    app.appendChild(card);
  }

  // ── per Hiero source ─────────────────────────────────────────────
  for (const [sourceId, h] of Object.entries(report.hiero || {})) {
    app.appendChild(el("h2", { text: "Hiero node " + sourceId }));
    const surface = h.operations.surface;
    const hits = h.operations.hits;
    const LABEL = { clpr: "CLPR" };
    const groups = ["clpr"].filter((g) => surface.some((a) => a.group === g));
    const tiles = el("div", { class: "tiles" });
    for (const g of groups) {
      const arms = surface.filter((a) => a.group === g);
      const covered = arms.filter((a) => hits[a.arm] && hits[a.arm].total > 0).length;
      tiles.appendChild(tile(covered + " / " + arms.length, LABEL[g] + " transaction types exercised (" + pct(covered, arms.length) + ")"));
    }
    const codesSeen = h.productCodes.filter((c) => c.arms.length).length;
    tiles.appendChild(tile(codesSeen + " / " + h.productCodes.length, "CLPR response codes returned"));
    app.appendChild(tiles);

    const grpc = (report.grpc || {})[sourceId];
    if (grpc) renderGrpc(grpc);

    // Operations table with a filter row above it.
    app.appendChild(el("h3", { text: "CLPR transaction types" }));
    const opsCard = el("div", { class: "card" });
    const groupSel = el(
      "select",
      { "aria-label": "Group" },
      el("option", { value: "all", text: groups.map((g) => LABEL[g]).join(" + ") }),
      ...(groups.length > 1 ? groups.map((g) => el("option", { value: g, text: LABEL[g] + " only" })) : []),
    );
    const onlyMissed = el("input", { type: "checkbox", id: "missed-" + sourceId });
    const opsBody = el("div");
    function renderOps() {
      const g = groupSel.value;
      const rows = surface
        .filter((a) => g === "all" || a.group === g)
        .filter((a) => !onlyMissed.checked || !(hits[a.arm] && hits[a.arm].total))
        .map((a) => {
          const hh = hits[a.arm];
          const phases = (hh && hh.byPhase) || {};
          const suites = Object.entries((hh && hh.bySuite) || {}).sort((x, y) => y[1] - x[1]);
          const statuses = Object.entries(h.outcomes[a.arm] || {}).sort((x, y) => y[1].total - x[1].total);
          return [
            el("span", {}, code(a.arm), el("span", { class: "muted", text: " #" + a.id })),
            LABEL[a.group] || a.group,
            hh && hh.total ? mark("hit", num(hh.total)) : mark("miss", "never"),
            num(phases.setup),
            num(phases.tests),
            num(phases.post),
            suites.slice(0, 3).map(([s, n]) => el("div", {}, code(s.replace(/^.*\//, "")), el("span", { class: "muted", text: " " + n }))),
            statuses.map(([s, x]) => el("div", {}, code(s), el("span", { class: "muted", text: " " + x.total }))),
          ];
        });
      opsBody.replaceChildren(
        table(
          ["Transaction type", "Product", { label: "Total", num: true }, { label: "Setup", num: true }, { label: "Tests", num: true }, { label: "Post", num: true }, "Top test files", "Statuses"],
          rows,
        ),
      );
    }
    groupSel.addEventListener("change", renderOps);
    onlyMissed.addEventListener("change", renderOps);
    opsCard.appendChild(el("div", { class: "toolbar" }, groupSel, el("label", {}, onlyMissed, " only never-exercised")));
    opsCard.appendChild(opsBody);
    renderOps();
    app.appendChild(opsCard);

    // Outcome heatmap: exercised arms × observed statuses.
    app.appendChild(el("h3", { text: "Outcomes (arm × status, consensus only)" }));
    const armsSeen = surface.filter((a) => h.outcomes[a.arm]).map((a) => a.arm);
    const extra = Object.keys(h.outcomes).filter((a) => !armsSeen.includes(a));
    const rowsArms = armsSeen.concat(extra);
    const statusTotals = {};
    let max = 0;
    for (const a of rowsArms) {
      for (const [s, x] of Object.entries(h.outcomes[a])) {
        statusTotals[s] = (statusTotals[s] || 0) + x.total;
        max = Math.max(max, x.total);
      }
    }
    const cols = Object.keys(statusTotals).sort((x, y) => (x === "SUCCESS" ? -1 : y === "SUCCESS" ? 1 : statusTotals[y] - statusTotals[x]));
    // Five log-spaced bins; the count is always printed, so the color is a second channel.
    const edges = [1, 2, 3, 4].map((i) => Math.max(1, Math.round(Math.pow(max, i / 5))));
    const bin = (n) => 1 + edges.filter((e) => n > e).length;
    const heatCard = el("div", { class: "card" });
    if (!rowsArms.length) heatCard.appendChild(el("div", { class: "muted", text: "No transactions with results." }));
    else {
      const t = el("table", { class: "heat" });
      t.appendChild(el("thead", {}, el("tr", {}, el("th", { text: "" }), cols.map((c) => el("th", { class: "col", scope: "col", text: c })))));
      const body = el("tbody");
      for (const a of rowsArms) {
        const tr = el("tr", {}, el("th", { scope: "row" }, code(a)));
        for (const s of cols) {
          const x = h.outcomes[a][s];
          if (!x) {
            tr.appendChild(el("td", {}));
            continue;
          }
          const td = el("td", { class: "cell b" + bin(x.total), tabindex: "0", text: num(x.total) });
          const build = () => {
            const p = x.byPhase || {};
            const lines = [el("strong", { text: num(x.total) }), el("div", { text: a + " → " + s })];
            lines.push(el("div", { class: "secondary", text: "setup " + num(p.setup || 0) + " · tests " + num(p.tests || 0) + " · post " + num(p.post || 0) }));
            for (const [f, n] of Object.entries(x.bySuite || {}).sort((q, r) => r[1] - q[1]).slice(0, 4)) {
              lines.push(el("div", { class: "secondary", text: f.replace(/^.*\//, "") + ": " + n }));
            }
            return lines;
          };
          td.addEventListener("pointermove", (e) => showTip(e, build));
          td.addEventListener("focus", (e) => showTip(e, build));
          td.addEventListener("pointerleave", hideTip);
          td.addEventListener("blur", hideTip);
          tr.appendChild(td);
        }
        body.appendChild(tr);
      }
      t.appendChild(body);
      heatCard.appendChild(t);
      const legend = el("div", { class: "legend" }, el("span", { text: "count: " }));
      const bounds = [0].concat(edges, [max]);
      for (let i = 1; i <= 5; i++) {
        const lo = bounds[i - 1] + 1;
        const hi = bounds[i];
        if (hi < lo) continue;
        legend.appendChild(el("span", { class: "swatch b" + i, title: lo === hi ? String(lo) : lo + "–" + hi }));
        legend.appendChild(el("span", { class: "muted", text: (lo === hi ? lo : lo + "–" + hi) + " " }));
      }
      heatCard.appendChild(legend);
    }
    app.appendChild(heatCard);

    // Product response codes.
    app.appendChild(el("h3", { text: "CLPR response codes" }));
    const codesSeenOnly = el("input", { type: "checkbox" });
    const codesBody = el("div");
    function renderCodes() {
      codesBody.replaceChildren(
        table(
          [{ label: "Code", num: true }, "Name", "Group", "Observed on"],
          h.productCodes
            .filter((c) => !codesSeenOnly.checked || !c.arms.length)
            .map((c) => [String(c.code), code(c.name), c.group, c.arms.length ? el("span", {}, mark("hit", ""), c.arms.map((a) => code(a + " "))) : mark("miss", "never")]),
        ),
      );
    }
    codesSeenOnly.addEventListener("change", renderCodes);
    renderCodes();
    app.appendChild(el("div", { class: "card" }, el("div", { class: "toolbar" }, el("label", {}, codesSeenOnly, " only never-observed")), codesBody));

    // Request shape per exercised arm.
    app.appendChild(el("h3", { text: "Request shape" }));
    const shapeCard = el("div", { class: "card" });
    shapeCard.appendChild(
      el("div", {
        class: "secondary",
        text: "Fields are keyed <Type>.<field> and summed over every occurrence under the arm. A field counts as covered once it was set at least once.",
      }),
    );
    const shapeArms = Object.entries(h.requestShape).sort((x, y) => x[0].localeCompare(y[0]));
    for (const [arm, shape] of shapeArms) {
      const d = el("details", {});
      d.appendChild(
        el("summary", {}, code(arm), " — " + shape.covered + " / " + shape.reachable + " fields set (" + pct(shape.covered, shape.reachable) + ")"),
      );
      d.addEventListener(
        "toggle",
        () => {
          if (!d.open || d.dataset.rendered) return;
          d.dataset.rendered = "1";
          const rows = Object.entries(shape.fields)
            .sort((x, y) => x[0].localeCompare(y[0]))
            .map(([k, f]) => {
              const seen = f.values ? Object.keys(f.values).filter((v) => v !== "(none)") : [];
              const missing = f.allValues ? f.allValues.filter((v) => !seen.includes(v)) : [];
              return [
                code(k),
                f.kind,
                f.set ? mark("hit", num(f.set)) : mark("miss", "never"),
                num(f.unset),
                f.kind === "repeated" ? num(f.empty || 0) + " / " + num(f.one || 0) + " / " + num(f.many || 0) : "",
                f.allValues ? el("span", {}, seen.length + "/" + f.allValues.length + " ", missing.length && missing.length <= 12 ? el("span", { class: "muted", text: "missing: " + missing.join(", ") }) : missing.length ? el("span", { class: "muted", text: missing.length + " missing" }) : "") : "",
              ];
            });
          d.appendChild(table(["Field", "Kind", { label: "Set", num: true }, { label: "Unset", num: true }, "Empty / one / many", "Values"], rows));
        },
        { once: false },
      );
      shapeCard.appendChild(d);
    }
    app.appendChild(shapeCard);

    // Outputs.
    const o = h.outputs;
    const outCard = el("div", { class: "card" });
    const touched = Array.from(new Set(Object.keys(o.stateChanges).concat(Object.keys(o.systemStateChanges)))).sort();
    const named = o.stateSurface.filter((n) => touched.includes(n)).length;
    app.appendChild(el("h3", { text: "CLPR state changes (" + named + " of " + o.stateSurface.length + " states changed)" }));
    if (touched.some((n) => n.startsWith("#")))
      outCard.appendChild(el("div", { class: "secondary", text: "#<id> rows: state the node changed but its StateIdentifier enum doesn't name." }));
    outCard.appendChild(
      table(
        ["State"].concat(o.changeOperations.map((c) => ({ label: c, num: true }))),
        touched.map((s) => [code(s)].concat(o.changeOperations.map((c) => {
          const tx = (o.stateChanges[s] || {})[c] || 0;
          const sys = (o.systemStateChanges[s] || {})[c] || 0;
          return tx || sys ? num(tx + sys) : "";
        }))),
      ),
    );
    const untouched = o.stateSurface.filter((s) => !touched.includes(s));
    if (untouched.length) {
      const d = el("details", {}, el("summary", { text: untouched.length + " CLPR states never changed" }));
      d.appendChild(el("div", {}, untouched.map((s) => el("span", {}, code(s), " "))));
      outCard.appendChild(d);
    }
    app.appendChild(outCard);

    const clpr = (report.clpr || {})[sourceId];
    if (clpr) renderClpr(clpr);

    const skew = (report.sources || []).find((s) => s.id === sourceId);
    if (skew && skew.skew && skew.skew.length) {
      app.appendChild(el("h3", { text: "Schema skew while decoding" }));
      app.appendChild(
        el("div", { class: "card" }, table(["Type", { label: "Field", num: true }, "Kind", { label: "Count", num: true }], skew.skew.map((k) => [code(k.type), String(k.field), k.kind, num(k.count)]))),
      );
    }
  }

  function renderGrpc(g) {
    app.appendChild(el("h3", { text: "CLPR gRPC methods (queries included)" }));
    const services = g.services.slice().sort((a, b) => a.service.localeCompare(b.service));
    const calls = (svc, m) => g.methods[svc.service + "." + m];
    const excluded = new Map((g.excluded || []).map((x) => [x.method, x.reason]));
    const counted = (svc) => svc.methods.filter((m) => !excluded.has(svc.service + "." + m));
    let pc = 0, pt = 0, pTests = 0;
    for (const svc of services) {
      for (const m of counted(svc)) {
        pt++;
        const c = calls(svc, m);
        if (c && c.received) pc++;
        if (c && c.tests && c.tests.received) pTests++;
      }
    }
    const tiles = el("div", { class: "tiles" });
    tiles.appendChild(tile(pc + " / " + pt, area + " gRPC methods called (" + pct(pc, pt) + ")"));
    if (g.phaseSplit === "ok") tiles.appendChild(tile(pTests + " / " + pt, area + " gRPC methods called by tests"));
    app.appendChild(tiles);
    const card = el("div", { class: "card" });
    card.appendChild(
      el("div", {
        class: "secondary",
        text:
          "From the node's own per-method call counters (app_<Service>:<method>Rcv/Hdl/Fail). " +
          (g.phaseSplit === "ok"
            ? "\"In tests\" is the change between a snapshot taken when stage 6 started and one at the end."
            : g.phaseSplit === "node-restarted"
              ? "The node restarted during the tests, so counts are lower bounds and not split by phase."
              : "No before-tests snapshot: counts include setup."),
      }),
    );
    card.appendChild(
      table(
        ["Service", { label: "Called", num: true }, { label: "In tests", num: true }, "Never called"],
        services.map((svc) => {
          const methods = counted(svc);
          const called = methods.filter((m) => (calls(svc, m) || {}).received);
          const inTests = methods.filter((m) => ((calls(svc, m) || {}).tests || {}).received).length;
          const never = methods.filter((m) => !called.includes(m));
          return [
            code(svc.service),
            called.length ? mark("hit", called.length + "/" + methods.length + " (" + pct(called.length, methods.length) + ")") : mark("miss", "0/" + methods.length),
            g.phaseSplit === "ok" ? num(inTests) : "–",
            never.map((m) => code(m + " ")),
          ];
        }),
      ),
    );
    for (const svc of services) {
      const d = el("details", {}, el("summary", {}, code(svc.service), " methods"));
      d.appendChild(
        table(
          ["Method", { label: "Received", num: true }, { label: "Handled", num: true }, { label: "Failed", num: true }, { label: "Received in tests", num: true }],
          svc.methods.map((m) => {
            const c = calls(svc, m) || { received: 0, handled: 0, failed: 0 };
            const status = excluded.has(svc.service + "." + m)
              ? mark("warn", "not counted: " + (c.received ? num(c.received) + " received" : "never called"))
              : c.received ? mark("hit", num(c.received)) : mark("miss", "never");
            return [code(m), status, num(c.handled), num(c.failed), c.tests ? num(c.tests.received) : "–"];
          }),
        ),
      );
      card.appendChild(d);
    }
    for (const [method, reason] of excluded) card.appendChild(el("div", { class: "muted", text: "Not counted: " + method + ": " + reason + "." }));
    if (g.notInSchema.length) card.appendChild(el("div", { class: "muted", text: "Counters for methods the protos don't declare: " + g.notInSchema.join(", ") }));
    app.appendChild(card);
  }

  function renderClpr(c) {
    app.appendChild(el("h3", { text: "CLPR messages" }));
    const card = el("div", { class: "card" });
    card.appendChild(
      el(
        "div",
        { class: "secondary" },
        "Bundles are opaque on the wire; these come from the node's CLPR state changes and the bundle's child dispatches. " +
          "Inbound DATA = replies the bundle queued; inbound REPLY = the rest of the channel's received-id delta.",
      ),
    );
    const total = (m, k) => (m[k] ? m[k].total || m[k] : 0);
    const b = c.bundles;
    const tiles = el("div", { class: "tiles" });
    tiles.appendChild(tile(num(b.total), "bundles submitted"));
    tiles.appendChild(tile((b.sizes["0"] || 0) + " / " + (b.sizes["1"] || 0) + " / " + (b.sizes.N || 0), "bundle sizes 0 / 1 / N (max " + b.maxSize + ")"));
    tiles.appendChild(tile(num(b.mixed), "mixed DATA + REPLY bundles"));
    tiles.appendChild(tile(num(b.partialFailure), "partial-failure bundles"));
    tiles.appendChild(tile(num(c.acked), "queued messages acked by the peer"));
    card.appendChild(tiles);
    const row = (name, value) => [code(name), value ? mark("hit", num(value)) : mark("miss", "never")];
    card.appendChild(el("h3", { text: "Messages queued for the peer (by payload type)" }));
    card.appendChild(table(["Payload", { label: "Queued", num: true }, { label: "Taken in from peer", num: true }], c.surface.payloadArms.map((a) => row(a, total(c.queued, a)).concat([num(c.inbound[a] || 0)]))));
    card.appendChild(el("h3", { text: "Reply statuses (outcome of each inbound DATA message)" }));
    card.appendChild(table(["Status", { label: "Count", num: true }], c.surface.replyStatuses.map((s) => row(s, total(c.replyStatuses, s)))));
    card.appendChild(el("h3", { text: "Channel statuses and transitions" }));
    card.appendChild(table(["Status", { label: "Updates", num: true }], c.surface.channelStatuses.map((s) => row(s, c.channelStatuses[s] || 0))));
    card.appendChild(el("div", { style: "height:8px" }));
    card.appendChild(table(["Transition", { label: "Count", num: true }], Object.entries(c.channelTransitions).map(([t, n]) => [t, num(n)])));
    card.appendChild(el("h3", { text: "Bundle dispatches (children) and bundle outcomes" }));
    const statuses = Array.from(new Set(Object.values(c.dispatch).flatMap((m) => Object.keys(m))));
    card.appendChild(table(["Dispatch"].concat(statuses.map((s) => ({ label: s, num: true }))), Object.entries(c.dispatch).map(([d, m]) => [code(d)].concat(statuses.map((s) => (m[s] ? num(m[s]) : ""))))));
    card.appendChild(el("div", { style: "height:8px" }));
    card.appendChild(table(["Bundle status", { label: "Count", num: true }], Object.entries(b.byStatus).map(([s, n]) => [code(s), num(n)])));
    card.appendChild(el("h3", { text: "Who queued outbound messages" }));
    card.appendChild(table(["Transaction", { label: "Messages", num: true }], Object.entries(c.queuedBy).map(([a, n]) => [code(a), num(n)])));
    app.appendChild(card);
  }

  if (report.evm) renderEvm(report.evm);

  function renderEvm(e) {
    app.appendChild(el("h2", { text: "EVM contracts" }));
    app.appendChild(
      el(
        "div",
        { class: "secondary" },
        "Contracts are identified by their deployed code against the run's Foundry builds. A selector the contract doesn't declare is credited to the same repo's contract that does (delegatecall modules). " +
          "Mined calls come from the EVM chain scans and the Hiero block stream (on Hiero, with the inner calls and logs of every transaction the node traced); simulated calls (eth_call / estimateGas) from the tests' providers.",
      ),
    );
    const byId = new Map(e.surface.map((c) => [c.id, c]));
    const seen = Object.keys(e.contracts);
    const tiles = el("div", { class: "tiles" });
    let fh = 0, ft = 0, eh = 0, et = 0, rh = 0, rt = 0;
    for (const id of seen) {
      const abi = byId.get(id);
      const c = e.contracts[id];
      if (!abi) continue;
      ft += abi.functions.length;
      fh += abi.functions.filter((f) => c.functions[f.sig] || (c.simulated || {})[f.sig]).length;
      et += abi.events.length;
      eh += abi.events.filter((f) => c.events[f.sig]).length;
      rt += abi.errors.length;
      rh += abi.errors.filter((f) => c.errors[f.sig]).length;
    }
    tiles.appendChild(tile(seen.length + "", "contracts touched"));
    tiles.appendChild(tile(fh + " / " + ft, "functions called (" + pct(fh, ft) + ")"));
    tiles.appendChild(tile(eh + " / " + et, "events emitted (" + pct(eh, et) + ")"));
    tiles.appendChild(tile(rh + " / " + rt, "custom errors raised (" + pct(rh, rt) + ")"));
    app.appendChild(tiles);

    const card = el("div", { class: "card" });
    const scopeSel = el(
      "select",
      { "aria-label": "Scope" },
      el("option", { value: "src", text: "Product contracts (src/)" }),
      el("option", { value: "system", text: "CLPR system contracts on Hiero (built into the node)" }),
      el("option", { value: "all", text: "All touched contracts (incl. test + fixtures)" }),
    );
    const body = el("div");
    function render() {
      const rows = [];
      const ids = seen
        .filter((id) => scopeSel.value === "all" || (byId.get(id) || {}).scope === scopeSel.value)
        .sort((a, b) => a.localeCompare(b));
      for (const id of ids) {
        const abi = byId.get(id);
        const c = e.contracts[id];
        if (!abi) continue;
        const fns = abi.functions.filter((f) => c.functions[f.sig] || (c.simulated || {})[f.sig]).length;
        const d = el("details", {});
        d.appendChild(
          el(
            "summary",
            {},
            code(abi.name),
            el("span", { class: "muted", text: " " + abi.repo + " · " + abi.source + " · " + c.networks.join(", ") }),
            " — functions " + fns + "/" + abi.functions.length + ", events " + abi.events.filter((x) => c.events[x.sig]).length + "/" + abi.events.length + ", errors " + abi.errors.filter((x) => c.errors[x.sig]).length + "/" + abi.errors.length,
          ),
        );
        d.addEventListener("toggle", () => {
          if (!d.open || d.dataset.rendered) return;
          d.dataset.rendered = "1";
          d.appendChild(
            table(
              ["Function", "Mutability", { label: "Mined", num: true }, { label: "Reverted", num: true }, { label: "Simulated", num: true }],
              abi.functions.map((f) => {
                const h = c.functions[f.sig];
                const sim = (c.simulated || {})[f.sig];
                const any = h || sim;
                return [
                  code(f.sig),
                  f.mutability || "",
                  any ? mark("hit", num(h ? h.total : 0)) : mark("miss", "never"),
                  num(h && h.reverted),
                  sim ? num(sim.ok + sim.reverted) : "",
                ];
              }),
            ),
          );
          if (abi.events.length) {
            d.appendChild(el("div", { style: "height:8px" }));
            d.appendChild(table(["Event", { label: "Emitted", num: true }], abi.events.map((x) => [code(x.sig), c.events[x.sig] ? mark("hit", num(c.events[x.sig].total)) : mark("miss", "never")])));
          }
          if (abi.errors.length) {
            d.appendChild(el("div", { style: "height:8px" }));
            d.appendChild(table(["Custom error", { label: "Raised", num: true }], abi.errors.map((x) => [code(x.sig), c.errors[x.sig] ? mark("hit", num(c.errors[x.sig].total)) : mark("miss", "never")])));
          }
        });
        rows.push(d);
      }
      body.replaceChildren(...rows);
    }
    scopeSel.addEventListener("change", render);
    card.appendChild(el("div", { class: "toolbar" }, scopeSel));
    card.appendChild(body);
    render();
    app.appendChild(card);

    const system = e.surface.filter((c) => c.scope === "system");
    if (system.length) {
      app.appendChild(el("h3", { text: "CLPR system contracts on Hiero" }));
      app.appendChild(
        el(
          "div",
          { class: "card" },
          el("div", {
            class: "secondary",
            text:
              "Built into the node (Java, no bytecode), so identified by address on Hiero networks with an EVM. Functions come from the interface each implements; Hiero's own system contracts (HTS and the rest) aren't reported. " +
              "Calls made from inside another contract (such as the send-message wrapper's call to 0x16e) count when the node wrote a trace for the transaction; not every transaction has one.",
          }),
          table(
            ["Address", "Contract", { label: "Calls", num: true }, "Functions called"],
            system.map((c) => {
              const cov = e.contracts[c.id];
              const fns = cov ? Object.entries(cov.functions) : [];
              const total = fns.reduce((n, [, h]) => n + h.total, 0) + (cov ? Object.values(cov.simulated || {}).reduce((n, x) => n + x.ok + x.reverted, 0) : 0);
              return [
                code(c.source),
                c.name,
                total ? mark("hit", num(total)) : mark("miss", "never"),
                fns.map(([sig, h]) => el("div", {}, code(sig), el("span", { class: "muted", text: " " + num(h.total) }))),
              ];
            }),
          ),
        ),
      );
    }

    const never = e.surface.filter((c) => c.scope === "src" && c.deployable && !e.contracts[c.id]);
    if (never.length) {
      const d = el("details", {}, el("summary", { text: never.length + " product contracts with code were never touched" }));
      d.appendChild(el("div", {}, never.map((c) => el("div", {}, code(c.name), el("span", { class: "muted", text: " " + c.repo + " · " + c.source })))));
      app.appendChild(el("div", { class: "card" }, d));
    }

    app.appendChild(el("h3", { text: "Networks" }));
    app.appendChild(
      el(
        "div",
        { class: "card" },
        table(
          [
            "Network",
            "Source",
            { label: "Transactions", num: true },
            { label: "Failed", num: true },
            { label: "Creations", num: true },
            { label: "Inner calls (traced)", num: true },
            { label: "Logs (traced)", num: true },
            "Calls to unidentified code",
          ],
          Object.entries(e.networks).map(([n, s]) => [
            code(n),
            s.scanned ? "chain scan" : "block stream",
            num(s.transactions),
            num(s.failed),
            num(s.creations),
            s.scanned ? "–" : num(s.internalCalls || 0),
            s.scanned ? "–" : num(s.tracedLogs || 0),
            Object.entries(s.unidentified)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 8)
              .map(([k, v]) => el("div", {}, code(k), el("span", { class: "muted", text: " " + v }))),
          ]),
        ),
      ),
    );
  }

  app.appendChild(el("h2", { text: "Known gaps" }));
  app.appendChild(el("ul", {}, (report.knownGaps || []).map((g) => el("li", { text: g }))));
})();
