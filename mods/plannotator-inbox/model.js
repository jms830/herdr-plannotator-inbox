// Pure helpers for the Inbox pane: no Herdr calls, so they test under bun.

// Ids the Inbox mints (`msg_` + a 26-character ULID). Checked before an id goes
// into a URL path, so a record can never steer a request elsewhere.
export const isMessageId = (id) => typeof id === "string" && /^msg_[0-9A-Z]{26}$/.test(id);

// The sections the Inbox lists, in its own order (shared/inbox/list.ts).
// Quiet holds what needs nothing from you; it starts folded.
export const SECTIONS = ["stopped", "holding", "waiting", "new", "sent", "quiet"];
export const WAITS_ON_YOU = new Set(["stopped", "holding", "waiting"]);

// ── color ─────────────────────────────────────────────────────────────────

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(String(hex).slice(i, i + 2), 16));
// Opaque only: a translucent color's contrast depends on what's under it.
const isHex = (c) => /^#[0-9a-f]{6}(ff)?$/i.test(c ?? "");

// `share` (0..1) of `b` mixed into `a`; `a` when either isn't a hex color.
export function mix(a, b, share) {
  if (!isHex(a) || !isHex(b)) return a;
  const y = rgb(b);
  return `#${rgb(a).map((v, i) => Math.round(v + (y[i] - v) * share).toString(16).padStart(2, "0")).join("")}`;
}

