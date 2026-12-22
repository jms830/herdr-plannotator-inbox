// The Plannotator Inbox as a Herdr pane: the threads that wait on you, a thread's
// messages, and its questions as cards you answer here. It talks to the Inbox on
// this computer, or on another one (props.url), the way the Inbox's own window
// does (api.js); anything the pane doesn't draw (images, attachments, the board,
// settings) is one click away in the browser.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, TextareaState, Textarea, ScrollHandle } from "gpui-base";
import { props, theme, exec, notify, shared, setShared, layout, run, nextCommand, spaces, focused, panes, openOverlay, closeOverlay } from "herdr";
import { findInbox, Inbox } from "./api.js";
import * as M from "./model.js";

const ICONS = "mods/workspace-chrome";
const CLEAR = "#00000000";
const POLL_MS = 3000;
// How many threads wait on you, in shared state, for anything that shows a badge
// (a tab-bar button). A test copy (props.dataDir) never writes it.
const WAITING_KEY = "plannotator-inbox.waiting";
// How many threads wait on you in each space, in shared state: { "<space id>": n }
// (only spaces with some). Written whenever it changes, for anything that badges a space.
const SPACES_KEY = "plannotator-inbox.spaces";
// Another mod asks the pane to filter its list: { kind: "space", space, at } or
// { kind: "session", session, at } (`at`: ms, a new one is a new request).
const FOCUS_KEY = "plannotator-inbox.focus";
// A request older than this when the pane first looks was meant for an earlier pane.
const FOCUS_FRESH_MS = 10000;
// Keys that scroll the open list or thread (a ScrollHandle can only reveal a child).
const SCROLL_KEYS = new Set(["pageup", "pagedown", "home", "end", "up", "down"]);
const STATE_WORDS = { picked: "Answered, not sent", sent: "Sent", closed: "Closed", superseded: "Replaced by a newer question" };
// How many announced question ids are remembered (so a reload never repeats one).
const ANNOUNCED_KEEP = 500;

// Where the pane lives, by layout node id: a stack child shown in a hidden
// container (a side panel). Each can be renamed in props.
const DEFAULT_IDS = { panel: "panel", stack: "panel-body", node: "inbox", indicator: "inbox-indicator" };

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const hit = find(child, id);
    if (hit) return hit;
  }
  return null;
}

