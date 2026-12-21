# Plannotator Inbox for Herdr

Your [Plannotator](https://github.com/backnotprop/plannotator) Inbox as a native [Herdr](https://herdr.dev) pane: the threads your coding agents left you, their questions as cards you answer in place, and replies that go straight back to the agent. An "Inbox" piece in the status bar shows how many threads wait on you and pops a notification when an agent asks something new.

![The Inbox pane: the list, and a thread with its question cards](preview.png)

Unofficial: not part of, or endorsed by, the Plannotator project.

## What it does

- **List** of the threads waiting on you, grouped like the Inbox (stopped, holding, waiting, new, sent, quiet), with unread dots and open-question counts.
- **Threads** with their messages in Markdown and their questions as cards: single choice, multiple choice and free text. One Send answers them and adds your words, as one reply the agent receives.
- **Live**: it checks for changes every 3 seconds.
- **Status-bar indicator** with the waiting count, running from Herdr's start, and **a notification** when an agent asks you something new (each question once). Clicking either opens the pane.
- **Open in browser ↗** for what the pane doesn't draw: images, attachments, action items, the board, settings.
- **Local by default.** It talks to the Inbox on `127.0.0.1` the way the Inbox's own window does: no pairing, no account, nothing sent anywhere else. With `props.url` it reads an Inbox on another computer instead, and the header says which one. If that one can't be reached, the pane says "Can't reach <host>" with a Retry button; it never starts an Inbox on this computer in its place.
- **Per space.** With `props.machine` set (the Herdr machine the Inbox's projects live on), threads are mapped to Herdr spaces by project folder. The pane's "This space" button, or another mod asking through shared state, filters the list to one space or one agent session, shown as a chip you clear with ×. The waiting counts per space are published for anything that badges spaces.
- **Keyboard.** Click the list or a thread, then PageUp, PageDown, Home, End, Up and Down scroll it (by thread or message, not by pixel). The reply box keeps its own keys.

## Install

Ask the agent in your Herdr window:

> Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/atayarani/herdr-plannotator-inbox

Or by hand: copy `mods/plannotator-inbox/` into `~/.config/herdr-app/mods/`, merge `keys.json` into `~/.config/herdr-app/keys.json`, and place it in a layout of your own ([RECIPE.md](RECIPE.md), "Built from" → Placement): the pane as a child of the side panel's `panel-body` stack, the indicator in the status bar. Then `herdr-app check ~/.config/herdr-app/mods/plannotator-inbox`.

Needs the [Plannotator](https://github.com/backnotprop/plannotator) CLI with its Inbox. If the Inbox isn't running, the pane offers to start it.

## Use

| To | Do |
|---|---|
| Open or close the Inbox | Click the status-bar "Inbox", or ⌘⇧I |
| Read a thread | Click it in the list (that marks it seen, never read) |
| Answer | Pick choices or type in the boxes, add words if you like, then **Send** |
| See images, attachments, the board | **Open in browser ↗** |

## Limits

- It uses the Inbox window's own routes, which aren't a documented API. Built and tested with Plannotator 0.28.48 and Herdr app 0.1.12, on macOS.
- Images aren't drawn in messages; they show as `[image: alt]`.
- Action items, attachments, the board and settings are in the browser.
- If you set `PLANNOTATOR_DATA_DIR`, pass the same folder as the blocks' `dataDir` prop: mods can't read environment variables.

## Develop

```sh
# a throwaway Inbox, never your real one
PLANNOTATOR_DATA_DIR=/tmp/inbox-test/data plannotator inbox --background
INBOX_DATA_DIR=/tmp/inbox-test/data bun test tests/
herdr-app check "$PWD/mods/plannotator-inbox"
```

[RECIPE.md](RECIPE.md) is the full brief: what it draws, how it behaves, the Inbox routes it uses, and what to watch out for.

## License

MIT, see [LICENSE](LICENSE). The inbox icon is [Lucide](https://lucide.dev)'s, under the ISC License ([notice](mods/plannotator-inbox/LICENSE-lucide.txt)).
