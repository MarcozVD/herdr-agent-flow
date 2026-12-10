// A live diagram of how agents work together: one lead, what it delegated, what came back.
// Herdr gives the agents, their `hc run` children and plain terminals; scan.cjs adds each
// agent's model and tools, and the subagents Claude Code and opencode run inside their own
// process. Agents draw as boxes in the flow, plain terminals only as a list under it: they
// run things, they don't take part. There's no real percentage for an agent's work, so bars
// show running or finished, and numbers are counted, never guessed.

import { View, div, image, svg, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, spaces, focused, theme, props, run, exec, appHome, closeOverlay, layout } from "herdr";
import * as team from "./examples/team.js";
import * as platform from "./examples/platform.js";
import { SHAPES, choose } from "./shapes.js";
import { RANK, modelName, tone, middle, normalize, pair, graph, links, kids } from "./model.js";

const MOD = "agent-flow";
const FONT = "JetBrains Mono";
const SCAN_MS = 3000;
const LOG_ROWS = 40;
const KID_MAX = 250;
const SHORT = 620;      // below this height the log gives its rows to the diagram
const NARROW = 500;     // below this the flow becomes a list: a side panel is 368 wide
const LINK_LIVE_MS = 90000; // how long a message between agents counts as happening now
const TICK_MS = 15000;  // time windows in the model move on at least this often
const MAX_LANES = 3;
const EXAMPLES = { team: { data: team, name: "billing" }, platform: { data: platform, name: "payments-platform" } };
const VIEWS = { diagram: "Diagram", map: "Map", timeline: "Timeline" };
const SHAPE_NAMES = { auto: "Auto", tree: "Tree", stages: "Stages", radial: "Radial", organic: "Organic" };
const NODE_H = 44;
const SPIN = ["◐", "◓", "◑", "◒"];
const SCANNED = ["opencode", "codex", "omp"]; // agents whose folder scan.cjs must be told
const GUESS = "Guessed: this folder has more than one session of this agent, so the model and tools may be another terminal's";
const TALK = "↑ messages sent to the lead · ↓ messages from it";
const fit = (px, size = 12) => Math.max(4, Math.floor(px / (size * 0.6)));

const stateColor = (s, t) => ({ working: t.working, blocked: t.blocked, done: t.done, idle: t.idle, stale: t.unknown })[s] ?? t.dim;
const stateWord = (s) => ({ working: "running", blocked: "needs you", done: "done", idle: "idle", stale: "no activity" })[s] ?? s ?? "";

const tokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n ?? 0}`);
const clock = (ms) => new Date(ms).toTimeString().slice(0, 8);
const count = (n, more) => `${more ? "≥" : ""}${n} tool${n === 1 ? "" : "s"}`;
const toolLine = (x) => (x ? `${x.name}${x.hint ? ` ${x.hint}` : ""}` : "");

function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// What to do about a scan that failed, for its tooltip.
function diagnose(error) {
  if (/ENOENT|not found|not recognized|spawn/i.test(error)) return `${error}\n\nNode isn't on PATH. Install Node 22 or later and restart Herdr.`;
  if (/sqlite/i.test(error)) return `${error}\n\nNode 22 or later is needed to read opencode's and Codex's databases.`;
  return `${error}\n\nRun node mods/agent-flow/scan.cjs from Herdr's home folder to see the whole error.`;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// Whether a copy in the layout is on screen: copies stay alive hidden, and scanning for a
// closed panel would run node every few seconds for nothing. Not in the layout (an overlay,
// a pane) means it's up.
function has(node) {
  return node?.content?.mod === MOD || (node?.children ?? []).some(has);
}
function showing(node) {
  if (node?.content?.mod === MOD) return true;
  return (node?.children ?? []).some((c) => !c.hidden && (node.type !== "stack" || node.active === c.id) && showing(c));
}
const visible = () => props()?.overlay || panes().some((p) => p.mod === MOD) || !has(layout()) || showing(layout());