export default class InboxPane extends View {
  init(_props, cx) {
    const p = props() ?? {};
    const str = (v) => (typeof v === "string" && v ? v : null);
    this.dataDir = str(p.dataDir);
    // props.url: an Inbox on another computer, by its address (one the person published over their tailnet,
    // `plannotator inbox --tailscale`), used instead of this computer's own.
    this.url = str(p.url)?.replace(/\/+$/, "") ?? null;
    // props.machine: the Herdr machine name the Inbox's project folders belong to (null: this
    // computer), to tell which space a thread is in. Set it with props.url.
    this.machine = str(p.machine);
    // "indicator": the status bar's always-shown "Inbox · N", which watches and
    // notifies from Herdr's start. "window": the pane popped out over the window
    // (the pane opens it). Otherwise the pane.
    this.mode = p.mode === "indicator" || p.mode === "window" ? p.mode : "pane";
    this.ids = Object.fromEntries(Object.entries(DEFAULT_IDS).map(([k, d]) => [k, str(p[k]) ?? d]));
    // What a notification's click runs; by default the indicator opens the pane.
    this.openCommand = str(p.openCommand);
    // The indicator's background, a theme color name ("chrome" like Herdr's own
    // status bar; a layout whose status bar differs names its color).
    this.background = str(p.background) ?? "chrome";
    this.status = "connecting"; // connecting | offline | ready
    this.inbox = null;
    this.list = null;
    this.cursor = null;
    this.session = null;
    // props.thread opens straight onto one thread (a link from elsewhere).
    this.openId = null;
    this.thread = null;
    this.drafts = {}; // "<message id>/<question key>" -> { selected: [labels] }
    this.texts = new Map(); // same key -> TextareaState, for free-text questions
    this.sendKeys = new Map(); // what a Send posts -> its idempotency key, reused on retry
    this.folded = new Set(["quiet"]);
    // Questions already announced with a notification ("<message id>/<key>").
    this.announced = new Set();
    try { this.announced = new Set(JSON.parse(localStorage.getItem("announced") ?? "[]")); } catch {}
    this.flash = "";
    this.error = "";
    this.sending = false;
    this.polling = false;
    // A list filter: { kind: "space", space } (space null: whichever is focused) or { kind: "session", session }.
    this.filter = null;
    this.focusAt = 0;
    this.focusLooked = false;
    // Keyboard: the pane's focus handle (taken when its list or thread is clicked, never
    // from the reply box) and where each scroll area is, so the arrow and page keys can scroll.
    this.focus = cx.focus_handle();
    this.listScroll = ScrollHandle.new();
    this.threadScroll = ScrollHandle.new();
    this.listCount = 0;
    this.lastScroll = null;
    this.replies = new Map(); // thread id -> its reply box, so a draft stays with its thread
    this.newFrom = null; // the open thread's first unseen message, by index
    this.jump = false; // the thread is loading: go to its newest part once it's here
    if (this.mode !== "indicator" && M.isMessageId(p.thread)) this.enter(p.thread);
    cx.spawn(async (cx) => { await this.connect(); cx.notify(); });
    // `plannotator-inbox.open` / `.toggle` (keys, a notification's click). Herdr
    // delivers them to shown copies only, so the always-shown indicator answers.
    if (this.mode !== "window") cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "open") this.openPanel();
        else if (c === "toggle") this.togglePanel();
        cx.notify();
      }
    });
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
  }

  // ── talking to the Inbox ──────────────────────────────────────────────────

  async connect() {
    const found = this.url ? { base: this.url } : await findInbox(this.dataDir);
    if (!found) return this.offline();
    const inbox = new Inbox(found.base);
    try {
      const health = await inbox.health();
      this.inbox = inbox;
      this.session = health.serverSession ?? null;
      this.status = "ready";
      this.cursor = null;
      await this.loadList();
      if (this.openId) await this.loadThread(this.openId);
    } catch {
      this.offline();
    }
  }

  offline() {
    this.status = "offline";
    this.inbox = null;
  }

  async loadList() {
    const list = await this.inbox.threads();
    this.list = list;
    this.cursor ??= list.cursor ?? null;
    // The toolbar's Inbox button shows this count (shared state, only on a change).
    const waiting = M.waitingCount(list);
    if (!this.dataDir && shared(WAITING_KEY) !== waiting) setShared(WAITING_KEY, waiting || null);
    this.publishSpaces();
  }

  async loadThread(id) {
    const { thread } = await this.inbox.thread(id);
    if (this.openId !== id) return;
    this.thread = thread;
    if (this.jump) {
      this.jump = false;
      const count = thread.messages?.length ?? 0;
      const row = M.groupSections(this.list).flatMap((g) => g.rows).find((r) => r.thread_id === id);
      this.newFrom = M.firstNew(count, row?.unseen);
      if (count) this.threadScroll.scroll_to_item(this.newFrom ?? count - 1);
    }
    for (const m of thread.messages ?? []) {
      for (const q of m.questions ?? []) {
        const k = `${m.id}/${q.key}`;
        if (q.kind === "text" && M.isOpen(q) && !this.texts.has(k)) this.texts.set(k, TextareaState.new({ placeholder: "Your answer…", rows: 2 }));
      }
    }
  }

  // Every few seconds: what changed since the last look. A change to the open
  // thread reloads it; any change reloads the list. A restarted Inbox (a new
  // server session, or no answer) reconnects.
  poll(cx) {
    if (this.polling) return;
    this.publishSpaces();
    this.syncFocus();
    this.polling = true;
    cx.spawn(async (cx) => {
      try {
        if (this.status !== "ready") {
          await this.connect();
        } else {
          const { hello, records } = await this.inbox.events(this.cursor);
          if (hello?.serverSession && this.session && hello.serverSession !== this.session) {
            await this.connect();
          } else {
            if (hello?.cursor != null) this.cursor = hello.cursor;
            if (records.length) {
              this.announce(records);
              await this.loadList();
              if (this.openId && records.some((r) => M.recordThread(r) === this.openId)) await this.loadThread(this.openId);
            }
          }
        }
      } catch {
        this.offline();
      } finally {
        this.polling = false;
      }
      cx.notify();
    });
  }

  // A notification when an agent newly asks you something (questions and action
  // items only, each once). While an indicator is in the layout it does this and
  // the pane stays quiet, so nothing notifies twice. A test copy (props.dataDir)
  // stays quiet too.
  announce(records) {
    if (this.dataDir) return;
    if (this.mode === "pane" && this.indicatorShown()) return;
    const fresh = M.newQuestions(records, this.announced);
    if (!fresh.length) return;
    for (const q of fresh) this.announced.add(q.id);
    const kept = [...this.announced].slice(-ANNOUNCED_KEEP);
    this.announced = new Set(kept);
    localStorage.setItem("announced", JSON.stringify(kept));
    const { title, body } = M.noticeFor(fresh);
    // The click opens the pane: through the indicator (always shown, so it gets
    // the command), or props.openCommand. A hidden pane can't take a command,
    // so a pane notifying alone has no click unless openCommand names one.
    const command = this.openCommand ?? (this.mode === "indicator" ? "plannotator-inbox.open" : null);
    const action = command && !this.inboxShowing() ? { action: { name: command, args: {} } } : {};
    notify({ title, body, level: "info", ...action });
  }

  inboxShowing() {
    const root = layout();
    const panel = find(root, this.ids.panel);
    return Boolean(panel && !panel.hidden && find(root, this.ids.stack)?.active === this.ids.node);
  }

  indicatorShown() {
    const node = find(layout(), this.ids.indicator);
    return Boolean(node && !node.hidden);
  }

  openPanel() {
    run("layout.select", { stack: this.ids.stack, child: this.ids.node });
    run("layout.show", { id: this.ids.panel });
  }

  // The indicator's click: the pane, or closed if it already shows.
  togglePanel() {
    if (this.inboxShowing()) return run("layout.hide", { id: this.ids.panel });
    this.openPanel();
  }

  // The reply box of the open thread.
  get reply() {
    return this.replies.get(this.openId);
  }

  enter(id) {
    this.openId = id;
    this.lastScroll = null;
    this.thread = null;
    this.newFrom = null;
    this.jump = true;
    this.error = this.flash = "";
    if (this.replies.has(id)) return;
    const box = TextareaState.new({ placeholder: "Reply to the agent…", rows: 2 });
    box.set_auto_grow(2, 8);
    this.replies.set(id, box);
  }

  open(id, cx) {
    this.enter(id);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.loadThread(id);
        const seqs = (this.thread?.messages ?? []).map((m) => m.seq).filter(Number.isFinite);
        if (seqs.length) await this.inbox.seen(id, Math.max(...seqs), M.newKey());
        await this.loadList();
      } catch (e) {
        this.error = String(e.message ?? e);
      }
      cx.notify();
    });
  }

  back(cx) {
    this.openId = null;
    this.lastScroll = null;
    this.thread = null;
    this.error = this.flash = "";
    this.focus.focus();
    cx.notify();
  }

  // The pane as a window of its own, on the same thread: room for tables and long messages.
  popOut() {
    openOverlay({ mod: "plannotator-inbox", kind: "window", key: "plannotator-inbox", width: 760, height: 0.85,
      props: { ...props(), mode: "window", thread: this.openId } });
  }

  // The drafts as sendPlan reads them: picks, plus the free-text boxes' words.
  allDrafts() {
    const all = { ...this.drafts };
    for (const [k, state] of this.texts) all[k] = { text: state.value() };
    return all;
  }

  send(cx) {
    const thread = this.thread;
    const reply = this.reply;
    const plan = M.sendPlan(thread, this.allDrafts(), reply?.value());
    if (!plan.length || this.sending) return;
    this.sending = true;
    this.error = this.flash = "";
    cx.notify();
    cx.spawn(async (cx) => {
      let sent = 0;
      try {
        for (const post of plan) {
          // Same content, same key: a retried Send can't post twice.
          const sig = JSON.stringify(post);
          if (!this.sendKeys.has(sig)) this.sendKeys.set(sig, M.newKey());
          await this.inbox.reply(post.messageId, post, this.sendKeys.get(sig));
          this.sendKeys.delete(sig);
          for (const q of post.questions) {
            delete this.drafts[`${post.messageId}/${q.key}`];
            this.texts.delete(`${post.messageId}/${q.key}`);
          }
          sent++;
        }
        reply.set_value("");
        const answers = plan.reduce((n, p) => n + p.questions.length, 0);
        this.flash = answers ? `Sent ${answers} answer${answers > 1 ? "s" : ""} to the agent.` : "Sent to the agent.";
      } catch (e) {
        this.error = e.code === "question_revision_conflict" || e.code === "question_already_sent"
          ? "That question changed meanwhile; it has been reloaded."
          : `Not sent: ${e.message ?? e}`;
        if (sent) this.flash = `${sent} of ${plan.length} sent.`;
      } finally {
        this.sending = false;
        try {
          if (this.openId) await this.loadThread(this.openId);
          await this.loadList();
        } catch {}
      }
      cx.notify();
    });
  }

  start(cx) {
    if (this.url) return; // another computer's Inbox is never started from here
    this.status = "connecting";
    cx.notify();
    cx.spawn(async (cx) => {
      const args = ["inbox", "--background"];
      const r = this.dataDir
        ? await exec("env", [`PLANNOTATOR_DATA_DIR=${this.dataDir}`, "plannotator", ...args]).catch((e) => ({ code: 1, stderr: String(e) }))
        : await exec("plannotator", args).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) notify({ title: "Plannotator Inbox", body: (r.stderr || "plannotator inbox didn't start").trim().split("\n").pop(), level: "error" });
      await this.connect();
      cx.notify();
    });
  }

  // Try the Inbox again now, without waiting for the next poll.
  retry(cx) {
    this.status = "connecting";
    cx.notify();
    cx.spawn(async (cx) => {
      await this.connect();
      cx.notify();
    });
  }

  // ── Herdr context: spaces and filters ─────────────────────────────────────

  // The per-space waiting counts, shared (only on a change; a test copy never writes).
  publishSpaces() {
    if (this.dataDir || !this.list) return;
    const counts = M.spaceCounts(this.list, M.withPlaces(spaces(), panes()), this.machine);
    if (JSON.stringify(shared(SPACES_KEY) ?? {}) !== JSON.stringify(counts)) setShared(SPACES_KEY, counts);
  }

  // Apply a filter another mod asked for (FOCUS_KEY) once per new `at`; true when it did.
  syncFocus() {
    if (this.mode !== "pane") return false;
    const f = shared(FOCUS_KEY);
    const at = Number(f?.at);
    if (!Number.isFinite(at) || at <= this.focusAt) return false;
    const stale = !this.focusLooked && Date.now() - at > FOCUS_FRESH_MS;
    this.focusAt = at;
    this.focusLooked = true;
    if (stale) return false;
    const filter = f.kind === "space" && f.space ? { kind: "space", space: String(f.space) }
      : f.kind === "session" && f.session ? { kind: "session", session: String(f.session) } : null;
    if (!filter) return false;
    this.filter = filter;
    this.openId = null;
    this.thread = null;
    this.lastScroll = null;
    return true;
  }

  // The space a space filter means: the one it names, else the one Herdr has focused.
  filterSpace() {
    return this.filter?.space ?? focused()?.space ?? "";
  }

  // The list as the filter leaves it.
  visibleList() {
    if (!this.filter) return this.list;
    const f = this.filter.kind === "space" ? { kind: "space", space: this.filterSpace() } : this.filter;
    return M.filterList(this.list, M.filterRows(this.list, f, M.withPlaces(spaces(), panes()), this.machine));
  }

  filterLabel() {
    if (this.filter.kind === "session") return `Session ${this.filter.session.slice(0, 4)}…`;
    const id = this.filterSpace();
    return `This space: ${spaces().find((s) => s.id === id)?.name ?? id}`;
  }

  toggleSpaceFilter(cx) {
    this.filter = this.filter?.kind === "space" && this.filter.space == null ? null : { kind: "space", space: null };
    cx.notify();
  }

  clearFilter(cx) {
    this.filter = null;
    cx.notify();
  }

  // Esc or Alt+Left: back to the list, from the reply box too (its draft stays with the
  // thread); in the window, Esc on the list closes it. PageUp/PageDown/Home/End/Up/Down on the
  // pane itself (not on the reply box, which has the keyboard when it's clicked): reveal the
  // child the key means.
  onKey(e, cx) {
    if (this.openId && (e.keystroke === "escape" || e.keystroke === "alt-left")) {
      this.back(cx);
      return cx.stop_propagation();
    }
    if (this.mode === "window" && e.keystroke === "escape") return closeOverlay(props().overlay);
    if (!this.focus.is_focused() || !SCROLL_KEYS.has(e.keystroke)) return;
    const thread = Boolean(this.openId);
    const handle = thread ? this.threadScroll : this.listScroll;
    const count = thread ? (this.thread?.messages?.length ?? 0) : this.listCount;
    const pos = { y: handle.offset().y, view: handle.viewport_size().height, content: handle.content_size().height };
    const hit = M.scrollTarget(e.keystroke, pos, count, this.lastScroll);
    if (!hit) return;
    this.lastScroll = hit;
    handle.scroll_to_item(hit.index);
    cx.stop_propagation();
  }

  openInBrowser(cx) {
    if (!this.inbox) return;
    cx.open_url(this.openId ? this.inbox.threadUrl(this.openId) : this.inbox.threadUrl(null));
  }

  // ── drawing ───────────────────────────────────────────────────────────────

  render() {
    const t = this.mode === "indicator" ? theme() : M.palette(theme());
    if (this.mode === "indicator") return this.indicator(t);
    this.syncFocus();
    return v_flex().id("inbox-root").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.focus).on_key_down((e, cx) => this.onKey(e, cx))
      .child(this.header(t))
      .when(this.status === "ready" && !this.openId && Boolean(this.filter), (el) => el.child(this.filterChip(t)))
      .child(this.status === "ready" ? (this.openId ? this.threadView(t) : this.listView(t)) : this.placeholder(t));
  }

  // The status bar's piece, drawn like Herdr's own status bar beside it.
  indicator(t) {
    const ready = this.status === "ready";
    const n = ready ? M.waitingCount(this.list) : 0;
    return h_flex().id("indicator").size_full().px(12).gap(6).items_center().justify_center()
      .bg(t[this.background] ?? t.chrome).border_t(1).border_color(t.border).text_size(11.8)
      .text_color(n ? t.foreground : t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click(() => this.togglePanel())
      .child(svg("mods/plannotator-inbox/inbox.svg").size(12).text_color(n ? t.accent : t.muted))
      .child(div().child("Inbox"))
      .when(n > 0, (el) => el.child(
        div().px(6).h(16).rounded(8).bg(t.accent).text_color(t.accent_foreground).text_size(10.5).font_semibold()
          .flex().items_center().child(String(n))))
      .when(!ready, (el) => el.child(div().text_color(t.dim).child(this.status === "offline" ? "off" : "…")));
  }

  // Where this Inbox is: its host (props.url), else this computer.
  source() {
    return this.url ? M.hostOf(this.url) ?? this.url : null;
  }

  // Everything you can press goes through here: a name for screen readers, a Tab stop with a
  // visible ring (Enter or Space presses it), and a press that never drags the popped-out window.
  // The element needs a border for the ring.
  press(t, el, label, onClick) {
    return el.role("button").accessibility_label(label).tab_index(0).focus((s) => s.border_color(t.accent))
      .cursor_pointer().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(onClick);
  }

  // A 36 px square with an icon.
  iconButton(t, id, icon, label, onClick) {
    return this.press(t, div().id(id).flex_none().size(36).rounded(9).border(1).border_color(CLEAR).flex().items_center().justify_center()
      .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).active((s) => s.bg(t.selected)), label, onClick)
      .tooltip(label).child(svg(icon).size(16));
  }

  // The one filled button of a screen.
  solidButton(t, id, label, onClick) {
    return this.press(t, div().id(id).flex_none().self_start().px(14).h(34).rounded(9).border(1).border_color(CLEAR).flex().items_center()
      .bg(t.solid).text_color(t.solid_foreground).font_semibold().hover((s) => s.opacity(0.88)), label, onClick).child(label);
  }

  // A small tinted label. `tone` is a color; the text is that color, lifted until it reads.
  pill(t, label, tone) {
    const ground = M.mix(t.background, tone, 0.2);
    return div().flex_none().px(8).h(20).rounded(10).bg(ground).text_color(M.readable(tone, [ground], t.foreground))
      .text_size(11).font_semibold().whitespace_nowrap().flex().items_center().child(label);
  }

  // Row one: in the list, the title and how many wait; in a thread, one wide Back button that holds
  // the thread's name. Then the window and browser buttons. Fits 280 px.
  // Row two, on the list: which Inbox (its full address in the tooltip) and the space filter.
  header(t) {
    const waiting = M.waitingCount(this.list);
    const spaceOn = this.filter?.kind === "space" && this.filter.space == null;
    const host = this.source();
    const name = this.thread?.thread_name || this.thread?.subject || "…";
    const top = h_flex().h(46).flex_none().px(6).gap(2).items_center()
      .child(this.openId
        ? this.press(t, h_flex().id("back").flex_1().min_w(0).h(36).pl(6).pr(10).gap(6).items_center().rounded(9).border(1).border_color(CLEAR)
          .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected)), `Back to the Inbox from ${name}`, (_e, cx) => this.back(cx))
          .tooltip("Back to the Inbox (Esc)")
          .child(svg(`${ICONS}/chevron-left.svg`).size(16).flex_none().text_color(t.muted))
          .child(div().flex_1().min_w(0).truncate().text_size(13.5).font_semibold().child(name))
        : h_flex().flex_1().min_w(0).pl(8).gap(8).items_center()
          .child(div().flex_none().text_size(15).font_semibold().child("Inbox"))
          .when(waiting > 0, (el) => el.child(this.pill(t, `${waiting} waiting`, t.accent))))
      .when(this.status === "ready" && this.mode === "pane", (el) => el.child(
        this.iconButton(t, "pop-out", "mods/plannotator-inbox/expand.svg", "Open in a larger window", () => this.popOut())))
      .when(this.status === "ready", (el) => el.child(
        this.iconButton(t, "open-browser", "mods/plannotator-inbox/external.svg", "Open in browser", (_e, cx) => this.openInBrowser(cx))))
      .when(this.mode === "window", (el) => el.child(
        this.iconButton(t, "close-window", `${ICONS}/x.svg`, "Close", () => closeOverlay(props().overlay))));
    return v_flex().flex_none().bg(t.chrome).border_b(1).border_color(t.line)
      .child(top)
      .when(!this.openId, (el) => el.child(h_flex().pl(14).pr(8).pb(6).gap(8).items_center()
        .child(div().id("inbox-source").flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim)
          .tooltip(this.url ?? "The Inbox on this computer").child(host ?? "this computer"))
        .when(this.status === "ready", (row) => row.child(
          this.press(t, div().id("this-space").flex_none().px(10).h(28).rounded(14).border(1).border_color(spaceOn ? t.ask_line : t.line).flex().items_center()
            .text_size(12).whitespace_nowrap().text_color(spaceOn ? t.foreground : t.muted).when(spaceOn, (e) => e.bg(t.mine))
            .hover((s) => s.bg(t.hover).text_color(t.foreground)), spaceOn ? "Show threads from every space" : "Show only this space", (_e, cx) => this.toggleSpaceFilter(cx))
            .tooltip(spaceOn ? "Show threads from every space" : "Only threads in the space you're in").child("This space")))));
  }

  // The active filter; pressing it clears it.
  filterChip(t) {
    return h_flex().flex_none().px(10).py(8).items_center().border_b(1).border_color(t.line)
      .child(this.press(t, h_flex().id("clear-filter").min_w(0).gap(8).items_center().pl(12).pr(10).h(28).rounded(14).border(1).border_color(t.ask_line)
        .bg(t.mine).text_size(12).hover((s) => s.bg(t.hover)), `Clear filter: ${this.filterLabel()}`, (_e, cx) => this.clearFilter(cx))
        .tooltip("Clear filter")
        .child(div().min_w(0).truncate().child(this.filterLabel()))
        .child(svg(`${ICONS}/x.svg`).size(12).flex_none().text_color(t.muted)));
  }

  placeholder(t) {
    const offline = this.status === "offline";
    const host = this.source();
    // Another computer's Inbox: say which, and only offer to look again (never to start one here).
    if (host) {
      return v_flex().flex_1().p(18).gap(12).text_color(t.muted)
        .child(div().child(offline ? `Can't reach ${host}.` : `Connecting to ${host}…`))
        .when(offline, (el) => el
          .child(this.solidButton(t, "retry-inbox", "Retry", (_e, cx) => this.retry(cx)))
          .child(div().text_size(12).text_color(t.dim).child("Check that its Inbox is running and published, and that this computer can reach it. It tries again every few seconds.")));
    }
    return v_flex().flex_1().p(18).gap(12).text_color(t.muted)
      .child(div().child(offline ? "The Plannotator Inbox isn't running." : "Connecting to the Plannotator Inbox…"))
      .when(offline, (el) => el
        .child(this.solidButton(t, "start-inbox", "Start the Inbox", (_e, cx) => this.start(cx)))
        .child(div().text_size(12).text_color(t.dim).child("It also starts by itself when an agent sends you something.")));
  }

  // A scroll area whose bar always shows: how much there is stays in view.
  scrollArea(id, handle) {
    return v_flex().id(id).flex_1().min_h(0).overflow_y_scrollbar().mode("always").track_scroll(handle)
      .on_mouse_down("left", (_e, cx) => { this.focus.focus(); cx.stop_propagation(); });
  }

  listView(t) {
    const groups = M.groupSections(this.visibleList());
    const body = this.scrollArea("inbox-list", this.listScroll).pb(10);
    if (!groups.length) {
      this.listCount = 0;
      // Filtered to nothing, with threads outside the filter: say so, and offer them all.
      if (this.filter && M.groupSections(this.list).length) {
        return body.child(v_flex().p(18).gap(12).text_color(t.muted)
          .child(div().child(this.filter.kind === "session" ? "No threads from that session." : "No threads in this space."))
          .child(this.solidButton(t, "show-all", "Show all", (_e, cx) => this.clearFilter(cx))));
      }
      return body.child(div().p(18).text_color(t.muted).child("Nothing in your Inbox."));
    }
    const children = groups.flatMap((g) => {
      const folded = this.folded.has(g.id);
      const tone = M.toneOf(t, g.id);
      const head = this.press(t, h_flex().id(`sec-${g.id}`).flex_none().mx(8).mt(8).h(32).px(6).gap(8).items_center().rounded(8).border(1).border_color(CLEAR)
        .text_size(12.5).font_semibold().hover((s) => s.bg(t.hover)), `${g.label}, ${g.rows.length}, ${folded ? "folded" : "open"}`,
      (_e, cx) => { folded ? this.folded.delete(g.id) : this.folded.add(g.id); cx.notify(); })
        .child(svg(`${ICONS}/chevron-${folded ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
        .child(div().text_color(M.readable(tone, [t.background], t.foreground)).child(g.label))
        .child(div().text_color(t.dim).font_medium().child(String(g.rows.length)));
      return [head, ...(folded ? [] : g.rows.map((r) => this.row(t, r)))];
    });
    this.listCount = children.length;
    return body.children(children);
  }

  // A thread as a card: its project (in that project's color) and age, its name, then what it says or asks.
  row(t, r) {
    const fresh = Boolean(r.unread || r.unseen > 0) && r.section !== "sent" && r.section !== "quiet";
    const project = r.project?.name ?? this.list?.projects?.find((p) => p.id === r.project_id)?.name ?? "";
    const hue = M.readable(M.hueOf(t, project), [t.card, t.hover], t.foreground);
    const name = r.thread_name || r.subject || "(no subject)";
    const pill = M.rowPill(r);
    const says = r.questions?.prompt || r.latest_preview || "";
    const label = [fresh && "Unread", name, project, pill?.label, M.ago(r.last_at)].filter(Boolean).join(", ");
    return this.press(t, v_flex().id(`row-${r.thread_id}`).flex_none().ml(8).mr(14).mt(6).px(12).py(10).gap(4).rounded(11).border(1).border_color(t.line).bg(t.card)
      .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected)), label, (_e, cx) => this.open(r.thread_id, cx))
      .child(h_flex().gap(6).items_center().text_size(11.5)
        .child(div().flex_none().size(8).rounded(3).bg(hue))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(hue).child(project))
        .child(div().flex_none().text_color(t.dim).child(M.ago(r.last_at))))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(13.5).text_color(fresh ? t.foreground : t.muted)
          .when(fresh, (el) => el.font_semibold()).child(name))
        .when(fresh, (el) => el.child(div().flex_none().size(8).rounded(4).bg(t.accent))))
      .when(Boolean(says || pill), (el) => el.child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(says))
        .when(Boolean(pill), (row) => row.child(this.pill(t, pill.label, t[pill.tone])))));
  }

  threadView(t) {
    const thread = this.thread;
    const scroll = this.scrollArea("inbox-thread", this.threadScroll).pb(12);
    if (!thread) return v_flex().flex_1().min_h(0).child(scroll.child(div().p(18).text_color(this.error ? t.blocked : t.muted).child(this.error || "Loading…")));
    const plan = M.sendPlan(thread, this.allDrafts(), this.reply.value());
    return v_flex().flex_1().min_h(0)
      .child(scroll.children((thread.messages ?? []).map((m, i) => this.message(t, m, i))))
      .child(this.composer(t, plan));
  }

  // The agent's messages are neutral cards led by its mark; yours are tinted and set in from the left.
  // The "New" line belongs to the message under it, so a message's index is its place in the scroll area.
  message(t, m, i) {
    const agent = m.author?.kind === "agent";
    const body = M.displayBody(m.body);
    const who = agent ? m.author?.name || "Agent" : "You";
    const hue = agent ? M.hueOf(t, who) : t.accent;
    const mark = M.mix(t.background, hue, 0.24);
    return v_flex().flex_none().pt(10).pl(agent ? 10 : 36).pr(16).gap(10)
      .when(i === this.newFrom, (el) => el.child(h_flex().gap(8).items_center().text_size(11.5).font_semibold().text_color(M.readable(t.accent, [t.background], t.foreground))
        .child(div().flex_1().h(1).bg(t.ask_line)).child("New since you looked").child(div().flex_1().h(1).bg(t.ask_line))))
      .child(v_flex().px(12).py(11).gap(9).rounded(12).border(1).border_color(agent ? t.line : M.mix(t.background, t.accent, 0.34)).bg(agent ? t.card : t.mine)
        .child(h_flex().gap(8).items_center().text_size(12.5)
          .child(div().flex_none().size(22).rounded(7).bg(mark).text_color(M.readable(hue, [mark], t.foreground)).text_size(11.5).font_semibold()
            .flex().items_center().justify_center().child(m.author?.host === "pi" ? "π" : who.slice(0, 1).toUpperCase()))
          .child(div().flex_1().min_w(0).truncate().font_semibold().child(who))
          .child(div().flex_none().text_size(11.5).text_color(t.dim).child(M.ago(m.created_at))))
        .when(Boolean(body), (el) => el.child(this.markdown(`md-${m.id}`, body, m)))
        .children((m.questions ?? []).map((q) => this.question(t, m, q))));
  }

  markdown(id, text, message) {
    return TextView.markdown(id, text).selectable(true).on_link_click((url, cx) => this.openLink(url, message, cx));
  }

  openLink(url, message, cx) {
    const to = M.linkTarget(url, message, this.thread);
    if (to.url) return cx.open_url(to.url);
    if (!this.inbox) return;
    if (to.thread && to.thread !== this.openId) return this.open(to.thread, cx);
    cx.open_url(`${this.inbox.base}/#${to.hash}`);
  }

  question(t, m, q) {
    const k = `${m.id}/${q.key}`;
    const open = M.isOpen(q);
    const card = v_flex().p(12).gap(9).rounded(11).border(1).border_color(open ? t.ask_line : t.line).bg(open ? t.ask : t.background)
      .when(open, (el) => el.child(h_flex().child(this.pill(t, q.kind === "multi" ? "Question · pick any" : "Question", t.accent))))
      .child(div().text_size(13.5).font_semibold().child(q.prompt ?? ""))
      .when(Boolean(q.context), (el) => el.child(div().text_size(12.5).text_color(t.muted).child(this.markdown(`ctx-${k}`, M.displayBody(q.context), m))));
    if (q.kind === "action") return card.child(div().text_size(12).text_color(t.muted).child("An action item: open it in the browser to mark it done."));
    if (!open) {
      const a = q.answer;
      const said = a ? [...(a.selected ?? []), a.other, a.text].filter(Boolean).join(", ") : "";
      const sent = q.state === "sent";
      return card.child(h_flex().gap(6).items_start().text_size(12).text_color(t.muted)
        .child(svg(`${ICONS}/${sent ? "circle-check" : "clock"}.svg`).size(14).mt(1).flex_none().text_color(sent ? t.done : t.dim))
        .child(div().flex_1().min_w(0).child(`${STATE_WORDS[q.state] ?? q.state ?? ""}${said ? `: ${said}` : ""}`)));
    }
    if (q.kind === "text") {
      const state = this.texts.get(k);
      return card.when(Boolean(state), (el) => el.child(this.field(t, state)))
        .when(Boolean(q.suggested_text), (el) => el.child(div().text_size(12).text_color(t.muted).child(`Suggested: ${q.suggested_text}`)));
    }
    const chosen = new Set(this.drafts[k]?.selected ?? []);
    return card.children((q.choices ?? []).map((c, i) => this.choice(t, `ch-${m.id}-${q.key}-${i}`, q, c, chosen.has(c.label), (_e, cx) => { this.pick(k, q, c.label); cx.notify(); })));
  }

  choice(t, id, q, c, on, onClick) {
    const multi = q.kind === "multi";
    const box = div().flex_none().mt(1).size(16).rounded(multi ? 5 : 8).border(1).border_color(on ? t.accent : t.control).flex().items_center().justify_center()
      .when(on, (el) => (multi
        ? el.bg(t.accent).child(svg(`${ICONS}/check.svg`).size(11).text_color(t.accent_foreground))
        : el.child(div().size(8).rounded(4).bg(t.accent))));
    return this.press(t, h_flex().id(id).w_full().px(10).py(9).gap(10).items_start().rounded(9).border(1).border_color(on ? t.accent : t.line)
      .bg(on ? t.mine : t.background).hover((s) => s.bg(on ? t.mine : t.hover)),
    [c.label, c.recommended && "recommended", on && "selected"].filter(Boolean).join(", "), onClick)
      .child(box)
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(div().font_medium().child(c.label))
        .when(Boolean(c.description), (el) => el.child(div().text_size(12).text_color(t.muted).child(c.description)))
        .when(Boolean(c.recommended), (el) => el.child(h_flex().child(this.pill(t, "Recommended", t.done)))));
  }

  pick(k, q, label) {
    const selected = new Set(this.drafts[k]?.selected ?? []);
    if (q.kind === "multi") selected.has(label) ? selected.delete(label) : selected.add(label);
    else if (selected.has(label)) selected.clear();
    else { selected.clear(); selected.add(label); }
    this.drafts[k] = { selected: [...selected] };
  }

  // A text box you can see is one.
  field(t, state) {
    return div().px(10).py(8).rounded(10).border(1).border_color(t.control).bg(t.background)
      .on_mouse_down("left", (_e, cx) => { state.focus(); cx.stop_propagation(); }).child(Textarea.new(state));
  }

  composer(t, plan) {
    const answers = plan.reduce((n, p) => n + p.questions.length, 0);
    const ready = plan.length > 0 && !this.sending;
    const label = this.sending ? "Sending…" : answers ? `Send ${answers} answer${answers > 1 ? "s" : ""}` : "Send";
    const note = this.error || this.flash;
    return v_flex().flex_none().p(10).gap(8).bg(t.chrome).border_t(1).border_color(t.line)
      .child(this.field(t, this.reply))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(12).text_color(this.error ? M.readable(t.blocked, [t.chrome], t.foreground) : t.muted).child(note))
        .child(this.press(t, div().id("send").flex_none().px(16).h(34).rounded(9).border(1).border_color(CLEAR).flex().items_center().font_semibold()
          .bg(ready ? t.accent : t.hover).text_color(ready ? t.accent_foreground : t.dim)
          .when(ready, (el) => el.hover((s) => s.opacity(0.88))), label, (_e, cx) => this.send(cx)).child(label)));
  }
}
