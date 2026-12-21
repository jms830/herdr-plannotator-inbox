// The Plannotator Inbox, through the same routes its own window uses. No pairing
// and no token: the Inbox serves its window without one and refuses a foreign
// Origin; Herdr's fetch sends none. An Inbox on this computer is found through
// its registry file and always reached on 127.0.0.1; one on another computer is
// reached at the address the pane is given (props.url), nowhere else.

import { readTextFile, home } from "herdr";
import { isMessageId, parseEvents } from "./model.js";

// Where Plannotator keeps its data: PLANNOTATOR_DATA_DIR (a pane can name it in
// props.dataDir), else the XDG location the installer uses, else ~/.plannotator.
export function dataDirs(dataDir) {
  return dataDir ? [dataDir] : [`${home()}/.local/share/plannotator`, `${home()}/.plannotator`];
}

// The running Inbox's port, from its registry file (rewritten on every start, so
// it's read again after any failure). Only the port is used: the address is
// always 127.0.0.1.
export async function findInbox(dataDir) {
  for (const dir of dataDirs(dataDir)) {
    const text = await readTextFile(`${dir}/inbox/inbox.json`).catch(() => null);
    if (!text) continue;
    try {
      const port = Number(JSON.parse(text).port);
      if (Number.isInteger(port) && port > 0 && port < 65536) return { dir, base: `http://127.0.0.1:${port}` };
    } catch {}
  }
  return null;
}

export class InboxError extends Error {
  constructor(status, body) {
    super(body?.error ?? (status ? `HTTP ${status}` : "The Inbox didn't answer"));
    this.status = status;
    this.code = body?.code ?? null;
  }
}

export class Inbox {
  constructor(base) {
    this.base = base;
  }

  async get(path) {
    const res = await fetch(this.base + path);
    const body = await json(res);
    if (!res.ok) throw new InboxError(res.status, body);
    return body;
  }

  async post(path, payload) {
    const res = await fetch(this.base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await json(res);
    if (!res.ok) throw new InboxError(res.status, body);
    return body;
  }

  health() {
    return this.get("/api/inbox/health");
  }

  // Open work only: archived threads stay in the browser.
  threads() {
    return this.get("/api/inbox/threads?archived=exclude");
  }

  thread(id) {
    if (!isMessageId(id)) throw new InboxError(0, { error: "Not a thread id" });
    return this.get(`/api/inbox/threads/${id}`);
  }

  // What the window does when a thread is opened: clears "new since you looked".
  // (Not /read: that closes the thread's open questions unanswered.)
  seen(id, throughSeq, key) {
    if (!isMessageId(id)) throw new InboxError(0, { error: "Not a thread id" });
    return this.post(`/api/inbox/threads/${id}/seen`, { idempotency_key: key, through_seq: throughSeq });
  }

  // One Send to the message that asked: the answers and/or words, as one reply
  // the agent receives.
  reply(messageId, { questions, words }, key) {
    if (!isMessageId(messageId)) throw new InboxError(0, { error: "Not a message id" });
    const payload = { idempotency_key: key };
    if (questions?.length) payload.questions = questions;
    if (words) payload.words = words;
    return this.post(`/api/inbox/messages/${messageId}/reply`, payload);
  }

  // Changes after `cursor`, as one finished event stream.
  async events(cursor) {
    const q = cursor == null ? "?once=1" : `?cursor=${encodeURIComponent(cursor)}&once=1`;
    const res = await fetch(`${this.base}/api/inbox/events${q}`);
    if (!res.ok) throw new InboxError(res.status, await json(res));
    return parseEvents(await res.text());
  }

  // The same thread in the Inbox's own window.
  threadUrl(id) {
    return isMessageId(id) ? `${this.base}/#thread=${id}` : `${this.base}/`;
  }
}

async function json(res) {
  try {
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}