// Two keys match when every part is identical.
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export default class AgentFlow extends View {
  init(_props, cx) {
    this.sample = EXAMPLES[props()?.example] ?? null; // made-up data instead of live agents
    this.pick = this.sample ? "t1" : null; // the chosen lead; null follows focus
    this.space = null;      // the space shown; changing it starts over
    this.lastLead = null;
    this.kid = null;        // the box shown in the side panel; null is the lead
    this.scan = this.sample ? this.sample.data.scan : { sessions: [] };
    this.raw = "";
    this.busy = false;
    this.error = null;
    this.status = {};       // address -> last status, to log changes
    this.events = [];
    this.view = [props()?.view, this.stored("view")].find((v) => VIEWS[v]) ?? "diagram";
    this.expanded = false;  // "+N more" asked for every box, as a list
    this.shape = [props()?.shape, this.stored("shape")].find((v) => SHAPE_NAMES[v]) ?? "auto";
    this.placed = null;     // the Map's last layout; it only moves when the graph does
    this.sel = null;        // the Map node shown in the detail panel
    this.legend = this.stored("legend") !== "off";
    this.logOpen = false;   // the log taller, on a click on its title
    this.logScroll = ScrollHandle.new();
    this.logEnd = null;     // the newest row shown, to keep the log at its end
    this.width = 900;
    this.height = 800;
    if (this.sample) return;
    this.refresh(cx);
    cx.timer.every(SCAN_MS, (cx) => this.refresh(cx));
  }

  now() {
    return this.sample ? this.sample.data.now : Date.now();
  }

  // localStorage can be missing or refuse; the view works without it.
  stored(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  store(key, value) {
    try { localStorage.setItem(key, value); } catch { /* not remembered */ }
  }

  refresh(cx) {
    if (this.busy || !visible()) return;
    const list = this.world().agents;
    // Folders for the agents scan.cjs reads by folder, and each Claude Code terminal's pid so
    // it can tell which session runs in which terminal.
    const asks = [
      ...list.filter((a) => SCANNED.includes(a.app)).map((a) => `${a.app}=${a.cwd}`),
      ...list.filter((a) => a.app === "claude-code" && a.pid > 0).map((a) => `term=${a.pid}@${a.address}`),
      // A background session lives in the Claude daemon, outside its terminal's process tree: its name is the terminal's title.
      ...list.filter((a) => a.app === "claude-code" && a.title).map((a) => `title=${a.address}@${a.title}`),
    ];
    if (!asks.length && !list.some((a) => a.app === "claude-code")) {
      if (this.scan.sessions.length) { this.scan = { sessions: [] }; this.raw = ""; cx.notify(); }
      return;
    }
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("node", ["--no-warnings", `${appHome().replace(/^([A-Za-z]):[\\/]/, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, "/")}/mods/${MOD}/scan.cjs`, ...asks]);
        const error = r.code ? r.stderr.trim().split("\n").pop() : null;
        if (!r.code && r.stdout !== this.raw) {
          this.raw = r.stdout;
          this.scan = JSON.parse(r.stdout);
          cx.notify();
        }
        if (error !== this.error) { this.error = error; cx.notify(); }
      } catch (e) {
        this.error = String(e?.message ?? e);
        cx.notify();
      }
      this.busy = false;
    });
  }

  // Every live terminal as one shape, split into agents and plain terminals.
  world() {
    return this.sample ? normalize(this.sample.data.terminals, []) : normalize(terminals(), agents());
  }

  // What the views draw for this lead, kept until something it's built from changes: the
  // scan, the terminals, the space, the lead, the theme, or a step of the clock (messages
  // stop counting as live, finished subagents leave). Herdr renders on every change it
  // knows of and on every resize, and most of those change none of this. Status changes
  // are logged here, once each, since they always change the terminals.
  model(world, list, lead, t) {
    const wall = Date.now();
    const key = [this.raw, JSON.stringify(world), this.space, lead.address, JSON.stringify(t), Math.floor(wall / TICK_MS), this.now()];
    if (this.made && same(this.made.key, key)) return this.made.value;
    if (!this.sample) this.track(world.agents);
    const { found: sessions, guessed } = pair(world.agents, this.scan.sessions);
    const session = sessions.get(lead.address) ?? null;
    const boxes = kids(lead, list, sessions, t, wall, guessed);
    const g = graph(list, sessions, t, wall, guessed);
    const flows = links(g, this.now());
    const value = {
      sessions, session, guessed, kids: boxes, g, flows,
      flowBy: new Map(flows.map((l) => [`${l.from}>${l.to}`, l])),
      rows: this.logRows(lead, session, boxes, list, t),
    };
    this.made = { key, value };
    return value;
  }

  chosen(leads, list) {
    const f = this.sample ? null : focused()?.terminal;
    const asked = list.find((a) => a.address === (this.pick ?? f));
    const top = asked?.parent && leads.find((a) => a.address === asked.parent);
    const lead = top ?? leads.find((a) => a.address === asked?.address) ?? leads.find((a) => a.address === this.lastLead) ?? leads[0] ?? null;
    this.lastLead = lead?.address ?? null;
    return lead;
  }

  track(list) {
    for (const a of list) {
      const was = this.status[a.address];
      if (was && was !== a.status) {
        this.events.push({ t: Date.now(), address: a.address, who: a.name, text: `${a.address} ${was} → ${a.status}`, status: a.status });
        this.events = this.events.slice(-LOG_ROWS);
      }
      this.status[a.address] = a.status;
    }
  }

  logRows(lead, session, kids, list, t) {
    const who = modelName(session?.model) ?? lead.name;
    const color = tone(session?.model, t, lead.app);
    const named = (to) => (to === lead.address ? lead.name : kids.find((k) => [k.address, k.label, k.id, k.title].includes(to))?.agent) ?? to;
    const said = (x) => (x.to ? `messages ${named(x.to)}` : toolLine(x));
    const here = new Set(list.map((a) => a.address));
    const rows = this.events.filter((e) => here.has(e.address)).map((e) => ({ t: e.t, who: e.who, text: e.text, color: stateColor(e.status, t) }));
    for (const x of session?.recent ?? []) {
      rows.push({ t: x.t, who, color, text: x.delegate ? `delegates to ${x.delegate} · ${x.hint}` : x.back ? `${x.hint} came back` : said(x) });
    }
    for (const k of session?.subs ?? []) {
      for (const x of k.recent ?? []) rows.push({ t: x.t, who: k.type, color: tone(k.model, t, lead.app), text: said(x) });
    }
    for (const k of kids) {
      if (k.address) for (const x of k.recent ?? []) rows.push({ t: x.t, who: k.agent, color: k.color, text: said(x) });
    }
    return rows.filter((r) => r.t).sort((a, b) => a.t - b.t).slice(-LOG_ROWS);
  }

  /* ------- pieces ------- */

  button(id, label, t, fn) {
    return div().id(id).px(6).rounded(3).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { fn(cx); cx.notify(); }).child(label);
  }

  dot(color, live) {
    return div().w(7).h(7).rounded(4).flex_none().bg(color).when(live, (e) => e.loop("opacity", { from: 0.35, to: 1, period: 1200 }));
  }

  mark(status, t) {
    const el = div().text_color(stateColor(status, t)).flex_none();
    return status === "working" ? el.frames(SPIN, 160) : el.child(status === "done" ? "●" : status === "blocked" ? "◆" : "○");
  }

  // Running slides, because nothing knows how far along it is; finished is full.
  bar(status, color, t, width) {
    const track = div().w_full().h(6).flex_none().rounded(2).bg(t.raised).overflow_hidden().relative();
    if (status === "working") return track.child(div().absolute().top(0).w(56).h(6).rounded(2).bg(color).loop("left", { from: -56, to: width, period: 1800 }));
    if (status === "done") return track.child(div().size_full().bg(color));
    if (status === "blocked") return track.child(div().size_full().bg(color).loop("opacity", { from: 0.4, to: 1, period: 900 }));
    return track;
  }

  // Lines joining one point to n boxes (or, with `up`, n boxes back to one point). Dots run
  // along the lines of what's live.
  fan(kids, t, up) {
    const clear = "#00000000";
    const mid = (kids.length - 1) / 2;
    // A live box's path runs along the bar from the middle to it: the color of the first
    // one whose path covers this piece, in cell positions.
    const along = (from, to) => kids.find((k, i) => k.status === "working" && Math.min(i, mid) <= from && to <= Math.max(i, mid))?.color ?? t.border;
    return h_flex().w_full().h(20).flex_none().children(kids.map((k, i) => {
      const half = (show, from, to) => div().flex_1().h_full().flex().flex_col().when(up, (e) => e.justify_end())
        .child(div().w_full().h(1).bg(show ? along(from, to) : clear));
      const live = k.status === "working";
      const stem = div().w(1).h_full().bg(live ? k.color : t.border).relative()
        .when(live, (e) => e.child(div().absolute().left(-2).w(5).h(5).rounded(3).bg(k.color)
          .loop("top", { from: 0, to: 14, period: 1500 + i * 170, easing: "linear" })));
      return h_flex().flex_1().h_full().child(half(i > 0, i - 0.5, i)).child(stem).child(half(i < kids.length - 1, i, i + 0.5));
    }));
  }

  // Messages between siblings: a line of its own under the boxes, an arrow at the receiver,
  // a dot running while it's happening.
  lanes(shown, list, t, room, bg) {
    const cell = room / shown.length;
    const x = (id) => (shown.findIndex((k) => k.id === id) + 0.5) * cell;
    const now = this.now();
    return v_flex().w_full().flex_none().children(list.slice(0, MAX_LANES).map((l, i) => {
      const a = Math.round(x(l.from));
      const b = Math.round(x(l.to));
      const left = Math.min(a, b);
      const right = Math.max(a, b);
      const live = now - l.last < LINK_LIVE_MS;
      const color = live ? shown.find((k) => k.id === l.from).color : t.dim;
      const tick = (at) => div().absolute().top(0).left(at).w(1).h(8).bg(color);
      return div().id(`lane-${i}`).relative().w_full().h(18).flex_none()
        .child(tick(left)).child(tick(right))
        .child(div().absolute().top(8).left(left).w(right - left).h(1).bg(color))
        .when(live, (e) => e.child(div().absolute().top(6).w(5).h(5).rounded(3).bg(color).loop("left", { from: left, to: right, period: 1600, easing: "linear" })))
        .child(div().absolute().top(2).left(b - 4).text_size(9).text_color(color).child(b > a ? "▶" : "◀"))
        .child(h_flex().absolute().top(0).left(left).w(right - left).h(16).justify_center().items_center()
          .child(div().px(5).bg(bg).max_w(right - left - 20).truncate().text_size(11).text_color(live ? t.foreground : t.muted)
            .child(`${l.fromName} → ${l.toName}${l.n > 1 ? ` ×${l.n}` : ""}`)));
    }));
  }

  // What a box delegated in turn, as rows inside it.
  nested(k, t) {
    return (k.nested ?? []).slice(0, 3).map((n) => h_flex().id(`nested-${n.id}`).w_full().gap(5).items_center()
      .when(!!n.address, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); this.peek(n.address); }))
      .child(div().flex_none().text_color(t.dim).child("└"))
      .child(this.mark(n.status, t))
      .child(div().flex_1().min_w(0).truncate().text_color(n.color).child(`${n.name}${n.model ? ` · ${middle(modelName(n.model), 18)}` : ""}`)))
      .concat((k.nested?.length ?? 0) > 3 ? [div().pl(14).text_color(t.dim).child(`+${k.nested.length - 3} more`)] : []);
  }

  // Messages with the lead, on the box: sent up and received. `flowBy` is the routes by `from>to`.
  talk(k, flowBy, lead) {
    const up = flowBy.get(`${k.id}>${lead}`)?.n ?? 0;
    const down = flowBy.get(`${lead}>${k.id}`)?.n ?? 0;
    return [up ? `↑${up}` : "", down ? `↓${down}` : ""].filter(Boolean).join(" ");
  }

  stem(color, h = 14) {
    return div().w(1).h(h).bg(color).flex_none();
  }

  // An agent's model in `chars` characters, cut in the middle where names differ most, and
  // marked `≈` when its session was matched to the terminal by a guess.
  modelTag(id, model, guessed, color, t, chars, size = 12) {
    const name = modelName(model) ?? "model unknown";
    // Short names read better cut at the end ("Haiku 5…"); long ids differ in the middle.
    const text = name.length > 14 ? middle(name, guessed ? chars - 2 : chars) : name;
    return div().id(`model-${id}`).max_w_full().truncate().text_size(size).text_color(model ? color : t.dim)
      .child(guessed ? `${text} ≈` : text)
      .when(guessed, (e) => e.tooltip(GUESS));
  }

  // The two lines every agent gets: which agent, and which model.
  who(id, name, model, guessed, program, color, t, px) {
    return v_flex().items_center().gap(1).w_full()
      .child(h_flex().gap(6).items_center().max_w_full()
        .child(icon(program, 14, color) ?? div())
        .child(div().truncate().font_semibold().text_color(t.foreground).child(name)))
      .child(h_flex().w_full().justify_center().child(this.modelTag(id, model, guessed, color, t, fit(px))));
  }

  leadBox(lead, session, guessed, t, full) {
    const color = tone(session?.model, t, lead.app);
    const tools = session?.tools;
    return v_flex().id("lead").when(full, (e) => e.w_full()).when(!full, (e) => e.w(300).max_w_full()).p(9).gap(3).items_center().flex_none().bg(t.background)
      .border(this.kid === null ? 2 : 1).border_color(color).cursor_pointer()
      .on_click((_e, cx) => { this.kid = null; cx.notify(); })
      .child(this.who("lead", lead.name, session?.model, guessed, lead.program, color, t, full ? this.width - 60 : 280))
      .child(div().w_full().text_center().truncate().text_color(t.foreground).child(lead.title || lead.address))
      .child(h_flex().gap(6).max_w_full().items_center().text_color(t.muted)
        .child(this.mark(lead.status, t))
        .child(div().truncate().child(session?.now ? toolLine(session.now) : stateWord(lead.status))))
      .when(tools != null, (e) => e.child(h_flex().gap(10).text_color(t.dim)
        .child(`${count(tools, session.more)} this turn`)
        .when(session.ctx > 0, (x) => x.child(div().id("lead-ctx").child(`ctx ${tokens(session.ctx)}`).tooltip("Context: tokens the model holds this turn")))));
  }

  kidBox(k, t, width, flowBy) {
    const talk = this.talk(k, flowBy, this.lastLead);
    const quiet = k.status === "stale";
    const color = quiet ? t.border : k.color;
    const tight = width < 170; // four boxes side by side: drop what the detail panel repeats
    const name = k.address || tight ? (k.address ? k.agent : k.title) : `${k.agent} · ${k.title}`;
    return v_flex().id(`kid-${k.id}`).w_full().max_w(KID_MAX).p(8).gap(4).items_center().bg(t.background)
      .border(this.kid === k.id ? 2 : 1).border_color(color).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { this.kid = this.kid === k.id ? null : k.id; cx.notify(); })
      .child(this.who(k.id, name, k.model, k.guessed, k.program, k.color, t, width))
      .child(this.bar(k.status, k.color, t, width))
      .child(div().w_full().text_center().truncate().text_color(t.muted).child(k.now ? toolLine(k.now) : k.sub || " "))
      .child(h_flex().gap(6).items_center().text_color(t.dim)
        .child(this.mark(k.status, t)).child(stateWord(k.status))
        .when(k.tools != null && !tight, (e) => e.child(`· ${count(k.tools, k.more)}`))
        .when(!!talk, (e) => e.child(div().id(`talk-${k.id}`).text_color(t.foreground).child(talk).tooltip(TALK))))
      .children(this.nested(k, t));
  }

  backBox(lead, session, kids, t, full) {
    const open = kids.filter((k) => k.status === "working").length;
    const color = tone(session?.model, t, lead.app);
    return v_flex().when(full, (e) => e.w_full()).when(!full, (e) => e.w(300).max_w_full()).p(7).items_center().flex_none().bg(t.background)
      .border(1).border_color(open ? t.border : color)
      .child(div().text_color(open ? t.muted : color).font_semibold().child(`results return to ${lead.name}`))
      .child(div().text_color(t.dim).child(open ? `${open} of ${kids.length} still running` : `all ${kids.length} back`));
  }

  // Tools of the box that's open, in narrow views, where there's no side panel to show them.
  details(k, t) {
    return v_flex().gap(1).pt(2).children([
      ...(k.sub ? [div().text_color(t.muted).child(k.sub)] : []),
      ...(k.recent ?? []).slice(-5).map((x) => div().truncate().text_color(t.foreground).child(`» ${toolLine(x)}`)),
      ...(k.address ? [this.button(`peek-${k.id}`, "peek terminal", t, () => this.peek(k.address))] : []),
    ]);
  }

  // The rail down the left edge carries a live box's color from the lead to that box.
  listRow(k, t, rail, flowBy) {
    const talk = this.talk(k, flowBy, this.lastLead);
    const open = this.kid === k.id;
    const name = k.address ? k.agent : `${k.agent} · ${k.title}`;
    return h_flex().w_full().items_stretch().child(div().w(1).flex_none().bg(rail))
      .child(div().w(13).h(1).mt(16).flex_none().bg(k.status === "working" ? k.color : t.border))
      .child(v_flex().id(`kid-${k.id}`).flex_1().min_w(0).mb(6).p(7).gap(3).bg(t.background)
        .border(open ? 2 : 1).border_color(k.status === "stale" ? t.border : k.color).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.kid = open ? null : k.id; cx.notify(); })
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(this.mark(k.status, t))
          .child(icon(k.program, 13, k.color) ?? div())
          .child(div().flex_1().min_w(0).truncate().font_semibold().child(name))
          .when(k.tools != null, (e) => e.child(div().flex_none().text_color(t.dim).child(count(k.tools, k.more)))))
        .child(this.modelTag(k.id, k.model, k.guessed, k.color, t, fit(this.width - 70)))
        .child(this.bar(k.status, k.color, t, this.width))
        .child(div().truncate().text_color(t.muted).child(k.now ? toolLine(k.now) : k.sub || stateWord(k.status)))
        .when(!!talk, (e) => e.child(div().id(`talk-${k.id}`).text_color(t.foreground).child(talk).tooltip(TALK)))
        .children(this.nested(k, t))
        .when(open, (e) => e.child(this.details(k, t))));
  }

  // Not agents: what the lead started to run. Flat chips under the flow, never part of it.
  plainList(list, t) {
    return h_flex().w_full().flex_none().flex_wrap().gap(6).items_center()
      .child(div().flex_none().text_color(t.dim).child("terminals"))
      .children(list.map((k) => h_flex().id(`term-${k.address}`).gap(5).px(5).items_center().rounded(3).cursor_pointer()
        .hover((s) => s.bg(t.hover)).on_click(() => this.peek(k.address))
        .child(div().flex_none().text_color(t.dim).child("›_"))
        .child(div().max_w(150).truncate().text_color(t.muted).child(k.label ?? k.name))));
  }

  // A sequence diagram of the whole space: a column per agent, a row per thing that passed
  // between two of them, oldest on top. Flows that never touch the chosen lead show too.
  timeline(lead, g, t, room, bg) {
    const label = (n) => n.role ?? (g.byKey.has(n.parent) ? n.name : n.title || n.name);
    const gutter = room >= 560 ? 64 : 0;
    const active = new Set(g.events.flatMap((e) => [e.from, e.to]));
    const cols = [...g.nodes].sort((a, b) => (b.key === lead.address) - (a.key === lead.address) || active.has(b.key) - active.has(a.key))
      .slice(0, Math.max(2, Math.floor((room - gutter) / 92)));
    const cell = (room - gutter) / cols.length;
    const x = (key) => Math.round(gutter + (cols.findIndex((c) => c.key === key) + 0.5) * cell);
    const shown = new Set(cols.map((c) => c.key));
    const rows = g.events.filter((e) => shown.has(e.from) && shown.has(e.to)).slice(-Math.max(4, Math.floor((this.height - 330) / 24)));
    const now = this.now();
    const lifelines = () => cols.map((c) => div().absolute().top(0).left(x(c.key)).w(1).h_full().bg(t.border));
    const header = div().relative().w_full().h(40).flex_none().children(cols.map((c, i) =>
      v_flex().absolute().top(0).left(Math.round(gutter + i * cell)).w(Math.floor(cell)).px(3).items_center()
        .child(h_flex().gap(4).max_w_full().items_center().child(icon(c.program, 12, c.color) ?? div())
          .child(div().truncate().font_semibold().child(label(c))))
        .child(this.modelTag(`col-${c.key}`, c.model, c.guessed, c.color, t, fit(cell - 6)))));
    const line = (e, i) => {
      const a = x(e.from);
      const b = x(e.to);
      const left = Math.min(a, b);
      const width = Math.max(a, b) - left;
      const color = e.kind === "came back" ? t.dim : g.byKey.get(e.from).color;
      const live = now - e.t < LINK_LIVE_MS;
      return div().id(`row-${i}`).relative().w_full().h(24).flex_none().children(lifelines())
        .when(gutter > 0, (r) => r.child(div().absolute().top(4).left(0).text_color(t.dim).child(clock(e.t))))
        .child(div().absolute().top(12).left(left).w(width).h(1).bg(color))
        .when(live, (r) => r.child(div().absolute().top(10).w(5).h(5).rounded(3).bg(color).loop("left", { from: left, to: left + width, period: 1600, easing: "linear" })))
        .child(div().absolute().top(6).left(b - 4).text_size(9).text_color(color).child(b > a ? "▶" : "◀"))
        .child(h_flex().absolute().top(3).left(left).w(width).justify_center()
          .child(div().px(5).bg(bg).max_w(Math.max(30, width - 20)).truncate().text_size(11).text_color(t.muted).child(e.label ?? e.kind)));
    };
    const flow = v_flex().id("flow").flex_1().min_w(0).h_full().overflow_y_scroll().child(header);
    if (!rows.length) return flow.child(v_flex().w_full().pt(20).items_center().text_color(t.dim).child("Nothing has passed between agents yet"));
    return flow.child(div().relative().w_full().h(8).flex_none().children(lifelines())).children(rows.map(line));
  }

  // Every agent at any depth, placed by the shape of the work rather than in rows: Auto
  // picks from who talks to whom, so the arrangement changes as the work does.
  map(lead, g, flows, t, room, h) {
    const now = this.now();
    const byKey = g.byKey;
    const family = (l) => byKey.get(l.to)?.parent === l.from || byKey.get(l.from)?.parent === l.to;
    const routes = flows.filter((l) => !family(l));
    const shape = this.shape === "auto" ? choose(g.nodes, routes) : this.shape;
    const wide = room >= 700 ? 168 : room >= 480 ? 136 : 112;
    const sig = [shape, Math.round(room), Math.round(h), lead.address, ...g.nodes.map((n) => `${n.key}<${n.parent}`), ...routes.map((l) => `${l.from}>${l.to}`).sort()].join("|");
    if (this.placed?.sig !== sig) {
      this.placed = { sig, ...SHAPES[shape](g.nodes, routes, { lead: lead.address, room, W: wide, H: NODE_H, height: h }) };
    }
    const { pos, height, marks: columns = [], W = wide } = this.placed;

    // A curve leaves from the side facing the other node, so lines cross as little as they can.
    const anchor = (a, b, sideways) => {
      const ax = a.x + W / 2; const ay = a.y + NODE_H / 2;
      const bx = b.x + W / 2; const by = b.y + NODE_H / 2;
      if (sideways || Math.abs(bx - ax) / W >= Math.abs(by - ay) / NODE_H) {
        const s = bx > ax ? 1 : -1;
        return { x1: ax + s * W / 2, y1: ay, x2: bx - s * W / 2, y2: by, dx: s, dy: 0 };
      }
      const s = by > ay ? 1 : -1;
      return { x1: ax, y1: ay + s * NODE_H / 2, x2: bx, y2: by - s * NODE_H / 2, dx: 0, dy: s };
    };
    const curve = (e, a) => {
      const reach = Math.max(24, (Math.abs(a.x2 - a.x1) + Math.abs(a.y2 - a.y1)) / 2.4);
      return e.move_to(a.x1, a.y1).cubic_bezier_to(a.x2, a.y2, a.x1 + a.dx * reach, a.y1 + a.dy * reach, a.x2 - a.dx * reach, a.y2 - a.dy * reach);
    };
    const paint = (path, color) => window.paint_path(path.build(), color).absolute().top(0).left(0).size_full();
    const paths = new Map();
    const stroke = (color, width, dash) => {
      const id = `${color}/${width}/${dash}`;
      if (!paths.has(id)) paths.set(id, { color, path: dash ? PathBuilder.stroke(width).dash_array([4, 4]) : PathBuilder.stroke(width) });
      return paths.get(id);
    };
    for (const n of g.nodes) {
      if (!pos.has(n.key) || !pos.has(n.parent)) continue;
      const line = stroke(n.status === "working" ? n.color : t.border, 1, false);
      line.path = curve(line.path, anchor(pos.get(n.parent), pos.get(n.key), shape === "tree" || shape === "stages"));
    }
    const marks = [];
    for (const l of routes) {
      const a = pos.get(l.from);
      const b = pos.get(l.to);
      if (!a || !b) continue;
      const live = now - l.last < LINK_LIVE_MS;
      const color = live ? byKey.get(l.from).color : t.dim;
      const line = stroke(color, live ? 1.5 : 1, !live);
      const at = anchor(a, b);
      line.path = curve(line.path, at);
      const head = PathBuilder.fill().add_polygon([[at.x2, at.y2], [at.x2 - at.dx * 7 - at.dy * 3.5, at.y2 - at.dy * 7 - at.dx * 3.5], [at.x2 - at.dx * 7 + at.dy * 3.5, at.y2 - at.dy * 7 + at.dx * 3.5]], true);
      marks.push(paint(head, color));
      if (live) marks.push(div().absolute().left(at.x2 - 3).top(at.y2 - 3).w(6).h(6).rounded(3).bg(color).loop("opacity", { from: 0.2, to: 1, period: 1100 }));
    }

    const ups = new Map();
    for (const l of flows) if (byKey.get(l.from)?.parent === l.to) ups.set(l.from, (ups.get(l.from) ?? 0) + l.n);
    const nodes = g.nodes.filter((n) => pos.has(n.key)).map((n) => {
      const p = pos.get(n.key);
      const up = ups.get(n.key) ?? 0;
      const root = !n.parent || !byKey.has(n.parent);
      const quiet = n.status === "idle" || n.status === "stale";
      return v_flex().id(`node-${n.key}`).absolute().left(Math.round(p.x)).top(Math.round(p.y)).w(W).h(NODE_H).px(6).justify_center().bg(t.background)
        .transition("left", { duration: 450 }).transition("top", { duration: 450 })
        .border(root ? 2 : 1).border_color(quiet ? t.border : n.status === "blocked" ? t.blocked : n.color)
        .when(this.sel === n.key, (e) => e.bg(t.selected))
        .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => {
          if (root) { this.pick = n.key; this.kid = null; }
          this.sel = this.sel === n.key ? null : n.key;
          cx.notify();
        })
        .child(h_flex().gap(4).items_center().min_w(0)
          .child(this.mark(n.status, t))
          .child(icon(n.program, 11, n.color) ?? div())
          .child(div().flex_1().min_w(0).truncate().font_semibold().child(root ? n.title || n.name : n.role ?? n.name))
          .when(up > 0, (e) => e.child(div().id(`up-${n.key}`).flex_none().text_color(t.muted).child(`↑${up}`).tooltip("Messages sent to its parent"))))
        .child(this.modelTag(`node-${n.key}`, n.model, n.guessed, n.color, t, fit(W - 12, 11), 11));
    });

    const labels = columns.map((c) => div().absolute().top(0).left(c.x).text_size(11).text_color(t.dim).child(c.text));
    const running = g.nodes.filter((n) => n.status === "working").length;
    const pickShape = ([id, label]) => div().id(`shape-${id}`).px(5).rounded(3).cursor_pointer()
      .bg(this.shape === id ? t.selected : "#00000000").text_color(this.shape === id ? t.foreground : t.muted)
      .hover((e) => e.bg(t.hover)).on_click((_e, cx) => { this.shape = id; this.store("shape", id); cx.notify(); })
      .child(id === "auto" && this.shape === "auto" ? `Auto: ${SHAPE_NAMES[shape]}` : label);
    return v_flex().id("flow").flex_1().min_w(0).h_full().gap(6).overflow_y_scroll()
      .child(h_flex().flex_none().flex_wrap().justify_between().gap(8)
        .child(h_flex().flex_none().gap(12).text_color(t.dim)
          .child(`${g.nodes.length} agents`).child(`${running} running`).child(`${routes.length} direct route${routes.length === 1 ? "" : "s"}`))
        .child(h_flex().flex_none().gap(2).children(Object.entries(SHAPE_NAMES).map(pickShape))))
      .child(div().relative().w_full().h(Math.max(height, h)).flex_none()
        .children([...paths.values()].map((e) => paint(e.path, e.color))).children(labels).children(marks).children(nodes))
      .when(routes.length > 0, (e) => e.child(h_flex().flex_none().flex_wrap().gap(10).pt(2).children(routes.slice(0, 7).map((l) =>
        div().flex_none().text_color(now - l.last < LINK_LIVE_MS ? t.foreground : t.dim).child(`⇄ ${l.fromRole} → ${l.toRole}${l.n > 1 ? ` ×${l.n}` : ""}`)))));
  }

  flow(lead, session, guessed, kids, flows, flowBy, t, room, bg) {
    const narrow = room < NARROW || this.expanded;
    const flow = v_flex().id("flow").flex_1().min_w(0).h_full().items_center().overflow_y_scroll().child(this.leadBox(lead, session, guessed.has(lead.address), t, narrow));
    if (!kids.length) return flow.child(this.stem(t.border, 16)).child(div().text_color(t.dim).pb(4).child("no agents delegated"));
    const models = [...new Set(kids.map((k) => modelName(k.model)).filter(Boolean))];
    if (narrow) {
      const railAt = (i) => kids.slice(i).find((k) => k.status === "working")?.color ?? t.border;
      return flow.child(h_flex().w_full().child(this.stem(railAt(0), 10)))
        .child(v_flex().w_full().children(kids.map((k, i) => this.listRow(k, t, railAt(i), flowBy))))
        .when(this.expanded, (e) => e.child(h_flex().w_full().pl(14).child(this.button("collapse", "back to the diagram", t, () => { this.expanded = false; }))))
        .child(v_flex().w_full().flex_none().children(flows.filter((l) => l.from !== lead.address && l.to !== lead.address && kids.some((k) => k.id === l.from || k.id === l.to)).slice(0, MAX_LANES).map((l) =>
          div().pl(14).truncate().text_color(t.muted).child(`⇄ ${l.fromName} → ${l.toName}${l.n > 1 ? ` ×${l.n}` : ""}`))))
        .child(h_flex().w_full().child(this.stem(t.border, 4)))
        .child(this.backBox(lead, session, kids, t, true));
    }
    const shown = kids.slice(0, Math.max(1, Math.min(4, Math.floor(room / 150))));
    const low = this.height < SHORT;
    const ids = new Set(shown.map((k) => k.id));
    const peers = flows.filter((l) => ids.has(l.from) && ids.has(l.to));
    const trunk = shown.find((k) => k.status === "working")?.color ?? t.border;
    return flow.child(this.stem(trunk, low ? 4 : 14))
      .when(!low, (e) => e.child(h_flex().gap(6).max_w_full().text_color(t.muted).child(div().flex_none().child("delegates to"))
        .when(models.length > 0, (x) => x.child(div().truncate().text_color(t.dim).child(models.join(", "))))).child(this.stem(trunk, 8)))
      .child(this.fan(shown, t, false))
      .child(h_flex().w_full().items_stretch().children(shown.map((k) => h_flex().flex_1().min_w(0).px(5).justify_center().items_stretch()
        .child(this.kidBox(k, t, Math.min(KID_MAX, room / shown.length) - 28, flowBy)))))
      .when(peers.length > 0, (e) => e.child(this.lanes(shown, peers, t, room, bg)))
      .child(this.fan(shown, t, true))
      .when(kids.length > shown.length, (e) => e.child(this.button("more", `+${kids.length - shown.length} more`, t, () => { this.expanded = true; })))
      .child(this.stem(trunk, low ? 2 : 8))
      .child(this.backBox(lead, session, kids, t));
  }

  row(key, value, t, color) {
    return h_flex().flex_none().justify_between().gap(8).child(div().text_color(t.dim).flex_none().child(key))
      .child(div().truncate().text_color(color ?? t.foreground).child(String(value)));
  }

  side(lead, session, guessed, kids, t) {
    const k = kids.find((x) => x.id === this.kid) ?? null;
    const model = k ? k.model : session?.model;
    const color = k ? k.color : tone(model, t, lead.app);
    const list = (k ? k.recent : session?.recent) ?? [];
    const tools = k ? k.tools : session?.tools;
    const panel = v_flex().w(226).h_full().flex_none().p(10).gap(5).bg(t.background).border(1).border_color(color).overflow_hidden()
      .child(this.who("side", k ? k.agent : lead.name, model, k ? k.guessed : guessed.has(lead.address), k ? k.program : lead.program, color, t, 206))
      .child(div().truncate().text_center().text_color(t.muted).child(k ? (k.address ? `${k.title} · ${k.address}` : `${k.title} · subagent`) : `${lead.address} · lead`))
      .child(div().h(1).bg(t.border).flex_none())
      .child(this.row("state", stateWord(k ? k.status : lead.status), t, stateColor(k ? k.status : lead.status, t)));
    if (tools != null) panel.child(this.row("tools", `${(k ?? session).more ? "≥" : ""}${tools}${k ? "" : " this turn"}`, t));
    if ((k ?? session)?.ctx) panel.child(this.row("context", tokens((k ?? session).ctx), t));
    if (k?.startedAt) panel.child(this.row("ran for", elapsed((k.status === "working" ? Date.now() : k.lastAt) - k.startedAt), t));
    if (!k && session?.total) panel.child(this.row("subagents", session.total, t));
    if (k?.sub) panel.child(div().mt(4).text_color(t.muted).child(k.sub));
    panel.child(div().mt(4).text_color(t.dim).child("last tools"));
    panel.child(v_flex().flex_1().min_h(0).gap(1).overflow_hidden().children(
      (list.length ? list.filter((x) => !x.back).slice(-8) : [{ name: "none seen", hint: "" }]).map((x, i) =>
        div().id(`tool-${i}`).truncate().text_color(t.foreground).child(`» ${toolLine(x)}`))));
    if (!k || k.address) {
      panel.child(this.button("go", k ? "peek terminal" : "go to terminal", t, () => {
        if (this.sample) return;
        if (k) this.peek(k.address);
        else { run("agent.focus", { terminal: lead.address }); this.close(); }
      }));
    }
    return panel;
  }

  // What the symbols mean, and which color is which model among those on screen. Narrow, as
  // in a side panel, only the marks: the models are named on every box anyway.
  legendRow(g, t, narrow) {
    const models = new Map();
    for (const n of g.nodes) {
      const name = modelName(n.model) ?? n.name;
      if (!models.has(name)) models.set(name, n.model ? n.color : t.dim);
    }
    const item = (glyph, color, text) => h_flex().flex_none().gap(4).items_center().child(div().text_color(color).child(glyph)).child(text);
    return h_flex().flex_none().flex_wrap().gap(12).items_center().text_size(11).text_color(t.dim)
      .child(item("◐", t.working, "running")).child(item("◆", t.blocked, "needs you")).child(item("●", t.done, "done"))
      .child(item("○", t.idle, "idle"))
      .when(narrow, (e) => e.gap(8))
      .when(!narrow, (e) => e.child(item("↑↓", t.muted, "with the lead")).child(item("⇄", t.muted, "between agents")))
      .child(item("≈", t.muted, "guessed"))
      .children(narrow ? [] : [...models].slice(0, 8).map(([name, color]) => h_flex().flex_none().gap(4).items_center()
        .child(div().w(8).h(8).flex_none().bg(color)).child(middle(name, 20))));
  }

  // The Map's detail panel: any node at any depth, terminal or subagent. It floats over the
  // map's top right, so opening it doesn't squeeze and rearrange the map under it.
  nodeSide(n, g, t, width, height) {
    const s = n.session;
    const parent = g.byKey.get(n.parent);
    const tools = s?.tools;
    const panel = v_flex().id("node-side").absolute().top(this.width < NARROW ? 58 : 32).right(0).w(width).max_h(height)
      .p(10).gap(5).bg(t.background).border(1).border_color(n.color).overflow_y_scroll()
      .child(h_flex().flex_none().justify_between().gap(6)
        .child(this.who("node-side", n.role ?? n.name, n.model, n.guessed, n.program, n.color, t, 180))
        .child(this.button("node-close", "✕", t, () => { this.sel = null; })))
      .child(div().flex_none().truncate().text_center().text_color(t.muted)
        .child(n.terminal ? `${n.name} · ${n.terminal}` : `${n.name} · subagent of ${parent?.role ?? parent?.title ?? parent?.name ?? "?"}`))
      .child(div().h(1).bg(t.border).flex_none())
      .child(this.row("state", stateWord(n.status), t, stateColor(n.status, t)));
    if (tools != null) panel.child(this.row("tools", `${s.more ? "≥" : ""}${tools}${n.terminal ? " this turn" : ""}`, t));
    if (s?.ctx) panel.child(this.row("context", tokens(s.ctx), t));
    if (s?.startedAt && !n.terminal) panel.child(this.row("ran for", elapsed((n.status === "working" ? Date.now() : s.lastAt) - s.startedAt), t));
    if (s?.now) panel.child(this.row("now", toolLine(s.now), t));
    const about = n.terminal ? n.title : s?.description;
    if (about) panel.child(div().flex_none().mt(2).text_color(t.muted).child(about));
    panel.child(div().flex_none().mt(4).text_color(t.dim).child("last tools"));
    panel.child(v_flex().flex_none().gap(1).children(
      ((s?.recent ?? []).filter((x) => !x.back).slice(-8).length ? s.recent.filter((x) => !x.back).slice(-8) : [{ name: "none seen", hint: "" }])
        .map((x, i) => div().id(`node-tool-${i}`).truncate().text_color(t.foreground).child(`» ${toolLine(x)}`))));
    if (n.terminal) {
      panel.child(h_flex().flex_none().gap(4)
        .child(this.button("node-peek", "peek", t, () => this.peek(n.terminal)))
        .child(this.button("node-go", "go to terminal", t, () => {
          if (this.sample) return;
          run("agent.focus", { terminal: n.terminal });
          this.close();
        })));
    }
    return panel;
  }

  peek(address) {
    if (!this.sample) run("terminal.peek", { terminal: address });
  }

  switcher(t) {
    const tab = ([id, label]) => div().id(`view-${id}`).px(6).rounded(3).cursor_pointer()
      .bg(this.view === id ? t.selected : "#00000000").text_color(this.view === id ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.view = id; this.store("view", id); cx.notify(); }).child(label);
    return h_flex().gap(2).flex_none().children(Object.entries(VIEWS).map(tab));
  }

  close() {
    const o = props()?.overlay;
    if (o) closeOverlay(o);
  }

  chips(leads, lead, t) {
    return h_flex().gap(6).flex_wrap().flex_none().children(leads.map((a) => {
      const on = a.address === lead.address;
      return h_flex().id(`lead-${a.address}`).gap(5).px(7).py(2).items_center().rounded(3).cursor_pointer()
        .bg(on ? t.selected : t.background).hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.pick = a.address; this.kid = null; cx.notify(); })
        .child(this.dot(stateColor(a.status, t), a.status === "working"))
        .child(icon(a.program, 12, t.muted) ?? div())
        .child(div().text_color(on ? t.foreground : t.muted).max_w(170).truncate().child(`${a.name} · ${a.title || a.address}`));
    }));
  }

  // The whole log scrolls; it follows the newest row unless nothing new came. A click on its
  // title makes it taller. The same line said again in a row shows once, with a count.
  logBox(rows, t, narrow) {
    const short = this.height < SHORT;
    const runs = [];
    for (const r of rows) {
      const last = runs.at(-1);
      if (last && last.who === r.who && last.text === r.text) { last.n++; last.t = r.t; } else runs.push({ ...r, n: 1 });
    }
    const end = runs.length ? `${runs.length}|${runs.at(-1).t}|${runs.at(-1).n}` : null;
    if (end !== this.logEnd) { this.logEnd = end; if (runs.length) this.logScroll.scroll_to_item(runs.length - 1); }
    const h = this.logOpen ? Math.max(180, Math.round(this.height * 0.4)) : short ? 96 : 132;
    return v_flex().id("log").h(h).flex_none().p(8).gap(1).bg(t.background).border(1).border_color(t.border).overflow_hidden()
      .child(h_flex().id("log-title").justify_between().cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { this.logOpen = !this.logOpen; this.logEnd = null; cx.notify(); })
        .child("session log").child(this.logOpen ? "less ▾" : "more ▴"))
      .child(v_flex().id("log-rows").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.logScroll).children(runs.map((r, i) =>
        h_flex().id(`log-${i}`).flex_none().gap(narrow ? 6 : 10).when(!narrow, (e) => e.child(div().flex_none().text_color(t.dim).child(clock(r.t))))
          .child(div().w(narrow ? 76 : 92).flex_none().truncate().text_color(r.color).child(r.who))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.text))
          .when(r.n > 1, (e) => e.child(div().flex_none().text_color(t.dim).child(`×${r.n}`))))));
  }

  render() {
    const t = theme();
    const world = this.world();
    const { agents: all, plain } = world;
    // The space it's called from: props().space pins a copy to one space.
    const spaceId = this.sample ? null : props()?.space ?? focused()?.space ?? null;
    if (spaceId !== this.space) { this.space = spaceId; this.pick = this.sample ? "t1" : null; this.lastLead = null; this.kid = null; this.sel = null; this.expanded = false; }
    const list = this.sample ? all : all.filter((a) => a.space === spaceId);
    const spaceName = this.sample ? this.sample.name : spaces().find((p) => p.id === spaceId)?.name ?? "this space";
    const live = new Set(list.map((a) => a.address));
    const leads = list.filter((a) => !a.parent || !live.has(a.parent))
      .sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9) || b.seq - a.seq);
    const overlay = !!props()?.overlay;
    const root = v_flex().id("root").size_full().p(12).gap(9).bg(overlay ? t.canvas : t.chrome).font_family(FONT).text_size(12).text_color(t.foreground)
      .on_size_change((size, cx) => { this.width = size.width; this.height = size.height; cx.notify(); });
    const closer = overlay ? this.button("close", "✕", t, () => this.close()) : div();
    const lead = this.chosen(leads, list);
    if (!lead) {
      return root.child(h_flex().justify_between().child(div().font_semibold().child(spaceName)).child(closer))
        .child(v_flex().flex_1().items_center().justify_center().gap(4)
          .child(div().text_color(t.muted).child(`No agents in ${spaceName}`))
          .child(div().text_color(t.dim).child("Start one from the + menu and its work shows here")));
    }
    const { session, guessed, kids, g, flows, flowBy, rows } = this.model(world, list, lead, t);
    const picked = this.view === "map" ? g.byKey.get(this.sel) ?? null : null;
    const mine = plain.filter((k) => k.parent === lead.address);
    // Every agent and subagent of the space at work, the lead included; the same count as the Map's.
    const working = g.nodes.filter((n) => n.status === "working").length;
    const wide = this.width >= 640;
    const narrow = this.width < NARROW;
    const beside = wide && this.view !== "map";
    const room = this.width - 24 - (beside ? 236 : 0);
    const bg = overlay ? t.canvas : t.chrome;
    const mapHeight = Math.max(360, this.height - (narrow ? 280 : 330) - (mine.length ? 26 : 0));
    const body = this.view === "map" ? this.map(lead, g, flows, t, room, mapHeight) : this.view === "timeline" ? this.timeline(lead, g, t, room, bg) : this.flow(lead, session, guessed, kids, flows, flowBy, t, room, bg);
    const warnings = this.scan.warnings ?? [];
    const color = tone(session?.model, t, lead.app);

    return root
      .child(h_flex().items_center().justify_between().gap(10).flex_none().flex_wrap()
        .child(h_flex().gap(8).flex_1().min_w(160).text_size(13).font_semibold()
          .child(div().max_w(180).truncate().flex_none().child(spaceName))
          .when(this.width >= 340, (e) => e.child(div().flex_none().text_color(t.dim).child("·"))
            .child(div().flex_1().min_w(0).truncate().text_color(color).child(modelName(session?.model) ?? lead.name)))
          .child(div().flex_none().text_color(working ? t.working : t.muted).child(`${working} RUNNING`)))
        .child(h_flex().gap(8).items_center().flex_none()
          .when(!!this.error, (e) => e.child(div().id("scan-error").max_w(320).truncate().text_color(t.blocked)
            .child(`no scan: ${this.error}`).tooltip(diagnose(this.error))))
          .when(!this.error && warnings.length > 0, (e) => e.child(div().id("scan-warn").flex_none().text_color(t.blocked)
            .child("⚠ format changed").tooltip(`${warnings.join("\n")}\n\nAn agent update changed a file Agent Flow reads, so some boxes may say "model unknown". Update the mod, or open an issue with this text.`)))
          .child(this.button("legend-toggle", "?", t, () => { this.legend = !this.legend; this.store("legend", this.legend ? "on" : "off"); }))
          .child(this.switcher(t))
          .child(closer)))
      .child(this.chips(leads, lead, t))
      .when(this.legend, (e) => e.child(this.legendRow(g, t, narrow)))
      .child(h_flex().flex_1().min_h(0).gap(10).items_start()
        .when(beside, (e) => e.child(this.side(lead, session, guessed, kids, t)))
        .child(picked ? div().relative().flex_1().min_w(0).h_full().child(body).child(this.nodeSide(picked, g, t, Math.min(240, room), Math.max(160, this.height - 330))) : body))
      .when(mine.length > 0, (e) => e.child(this.plainList(mine, t)))
      .child(this.logBox(rows, t, narrow));
  }
}
