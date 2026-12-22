// Run: bun test tests/look.test.ts  (pure: no Inbox needed)
import { test, expect } from "bun:test";
import * as M from "../mods/plannotator-inbox/model.js";

const themes = {
  dark: { background: "#111720", chrome: "#0c1016", foreground: "#eeeeef", muted: "#96989c", dim: "#65696f", accent: "#9cb9f0", hover: "#1b222c" },
  light: { background: "#ffffff", chrome: "#f4f4f2", foreground: "#1d1d1f", muted: "#8a8a8e", dim: "#b4b4b8", accent: "#5b4bdb", hover: "#ececea" },
};

test("small text reads at 4.5:1 on every ground the pane draws it on, in dark and light", () => {
  for (const theme of Object.values(themes)) {
    const p = M.palette(theme);
    for (const ground of [p.background, p.chrome, p.card, p.mine, p.ask]) {
      expect(M.contrast(p.dim, ground)).toBeGreaterThanOrEqual(4.5);
      expect(M.contrast(p.muted, ground)).toBeGreaterThanOrEqual(4.5);
    }
    expect(M.contrast(p.control, p.background)).toBeGreaterThanOrEqual(3);
  }
});

test("a link in a message opens the web page, the attached file, or the other thread", () => {
  const id = (c: string) => `msg_${c.repeat(26)}`;
  const old = { id: id("A"), thread_id: id("A"), attachments: [{ id: "att_1", path: "/w/app/docs/plan.md" }] };
  const m = { id: id("B"), thread_id: id("A"), attachments: [{ id: "att_2", path: "/w/app/docs/my draft.md" }] };
  const thread = { messages: [old, m] };
  const go = (url: string) => M.linkTarget(url, m, thread);
  expect(go("https://x.dev/a?b#c")).toEqual({ url: "https://x.dev/a?b#c" });
  for (const l of ["docs/my%20draft.md", "./docs/my draft.md#part", "/w/app/docs/my draft.md", "~/app/docs/my draft.md:12"]) {
    expect(go(l)).toEqual({ hash: `thread=${id("A")}&file=att_2` });
  }
  expect(go("docs/plan.md:3-9").hash).toBe(`thread=${id("A")}&file=att_1`);
  // Not attached, or a scheme we don't open: the message in the Inbox's window, never the link itself.
  for (const l of ["docs/other.md", "raft.md", "javascript:alert(1)", ""]) expect(go(l)).toEqual({ hash: `thread=${id("A")}&msg=${id("B")}` });
  expect(go(`#thread=${id("C")}&msg=${id("D")}`)).toEqual({ thread: id("C"), hash: `thread=${id("C")}&msg=${id("D")}` });
});

test("a color that already reads is left alone; one that isn't hex passes through", () => {
  expect(M.readable("#ffffff", ["#000000"], "#eeeeee")).toBe("#ffffff");
  expect(M.readable("rebeccapurple", ["#000000"], "#eeeeee")).toBe("rebeccapurple");
  expect(M.mix("#000000", undefined, 0.5)).toBe("#000000");
});

test("a section a newer Inbox adds is listed, before the known ones", () => {
  const list = { sections: [{ id: "quiet", threads: [{}] }, { id: "priority", label: "Priority", threads: [{}] }, { id: "waiting", threads: [{}] }, { id: "new", threads: [] }] };
  expect(M.groupSections(list).map((g) => g.id)).toEqual(["priority", "waiting", "quiet"]);
});

test("the New line sits above the first unseen message, never above the whole thread", () => {
  expect(M.firstNew(6, 2)).toBe(4);
  expect(M.firstNew(1, 1)).toBe(null);
  expect(M.firstNew(3, 0)).toBe(null);
  expect(M.firstNew(3, undefined)).toBe(null);
});

test("a row's pill says the most pressing thing", () => {
  expect(M.rowPill({ section: "stopped", questions: { open: 2 } })?.label).toBe("Stopped");
  expect(M.rowPill({ section: "waiting", questions: { open: 1 } })?.label).toBe("1 question");
  expect(M.rowPill({ section: "sent", delivery: { state: "undelivered" } })?.label).toBe("Undelivered");
  expect(M.rowPill({ section: "new" })).toBe(null);
});
