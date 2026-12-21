// The Plannotator Inbox as a Herdr pane: the threads that wait on you, a thread's
// messages, and its questions as cards you answer here. It talks to the Inbox on
// this computer, or on another one (props.url), the way the Inbox's own window
// does (api.js); anything the pane doesn't draw (images, attachments, the board,
// settings) is one click away in the browser.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, TextView, TextareaState, Textarea, ScrollHandle } from "gpui-base";
import { props, theme, exec, notify, shared, setShared, layout, run, nextCommand, spaces, focused, panes } from "herdr";
import { findInbox, Inbox } from "./api.js";
import * as M from "./model.js";

const ICONS = "mods/workspace-chrome";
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
    // notifies from Herdr's start; otherwise the full pane.
    this.mode = p.mode === "indicator" ? "indicator" : "pane";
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
    this.openId = this.mode === "pane" && M.isMessageId(props()?.thread) ? props().thread : null;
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
    this.reply = TextareaState.new({ placeholder: "Reply to the agent…", rows: 3 });
    cx.spawn(async (cx) => { await this.connect(); cx.notify(); });
    // `plannotator-inbox.open` / `.toggle` (keys, a notification's click). Herdr
    // delivers them to shown copies only, so the always-shown indicator answers.
    cx.spawn(async (cx) => {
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

  open(id, cx) {
    this.openId = id;
    this.lastScroll = null;
    this.thread = null;
    this.error = this.flash = "";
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
    cx.notify();
  }

  // The drafts as sendPlan reads them: picks, plus the free-text boxes' words.
  allDrafts() {
    const all = { ...this.drafts };
    for (const [k, state] of this.texts) all[k] = { text: state.value() };
    return all;
  }

  send(cx) {
    const thread = this.thread;
    const plan = M.sendPlan(thread, this.allDrafts(), this.reply.value());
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
        this.reply.set_value("");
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

  // PageUp/PageDown/Home/End/Up/Down on the pane itself (not on the reply box, which
  // has the keyboard when it's clicked): reveal the child the key means.
  onKey(e, cx) {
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
    const t = theme();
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

  // Row one: title, count, the controls (fits 300 px: nothing in it shrinks but a thread's title).
  // Row two, on the list: which Inbox, truncated, its full address in the tooltip.
  header(t) {
    const waiting = M.waitingCount(this.list);
    const spaceOn = this.filter?.kind === "space" && this.filter.space == null;
    const host = this.source();
    const top = h_flex().h(36).flex_none().px(10).gap(8).items_center()
      .when(Boolean(this.openId), (el) => el.child(this.iconButton(t, "back", "chevron-left", "Back to the Inbox", (_e, cx) => this.back(cx))))
      .child(this.openId
        ? div().flex_1().min_w(0).truncate().font_semibold().child(this.thread?.thread_name || this.thread?.subject || "…")
        : div().flex_none().font_semibold().child("Inbox"))
      .when(!this.openId && waiting > 0, (el) => el.child(
        div().flex_none().px(7).h(18).rounded(9).bg(t.accent).text_color(t.accent_foreground).text_size(11).font_semibold()
          .whitespace_nowrap().flex().items_center().child(`${waiting} waiting`)))
      .when(!this.openId, (el) => el.child(div().flex_1().min_w(0)))
      .when(this.status === "ready" && !this.openId, (el) => el.child(
        div().id("this-space").flex_none().px(6).h(24).rounded(5).flex().items_center().text_size(12).whitespace_nowrap()
          .text_color(spaceOn ? t.foreground : t.muted).when(spaceOn, (e) => e.bg(t.selected))
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Only threads in the space you're in")
          .on_click((_e, cx) => this.toggleSpaceFilter(cx)).child("This space")))
      .when(this.status === "ready", (el) => el.child(
        div().id("open-browser").flex_none().size(24).rounded(5).flex().items_center().justify_center().text_size(14).text_color(t.muted)
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Open in browser")
          .on_click((_e, cx) => this.openInBrowser(cx)).child("↗")));
    return v_flex().flex_none().bg(t.chrome).border_b(1).border_color(t.border)
      .child(top)
      .when(!this.openId, (el) => el.child(
        div().id("inbox-source").px(10).pb(6).truncate().text_size(11.5).text_color(t.dim)
          .tooltip(this.url ?? "The Inbox on this computer").child(host ?? "this computer")));
  }

  // The active filter, with a × that clears it.
  filterChip(t) {
    return h_flex().flex_none().px(10).py(6).gap(8).items_center().border_b(1).border_color(t.border)
      .child(h_flex().gap(6).items_center().pl(9).h(22).rounded(11).bg(t.selected).text_size(12)
        .child(div().truncate().child(this.filterLabel()))
        .child(div().id("clear-filter").flex_none().size(22).rounded(11).flex().items_center().justify_center().text_color(t.muted)
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.clearFilter(cx)).child("×")));
  }

  iconButton(t, id, icon, _label, onClick) {
    return div().id(id).flex_none().size(24).rounded(5).flex().items_center().justify_center().text_color(t.muted)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick)
      .child(svg(`${ICONS}/${icon}.svg`).size(14));
  }

  placeholder(t) {
    const offline = this.status === "offline";
    const host = this.source();
    const button = (id, label, onClick) => div().id(id).flex_none().self_start().px(12).h(28).rounded(6).flex().items_center()
      .bg(t.solid).text_color(t.solid_foreground).font_semibold().cursor_pointer().hover((s) => s.opacity(0.88))
      .on_click(onClick).child(label);
    // Another computer's Inbox: say which, and only offer to look again (never to start one here).
    if (host) {
      return v_flex().flex_1().p(18).gap(10).text_color(t.muted)
        .child(div().child(offline ? `Can't reach ${host}.` : `Connecting to ${host}…`))
        .when(offline, (el) => el
          .child(button("retry-inbox", "Retry", (_e, cx) => this.retry(cx)))
          .child(div().text_size(12).text_color(t.dim).child("Check that its Inbox is running and published, and that this computer can reach it. It tries again every few seconds.")));
    }
    return v_flex().flex_1().p(18).gap(10).text_color(t.muted)
      .child(div().child(offline ? "The Plannotator Inbox isn't running." : "Connecting to the Plannotator Inbox…"))
      .when(offline, (el) => el
        .child(button("start-inbox", "Start the Inbox", (_e, cx) => this.start(cx)))
        .child(div().text_size(12).text_color(t.dim).child("It also starts by itself when an agent sends you something.")));
  }

  listView(t) {
    const groups = M.groupSections(this.visibleList());
    const body = v_flex().id("inbox-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.listScroll)
      .on_mouse_down("left", () => this.focus.focus());
    if (!groups.length) {
      this.listCount = 0;
      // Filtered to nothing, with threads outside the filter: say so, and offer them all.
      if (this.filter && M.groupSections(this.list).length) {
        return body.child(v_flex().p(18).gap(10).text_color(t.muted)
          .child(div().child(this.filter.kind === "session" ? "No threads from that session." : "No threads in this space."))
          .child(div().id("show-all").flex_none().self_start().px(12).h(28).rounded(6).flex().items_center()
            .bg(t.solid).text_color(t.solid_foreground).font_semibold().cursor_pointer().hover((s) => s.opacity(0.88))
            .on_click((_e, cx) => this.clearFilter(cx)).child("Show all")));
      }
      return body.child(div().p(18).text_color(t.muted).child("Nothing in your Inbox."));
    }
    const children = groups.flatMap((g) => {
      const folded = this.folded.has(g.id);
      const head = h_flex().id(`sec-${g.id}`).h(28).px(12).gap(6).items_center().text_size(11).font_semibold()
        .text_color(M.WAITS_ON_YOU.has(g.id) ? t.foreground : t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { folded ? this.folded.delete(g.id) : this.folded.add(g.id); cx.notify(); })
        .child(svg(`${ICONS}/chevron-${folded ? "right" : "down"}.svg`).size(11).text_color(t.dim))
        .child(div().child(g.label.toUpperCase()))
        .child(div().text_color(t.dim).child(String(g.rows.length)));
      return [head, ...(folded ? [] : g.rows.map((r) => this.row(t, r)))];
    });
    this.listCount = children.length;
    return body.children(children);
  }

  row(t, r) {
    const fresh = r.unread || r.unseen > 0;
    const q = r.questions ?? {};
    const urgent = r.section === "stopped" || r.section === "holding";
    const meta = [
      r.project?.name ?? this.list?.projects?.find((p) => p.id === r.project_id)?.name,
      q.open ? `${q.open} open question${q.open > 1 ? "s" : ""}` : r.answered_not_sent ? "answered, not sent" : null,
      M.ago(r.last_at),
    ].filter(Boolean).join(" · ");
    return v_flex().id(`row-${r.thread_id}`).px(12).py(7).gap(2).cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.open(r.thread_id, cx))
      .child(h_flex().gap(7).items_center()
        .child(div().flex_none().size(6).rounded(3).bg(fresh ? (urgent ? t.blocked : t.accent) : "#00000000"))
        .child(div().flex_1().min_w(0).truncate().when(fresh, (el) => el.font_semibold()).child(r.thread_name || r.subject || "(no subject)")))
      .child(div().pl(13).truncate().text_size(11.5).text_color(urgent ? t.blocked : t.dim).child(meta))
      .when(Boolean(q.prompt), (el) => el.child(div().pl(13).truncate().text_size(11.5).text_color(t.muted).child(q.prompt)));
  }

  threadView(t) {
    const thread = this.thread;
    const scroll = v_flex().id("inbox-thread").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.threadScroll)
      .on_mouse_down("left", () => this.focus.focus());
    if (!thread) return v_flex().flex_1().min_h(0).child(scroll.child(div().p(18).text_color(t.muted).child(this.error || "Loading…")));
    const drafts = this.allDrafts();
    const plan = M.sendPlan(thread, drafts, this.reply.value());
    return v_flex().flex_1().min_h(0)
      .child(scroll.children((thread.messages ?? []).map((m) => this.message(t, m))))
      .child(this.composer(t, plan));
  }

  message(t, m) {
    const agent = m.author?.kind === "agent";
    const body = M.displayBody(m.body);
    return v_flex().px(14).py(10).gap(8).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center().text_size(12)
        .child(div().font_semibold().text_color(agent ? t.foreground : t.accent).child(agent ? m.author?.name || "Agent" : "You"))
        .child(div().text_color(t.dim).child(M.ago(m.created_at))))
      .when(Boolean(body), (el) => el.child(
        TextView.markdown(`md-${m.id}`, body).selectable(true)
          .on_link_click((url, cx) => { if (/^https?:\/\//i.test(url)) cx.open_url(url); })))
      .children((m.questions ?? []).map((q) => this.question(t, m, q)));
  }

  question(t, m, q) {
    const k = `${m.id}/${q.key}`;
    const open = M.isOpen(q);
    const card = v_flex().p(10).gap(8).rounded(8).border(1).border_color(open ? t.accent : t.border).bg(t.surface)
      .child(div().font_semibold().child(q.prompt ?? ""))
      .when(Boolean(q.context), (el) => el.child(div().text_size(12).text_color(t.muted).child(q.context)));
    if (q.kind === "action") return card.child(div().text_size(12).text_color(t.muted).child("An action item: open it in the browser to mark it done."));
    if (!open) {
      const a = q.answer;
      const said = a ? [...(a.selected ?? []), a.other, a.text].filter(Boolean).join(", ") : "";
      return card.child(h_flex().gap(6).items_center().text_size(12).text_color(t.muted)
        .child(svg(`${ICONS}/${q.state === "sent" ? "circle-check" : "clock"}.svg`).size(12))
        .child(div().child(STATE_WORDS[q.state] ?? q.state ?? ""))
        .when(Boolean(said), (el) => el.child(div().text_color(t.foreground).truncate().child(`· ${said}`))));
    }
    if (q.kind === "text") {
      const state = this.texts.get(k);
      return card.when(Boolean(state), (el) => el.child(Textarea.new(state)))
        .when(Boolean(q.suggested_text), (el) => el.child(div().text_size(11.5).text_color(t.dim).child(`Suggested: ${q.suggested_text}`)));
    }
    const chosen = new Set(this.drafts[k]?.selected ?? []);
    return card.children((q.choices ?? []).map((c, i) => {
      const on = chosen.has(c.label);
      return v_flex().id(`ch-${m.id}-${q.key}-${i}`).px(8).py(6).gap(2).rounded(6).border(1)
        .border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background).cursor_pointer()
        .hover((s) => s.bg(on ? t.selected : t.hover))
        .on_click((_e, cx) => { this.pick(k, q, c.label); cx.notify(); })
        .child(h_flex().gap(8).items_center()
          .child(div().flex_none().text_color(on ? t.accent : t.dim).child(q.kind === "multi" ? (on ? "☑" : "☐") : on ? "●" : "○"))
          .child(div().flex_1().min_w(0).child(c.label))
          .when(Boolean(c.recommended), (el) => el.child(div().flex_none().px(6).rounded(4).text_size(10.5).bg(t.hover).text_color(t.muted).child("recommended"))))
        .when(Boolean(c.description), (el) => el.child(div().pl(20).text_size(11.5).text_color(t.muted).child(c.description)));
    }));
  }

  pick(k, q, label) {
    const selected = new Set(this.drafts[k]?.selected ?? []);
    if (q.kind === "multi") selected.has(label) ? selected.delete(label) : selected.add(label);
    else if (selected.has(label)) selected.clear();
    else { selected.clear(); selected.add(label); }
    this.drafts[k] = { selected: [...selected] };
  }

  composer(t, plan) {
    const answers = plan.reduce((n, p) => n + p.questions.length, 0);
    const ready = plan.length > 0 && !this.sending;
    const label = this.sending ? "Sending…" : answers ? `Send ${answers} answer${answers > 1 ? "s" : ""}` : "Send";
    const note = this.error || this.flash;
    return v_flex().flex_none().p(10).gap(8).bg(t.chrome).border_t(1).border_color(t.border)
      .child(Textarea.new(this.reply))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(this.error ? t.blocked : t.dim).child(note))
        .child(div().id("send").flex_none().px(14).h(28).rounded(6).flex().items_center().font_semibold()
          .bg(ready ? t.solid : t.hover).text_color(ready ? t.solid_foreground : t.dim)
          .when(ready, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)))
          .on_click((_e, cx) => this.send(cx)).child(label)));
  }
}
