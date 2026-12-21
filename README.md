# Pocket

A phone-sized front end for the Claude Code on this box. It uses the box's own Claude sign-in.

- Address: your code-server address + `/proxy/8123/`. The app listens on 127.0.0.1 only; code-server's sign-in protects it.
- Home: the opening page shows chats that need an answer, chats at work, plan usage, recent chats and folders. Tap "Pocket" in the chat list to return to it. It can be installed as an app from the browser.
- Clawd (`clawd()` in `app.js`) types while Claude works, stands while it thinks and on the home page, and waves when a chat needs an answer. Settings, Layout, Animations: Off keeps it still.
- Chat list: on a laptop the hamburger button or Ctrl+B folds it away and brings it back.
- Tasks and agents: a chip above the message bar shows what runs in this chat; tap it for progress, live transcripts, output and Stop. For chats open in VS Code, agents are read from the files Claude Code saves (`diskJobs`); background commands there are not shown, and Stop works only for chats running in Pocket.
- Chats run in the service, not in the page: closing Pocket changes nothing. A chat is unloaded only when nothing runs, waits, or is scheduled (`needed` in `server.mjs`).
- Service: `sudo systemctl status|restart pocket` (installed by `install.sh`), logs with `journalctl -u pocket`.
- `server.mjs`: starts Claude Code through the Agent SDK and serves a websocket. `public/`: the page (no build step).
- A chat with no activity for 30 minutes is unloaded; opening it and sending a message resumes it.
- Restarting the service stops any chat that is working here.
- Notifications: `push.mjs` and `public/sw.js`. The keys and the phones that are signed up are in `~/.local/state/pocket/push.json`; if that file is lost, turn notifications on again on each phone.
- `extras.mjs`: files, rewind, usage, MCP, rules, memory, search. Unread marks, bookmarks and uploads are kept in `~/.local/state/pocket`.
- Not covered (use VS Code or a terminal): plugins, MCP sign-in, sandbox and Chrome settings, voice, cloud sessions, sign-in and sign-out, diagrams.
- Bypass permissions is set per chat and is never the default for a new chat.
- File browser: lists and downloads anything your user can read. Downloads use a ticket that works for 10 minutes; folders are zipped while they are sent.
- Settings (bottom of the chat list): design (Claude or r1ytm), colours, fonts, where Files opens, centred message bar, model matching. They are saved in each browser. Colours and fonts are defined in `public/theme.js`.
- Model: with "Match VS Code" on, new chats use the model and effort in `~/.claude/settings.json`, and an opened chat uses the ones it used last. A choice made in Pocket applies to that chat only and is not written back.
- Prompts queued in VS Code: Claude Code saves their text only when it picks them up, so Pocket shows a count until then.
- Each release gets its own script addresses (a hash of `public/`), and an open page reloads itself once after an update. Run `sudo systemctl reload pocket` after any change: it waits until no chat is working, then restarts. `restart` stops running chats at once, including the one that asked for it.
- Spacing: `--g` and `--i` at the end of `app.css` set the edges for every screen. Settings has an Animations switch (System, On, Off).
- Settings follow r1e9's layout: Themes (design, colour themes, your own colours), Glass, Fonts, Background, Layout, Alerts. Pictures and font files stay in the browser (IndexedDB). Google fonts are fetched by the box (`gfont.mjs`) and cached in `~/.local/state/pocket/fonts`, so the page still loads nothing from other sites.