// The WCAG contrast ratio of two hex colors, 1 to 21.
export function contrast(a, b) {
  const [hi, lo] = [a, b].map((c) => {
    const [r, g, bl] = rgb(c).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  }).sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// `color`, moved toward `ink` only as far as it takes to reach `least` contrast on every one of `grounds`.
export function readable(color, grounds, ink, least = 4.5) {
  if (!isHex(color) || !isHex(ink)) return color;
  for (let share = 0; share < 1; share += 0.05) {
    const c = mix(color, ink, share);
    if (grounds.every((g) => !isHex(g) || contrast(c, g) >= least)) return c;
  }
  return ink;
}

// The theme with the pane's own roles added, all derived from it, so any theme works: `card`,
// `line` (a card's edge), `control` (an input's edge, 3:1), `mine` (your messages), `ask` and
// `ask_line` (an open question). `muted` and `dim` are lifted to 4.5:1 where the theme's aren't.
export function palette(t) {
  const card = mix(t.background, t.foreground, 0.045);
  const mine = mix(t.background, t.accent, 0.16);
  const ask = mix(t.background, t.accent, 0.08);
  const grounds = [t.background, t.chrome, card, mine, ask];
  return {
    ...t, card, mine, ask,
    line: mix(t.background, t.foreground, 0.12),
    ask_line: mix(t.background, t.accent, 0.5),
    control: readable(mix(t.background, t.foreground, 0.25), [t.background, t.chrome, ask], t.foreground, 3),
    muted: readable(t.muted, grounds, t.foreground),
    dim: readable(t.dim, grounds, t.foreground),
  };
}

// A lasting color for a name (a project, an agent), from the theme's terminal colors.
const HUES = ["ansi4", "ansi5", "ansi6", "ansi2", "ansi3"];
export function hueOf(t, name) {
  let h = 0;
  for (const ch of String(name ?? "")) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return t[HUES[h % HUES.length]] ?? t.accent;
}

// The color a section goes by.
export const toneOf = (t, section) =>
  ({ stopped: t.blocked, holding: t.working, waiting: t.accent, new: t.done })[section] ?? t.dim;

// What a row's pill says, or null: { label, tone } with the tone a theme color name.
export function rowPill(r) {
  const n = r.questions?.open ?? 0;
  if (r.section === "stopped") return { label: "Stopped", tone: "blocked" };
  if (n) return { label: `${n} question${n > 1 ? "s" : ""}`, tone: r.section === "holding" ? "working" : "accent" };
  if (r.answered_not_sent) return { label: "Not sent", tone: "working" };
  if (r.delivery?.state === "undelivered") return { label: "Undelivered", tone: "working" };
  return null;
}

// The index of the first message you haven't seen, by the list row's count of them; null when all
// are seen, or none is (a "New" line above the very first message says nothing).
export const firstNew = (count, unseen) => (unseen > 0 && unseen < count ? count - unseen : null);

// A message body as the agent wrote it, minus the question and action blocks
// (they are drawn as cards from the server's parsed `questions`), and with
// images as plain text: TextView would otherwise try to load them, and the
// Inbox serves message images only to its own window.
export function displayBody(body) {
  const out = [];
  let inBlock = false;
  let inCode = false;
  for (const line of String(body ?? "").split("\n")) {
    const t = line.trim();
    if (!inBlock && /^(```|~~~)/.test(t)) inCode = !inCode;
    if (!inCode && !inBlock && /^:::(question(-multi|-text)?|action)\b/.test(t)) {
      inBlock = true;
      continue;
    }
    if (inBlock) {
      if (t === ":::") inBlock = false;
      continue;
    }
    out.push(inCode ? line : line.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => `[image${alt ? `: ${alt}` : ""}]`));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Where a link in a message goes. `{ url }`: a web page. `{ thread, hash }`: another thread, or
// `{ hash }`: a place in the Inbox's window. A file path is a file the message (else the thread) has attached,
// and opens there to read and mark up; one that isn't attached opens the message itself.
export function linkTarget(url, message, thread) {
  const link = String(url ?? "").trim();
  if (/^https?:\/\//i.test(link)) return { url: link };
  const to = /^#thread=(msg_[0-9A-Z]{26})(?:&msg=(msg_[0-9A-Z]{26}))?/.exec(link);
  if (to) return { thread: to[1], hash: `thread=${to[1]}${to[2] ? `&msg=${to[2]}` : ""}` };
  const here = `thread=${message?.thread_id ?? thread?.id ?? message?.id}`;
  let path = link.replace(/^file:\/\//i, "").replace(/[#?].*$/, "");
  try { path = decodeURIComponent(path); } catch { /* a % that isn't an escape */ }
  path = path.replace(/:\d+(?:[:-]\d+)*$/, "").replace(/^(?:~|\.{1,2})?\/(?:\.\.?\/)*/, (s) => (s === "/" ? s : ""));
  const messages = [message, ...[...(thread?.messages ?? [])].reverse()];
  const file = path && messages.flatMap((m) => m?.attachments ?? [])
    .find((a) => [a.path, a.named_path].some((p) => p && (p === path || p.endsWith(path.startsWith("/") ? path : `/${path}`))));
  return { hash: file ? `${here}&file=${encodeURIComponent(file.id)}` : `${here}&msg=${message?.id}` };
}

// "just now", "5m", "3h", "2d", else the date.
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "";
  const m = Math.floor((now - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return d < 7 ? `${d}d` : new Date(t).toLocaleDateString();
}

// The list's rows grouped for drawing: [{id, label, rows}], in SECTIONS order,
// empty sections left out. A section this copy doesn't know (a newer Inbox) comes first.
export function groupSections(list) {
  const sections = (list?.sections ?? []).filter((s) => s.threads?.length);
  return [...sections.filter((s) => !SECTIONS.includes(s.id)), ...SECTIONS.map((id) => sections.find((s) => s.id === id)).filter(Boolean)]
    .map((s) => ({ id: s.id, label: s.label ?? s.id, rows: s.threads }));
}

// How many threads wait on you (the header count).
export const waitingCount = (list) =>
  (list?.sections ?? []).filter((s) => WAITS_ON_YOU.has(s.id)).reduce((n, s) => n + (s.threads?.length ?? 0), 0);

// A question still takes an answer.
export const isOpen = (q) => q?.state === "open" && ["single", "multi", "text"].includes(q.kind);

// The server's answer shape (core/question-block.ts) from what the person chose
// here: `selected` for single/multi, `text` for free text. Null when nothing.
export function answerOf(q, draft) {
  if (!draft) return null;
  const base = { v: 1, key: q.key, kind: q.kind, prompt: q.prompt };
  if (q.kind === "text") {
    const text = String(draft.text ?? "").trim();
    return text ? { ...base, selected: [], text } : null;
  }
  const labels = new Set((q.choices ?? []).map((c) => c.label));
  const selected = [...(draft.selected ?? [])].filter((l) => labels.has(l));
  if (!selected.length) return null;
  return { ...base, selected: q.kind === "single" ? selected.slice(0, 1) : selected };
}

// What one Send posts, per asking message: the answers drafted on that
// message's open questions. Words go with the first post (or alone, to the
// latest agent message, when nothing is answered).
export function sendPlan(thread, drafts, words) {
  const messages = thread?.messages ?? [];
  const posts = [];
  for (const m of messages) {
    const questions = (m.questions ?? []).filter(isOpen)
      .map((q) => ({ q, answer: answerOf(q, drafts[`${m.id}/${q.key}`]) }))
      .filter((x) => x.answer)
      .map(({ q, answer }) => ({ key: q.key, revision: q.revision ?? 0, answer }));
    if (questions.length) posts.push({ messageId: m.id, questions });
  }
  const text = String(words ?? "").trim();
  if (posts.length) {
    if (text) posts[posts.length - 1].words = text;
    return posts;
  }
  const lastAgent = [...messages].reverse().find((m) => m.author?.kind === "agent");
  return text && lastAgent ? [{ messageId: lastAgent.id, questions: [], words: text }] : [];
}

// `GET /api/inbox/events?once=1` is a finished text/event-stream: a `hello`
// frame (the next cursor, the server session) and one `record` per change.
export function parseEvents(text) {
  let hello = null;
  const records = [];
  for (const frame of String(text ?? "").split(/\n\n+/)) {
    let event = "message";
    const data = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (!data.length) continue;
    let payload;
    try { payload = JSON.parse(data.join("\n")); } catch { continue; }
    if (event === "hello") hello = payload;
    else if (event === "record") records.push(payload);
  }
  return { hello, records };
}

// The thread a change record belongs to (a message's thread, or a question's).
export const recordThread = (r) => r?.thread_id ?? r?.message?.thread_id ?? null;

// Kinds that ask something of the person: questions, and action items they must go do.
const ASKS = new Set(["single", "multi", "text", "action"]);

// The open asks in a batch of change records that haven't been announced yet:
// [{id, prompt, kind, thread, from}]. A question shows up in a message record
// when it's asked and in question records as it changes; only "open" counts, so
// picking or sending an answer never announces it again. Malformed records are
// skipped.
export function newQuestions(records, announced) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== "object") continue;
    const msg = r.kind === "message" && r.message && typeof r.message === "object" ? r.message : null;
    const qs = r.kind === "question" ? [r.question] : msg && Array.isArray(msg.questions) ? msg.questions : [];
    for (const q of qs) {
      if (!q || typeof q !== "object" || q.state !== "open" || !ASKS.has(q.kind)) continue;
      // A question listed under a message belongs to that message: its own
      // message_id, when it has one, must agree.
      if (msg && q.message_id != null && q.message_id !== msg.id) continue;
      const messageId = msg ? msg.id : q.message_id;
      if (!isMessageId(messageId) || typeof q.key !== "string" || typeof q.prompt !== "string") continue;
      const id = `${messageId}/${q.key}`;
      if (announced.has(id) || seen.has(id)) continue;
      seen.add(id);
      const thread = recordThread(r) ?? msg?.thread_id ?? null;
      const from = msg?.author?.kind === "agent" && typeof msg.author.name === "string" ? msg.author.name : null;
      out.push({ id, prompt: q.prompt, kind: q.kind, thread: isMessageId(thread) ? thread : null, from });
    }
  }
  return out;
}

// One notification for a batch: the question itself when there's one.
export function noticeFor(fresh) {
  const clip = (s) => (s.length > 200 ? `${s.slice(0, 197)}…` : s);
  if (fresh.length === 1) {
    const [q] = fresh;
    const who = q.from ?? "An agent";
    return { title: q.kind === "action" ? `${who} needs you to do something` : `${who} asks you`, body: clip(q.prompt) };
  }
  return { title: `${fresh.length} new questions in your Inbox`, body: clip(fresh[0].prompt) };
}

// A fresh key per action, kept for its retries.
export const newKey = () => `herdr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// ── Herdr context: which space a thread belongs to, filters, keyboard scrolling ──

// A folder without its trailing slashes ("/" stays "/").
const trimSlash = (p) => {
  const s = String(p ?? "");
  return s.length > 1 ? s.replace(/\/+$/, "") || "/" : s;
};

// `path` is `folder` or inside it (a "/" boundary: /a/bc is not inside /a/b).
export function pathInside(path, folder) {
  const p = trimSlash(path);
  const f = trimSlash(folder);
  if (!p || !f) return false;
  return p === f || p.startsWith(f === "/" ? "/" : `${f}/`);
}

const projectRoots = (list) => new Map((list?.projects ?? []).map((p) => [p.id, p.root]));

// A thread row's project root: the list's `projects` entry its `project_id`
// names, else a `project` object on the row itself.
const rootOf = (row, roots) => roots.get(row?.project_id) ?? row?.project?.root ?? null;

// A space with the folders it covers: where it was made and where its terminals are now (a space
// made before its project moved still works there). `panes` is Herdr's panes(), each with `tab`
// and `cwd`; a space's tabs are `space.tabs[].id`.
export function withPlaces(spaces, panes) {
  return (Array.isArray(spaces) ? spaces : []).map((s) => {
    const tabs = new Set((s?.tabs ?? []).map((t) => t.id));
    const cwds = (Array.isArray(panes) ? panes : []).filter((p) => tabs.has(p.tab) && p.cwd).map((p) => p.cwd);
    return { ...s, places: [...new Set([s?.folder, ...cwds].filter(Boolean).map(trimSlash))] };
  });
}

// A folder this shallow (/, /home, /home/me, C:/Users/me counts its drive out) is a catch-all, such as a
// space opened in the home folder: it takes only a project at exactly that folder, never the ones inside.
const shallow = (folder) => trimSlash(folder).replace(/^[A-Za-z]:/, "").split("/").filter(Boolean).length < 3;

// The space a project root belongs to, by id: among the spaces on `machine`
// (null: this computer) with a folder (its `places`, else `folder`) that is the
// root or contains it, the deepest folder. Null when none.
export function spaceOf(spaces, machine, root) {
  let best = null;
  let bestLen = -1;
  for (const s of Array.isArray(spaces) ? spaces : []) {
    if ((s?.machine ?? null) !== (machine ?? null)) continue;
    for (const folder of s.places ?? [s.folder]) {
      if (!pathInside(root, folder)) continue;
      if (shallow(folder) && trimSlash(root) !== trimSlash(folder)) continue;
      const len = trimSlash(folder).length;
      if (len > bestLen) { best = s; bestLen = len; }
    }
  }
  return best ? best.id : null;
}

// How many threads wait on you per space: { "<space id>": n }, only n > 0, keys
// sorted so two equal results stringify the same.
export function spaceCounts(list, spaces, machine) {
  const roots = projectRoots(list);
  const counts = {};
  for (const s of list?.sections ?? []) {
    if (!WAITS_ON_YOU.has(s.id)) continue;
    for (const row of s.threads ?? []) {
      const id = spaceOf(spaces, machine, rootOf(row, roots));
      if (id != null) counts[id] = (counts[id] ?? 0) + 1;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// The list keeping only the rows `keep(row)` accepts (sections stay, maybe empty).
export const filterList = (list, keep) =>
  list ? { ...list, sections: (list.sections ?? []).map((s) => ({ ...s, threads: (s.threads ?? []).filter(keep) })) } : list;

// A row predicate for a filter: { kind: "space", space } or { kind: "session", session }.
// A session matches the row's author or any participant (an object with
// `session`, or the session id itself).
export function filterRows(list, filter, spaces, machine) {
  if (filter?.kind === "space") {
    const roots = projectRoots(list);
    return (row) => spaceOf(spaces, machine, rootOf(row, roots)) === filter.space;
  }
  if (filter?.kind === "session") {
    const is = (x) => (typeof x === "string" ? x : x?.session) === filter.session;
    return (row) => is(row?.author) || (row?.participants ?? []).some(is);
  }
  return () => true;
}

// The host of an Inbox address ("https://box.ts.net:39431" -> "box.ts.net:39431"),
// or null when it isn't one.
export function hostOf(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?([^/?#]+)/i.exec(String(url ?? ""));
  return m ? m[1] : null;
}

// Where a key press scrolls a list of `count` direct children, given the area's
// position `{ y, view, content }` (offset, viewport and content heights). A
// ScrollHandle can only reveal a child, not move by pixels, so children stand
// in for pixels at their average height. `last` is the previous result: a press
// that finds the area still where that one left it (the child it revealed was
// already partly in view) goes one child further. Returns `{ index, key, y }`
// to reveal, or null.
export function scrollTarget(key, pos, count, last = null) {
  if (!(count > 0) || !(pos?.content > 0) || !(pos?.view > 0)) return null;
  const avg = pos.content / count;
  const clamp = (i) => Math.max(0, Math.min(count - 1, i));
  const top = clamp(Math.floor(pos.y / avg));
  const bottom = clamp(Math.ceil((pos.y + pos.view) / avg) - 1);
  const page = Math.max(1, Math.floor(pos.view / avg) - 1);
  let index;
  switch (key) {
    case "pagedown": index = bottom + page; break;
    case "pageup": index = top - page; break;
    case "down": index = bottom + 1; break;
    case "up": index = top - 1; break;
    case "end": index = count - 1; break;
    case "home": index = 0; break;
    default: return null;
  }
  const stuck = last && last.key === key && last.y === pos.y && key !== "home" && key !== "end";
  if (stuck) index = last.index + (key === "pagedown" || key === "down" ? 1 : -1);
  return { index: clamp(index), key, y: pos.y };
}
