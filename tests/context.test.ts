// Run: bun test tests/context.test.ts  (pure: no Inbox needed)
import { test, expect, mock } from "bun:test";

mock.module("herdr", () => ({ readTextFile: async () => null, home: () => "/h" }));
const M = await import("../mods/plannotator-inbox/model.js");

const row = (id: string, project_id: string, section = "waiting", extra = {}) => ({ thread_id: id, project_id, section, ...extra });
const list = (rows: any[], projects: any[]) => {
  const bySection = new Map<string, any[]>();
  for (const r of rows) bySection.set(r.section, [...(bySection.get(r.section) ?? []), r]);
  return { projects, sections: [...bySection].map(([id, threads]) => ({ id, label: id, threads })) };
};
const projects = [
  { id: "p1", name: "stack", root: "/home/j/stack" },
  { id: "p2", name: "pkg", root: "/home/j/stack/packages/ui/" },
  { id: "p3", name: "other", root: "/home/j/other" },
  { id: "p4", name: "sibling", root: "/home/j/stack-two" },
];
const spaces = [
  { id: "s-stack", folder: "/home/j/stack/", machine: "pigwai" },
  { id: "s-ui", folder: "/home/j/stack/packages/ui", machine: "pigwai" },
  { id: "s-local", folder: "/home/j/other", machine: null },
  { id: "s-elsewhere", folder: "/home/j/other", machine: "laptop" },
];

test("a thread counts for the space whose folder is its project root, trailing slashes ignored", () => {
  const l = list([row("a", "p1"), row("b", "p1", "stopped")], projects);
  expect(M.spaceCounts(l, spaces, "pigwai")).toEqual({ "s-stack": 2 });
});

test("nested folders: the deepest space wins, a sibling with the same prefix does not match", () => {
  const l = list([row("a", "p2"), row("b", "p1"), row("c", "p4")], projects);
  expect(M.spaceCounts(l, spaces, "pigwai")).toEqual({ "s-stack": 1, "s-ui": 1 });
});

test("spaces on another machine are ignored; no machine means this computer", () => {
  const l = list([row("a", "p3")], projects);
  expect(M.spaceCounts(l, spaces, "pigwai")).toEqual({});
  expect(M.spaceCounts(l, spaces, null)).toEqual({ "s-local": 1 });
  expect(M.spaceCounts(l, spaces, "laptop")).toEqual({ "s-elsewhere": 1 });
});

test("only threads waiting on you count; unknown projects and empty folders map nowhere", () => {
  const l = list([row("a", "p1", "sent"), row("b", "p1", "quiet"), row("c", "nope"), row("d", "p1", "holding")], projects);
  expect(M.spaceCounts(l, [...spaces, { id: "home", folder: "", machine: "pigwai" }], "pigwai")).toEqual({ "s-stack": 1 });
});

test("a space also covers where its terminals are now; a home-folder space takes only its own folder", () => {
  const moved = { id: "s-moved", folder: "/home/j/old/stack", machine: "pigwai", tabs: [{ id: "t1" }] };
  const home = { id: "s-home", folder: "/home/j", machine: "pigwai", tabs: [] };
  const placed = M.withPlaces([moved, home], [{ tab: "t1", cwd: "/home/j/stack/" }, { tab: "other", cwd: "/home/j/other" }]);
  expect(placed[0].places).toEqual(["/home/j/old/stack", "/home/j/stack"]);
  const l = list([row("a", "p1"), row("b", "p3"), row("c", "home")], [...projects, { id: "home", name: "j", root: "/home/j" }]);
  expect(M.spaceCounts(l, placed, "pigwai")).toEqual({ "s-home": 1, "s-moved": 1 });
  expect(M.spaceOf([{ id: "w", folder: "C:\\Users\\me".replaceAll("\\", "/"), machine: null }], null, "C:/Users/me/proj")).toBe(null);
});

test("pathInside needs a / boundary and treats / as everything", () => {
  expect(M.pathInside("/a/bc", "/a/b")).toBe(false);
  expect(M.pathInside("/a/b/", "/a/b")).toBe(true);
  expect(M.pathInside("/a/b/c", "/a/b/")).toBe(true);
  expect(M.pathInside("/a", "/")).toBe(true);
  expect(M.pathInside(null, "/a")).toBe(false);
});

test("the space filter keeps the threads mapped to that space (deepest wins)", () => {
  const l = list([row("a", "p2"), row("b", "p1"), row("c", "p3")], projects);
  const keep = M.filterRows(l, { kind: "space", space: "s-stack" }, spaces, "pigwai");
  const ids = M.filterList(l, keep).sections.flatMap((s: any) => s.threads.map((t: any) => t.thread_id));
  expect(ids).toEqual(["b"]);
});

test("the session filter matches the author or any participant", () => {
  const l = list([
    row("a", "p1", "waiting", { author: { host: "h", session: "S1" } }),
    row("b", "p1", "waiting", { author: { session: "S2" }, participants: [{ session: "S1" }] }),
    row("c", "p1", "new", { author: { session: "S2" }, participants: ["S3"] }),
  ], projects);
  const ids = (s: string) => M.filterList(l, M.filterRows(l, { kind: "session", session: s }, [], null)).sections.flatMap((x: any) => x.threads.map((t: any) => t.thread_id));
  expect(ids("S1")).toEqual(["a", "b"]);
  expect(ids("S3")).toEqual(["c"]);
  expect(ids("S9")).toEqual([]);
});

test("hostOf names the Inbox's host, port included, without credentials", () => {
  expect(M.hostOf("https://pigwai.saga-shilling.ts.net:39431")).toBe("pigwai.saga-shilling.ts.net:39431");
  expect(M.hostOf("http://u:p@box/x?y")).toBe("box");
  expect(M.hostOf("nonsense")).toBe(null);
  expect(M.hostOf(null)).toBe(null);
});

test("scrollTarget: pages, ends, and one child further when a press found the area unmoved", () => {
  // 20 children of 50px in a 200px view.
  const at = (y: number) => ({ y, view: 200, content: 1000 });
  expect(M.scrollTarget("pagedown", at(0), 20)).toMatchObject({ index: 6 }); // bottom 3 + page 3
  expect(M.scrollTarget("pageup", at(500), 20)).toMatchObject({ index: 7 }); // top 10 - page 3
  expect(M.scrollTarget("end", at(0), 20)).toMatchObject({ index: 19 });
  expect(M.scrollTarget("home", at(700), 20)).toMatchObject({ index: 0 });
  expect(M.scrollTarget("down", at(0), 20)).toMatchObject({ index: 4 });
  expect(M.scrollTarget("up", at(0), 20)).toMatchObject({ index: 0 });
  const first = M.scrollTarget("down", at(10), 20);
  expect(M.scrollTarget("down", at(10), 20, first)!.index).toBe(first!.index + 1);
  expect(M.scrollTarget("down", at(60), 20, first)!.index).toBe(6); // it moved: normal path
  expect(M.scrollTarget("pagedown", at(800), 20)).toMatchObject({ index: 19 }); // clamped
  expect(M.scrollTarget("pagedown", { y: 0, view: 0, content: 0 }, 5)).toBe(null); // before first layout
  expect(M.scrollTarget("x", at(0), 20)).toBe(null);
});
