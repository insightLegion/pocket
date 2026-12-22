# Pocket

Pocket is a phone-sized front end for Claude Code on your own box. It uses the box's own Claude sign-in. It has no build step: the server is plain Node.js and the page is plain HTML, CSS and JavaScript.

## Contents

1. [Install and run](#install-and-run)
2. [How it works](#how-it-works)
3. [Screens](#screens)
4. [The message box](#the-message-box)
5. [The "/" menu](#the--menu)
6. [Pictures](#pictures)
7. [Context and compact](#context-and-compact)
8. [Layout on a phone: keyboard and full screen](#layout-on-a-phone-keyboard-and-full-screen)
9. [Settings](#settings)
10. [Notifications](#notifications)
11. [Files and state](#files-and-state)
12. [Updates and restarts](#updates-and-restarts)
13. [Tests](#tests)
14. [Limits](#limits)

## Install and run

```sh
./install.sh            # copies to ~/pocket, runs npm ci, installs the systemd service "pocket"
```

`install.sh` needs:
- Node.js 20 or newer;
- npm;
- Claude Code, signed in once (`claude`);
- systemd;
- sudo.

It also uses `zip` to send folders from the file browser.

Options (environment variables):

| Variable | Default | Use |
|---|---|---|
| `POCKET_DIR` | `~/pocket` | Install folder |
| `PORT` | `8123` | Port on 127.0.0.1 |
| `SERVICE` | `pocket` | systemd service name |
| `CLAUDE_BIN` | found on `PATH` | Claude Code program |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code settings and transcripts |
| `POCKET_STATE` | `~/.local/state/pocket` | Pocket's own state |
| `POCKET_SETTINGS` | `~/.claude/settings.json` | Settings file for "Match VS Code" |

- Address: your code-server address + `/proxy/8123/`. Keep the slash at the end.
- The server listens on 127.0.0.1 only, and code-server's sign-in protects it. The websocket also refuses other origins (`sameOrigin` in `server.mjs`).
- Service: `sudo systemctl status pocket`. Logs: `journalctl -u pocket`.
- Install as an app: open the address in Chrome on Android, then use "Add to home screen" (or "Install app"). The manifest asks for `"display": "fullscreen"`.

## How it works

| File | Job |
|---|---|
| `server.mjs` | Starts Claude Code through the Agent SDK, serves the page and the websocket, and follows chats that run in VS Code or a terminal |
| `items.mjs` | Changes transcript lines into the small items that the page draws. It has no side effects, so the tests can load it |
| `extras.mjs` | Remote calls: files, rewind, usage, MCP, rules, memory, search, context. It also deletes uploads older than 7 days |
| `push.mjs`, `public/sw.js` | Web push notifications |
| `gfont.mjs` | Gets Google fonts through the box and keeps them in the state folder |
| `public/app.js`, `app.css`, `index.html`, `theme.js` | The page |

- Chats run in the service, not in the page. Closing Pocket changes nothing.
- The service unloads a chat after 5 minutes when nothing runs, waits or is scheduled (`needed` in `server.mjs`). A new message resumes it.
- Chats that are open in VS Code show live. The server reads their transcript and sends only the new steps (`follow` in `server.mjs`).
- Messages sent while Claude works are "mid-turn" messages. The page shows them in place and does not restart the turn timer for them.

## Screens

- **Home** shows four groups: chats that need an answer, chats at work, plan usage, and recent chats and folders. Tap "Pocket" in the chat list to go back to Home.
- **Chat list (drawer)**:
  - **Server** (tap the tile): processes by RAM, biggest first. RAM is RES in `top`: the memory a program holds right now. "What it is" names each one in plain words (worked out on the phone). The table slides sideways; the bar under it does the same.
  - **Tokens today**: a ◇ chip in the message bar shows today's tokens over all chats (tap for Account and usage). It hides on screens too narrow for it; the Usage tile shows the same number next to today's cost.
  - The ☰ button opens it.
  - On a laptop, ☰ or Ctrl+B folds it.
  - At the top are three live tiles: **Alerts**, **Server** (CPU, memory, disk) and **Usage** (plan limits). They refresh every 3 seconds while the drawer is open.
  - The search field finds chats by text.
  - To pin a chat to the top, open its menu and tap "Pin to the top". Chats that need an answer stay above pinned chats.
- **Top bar in a chat**:
  - ☰;
  - 🔍 Find in this chat (shown only inside a chat);
  - the title, with the folder or the context use under it;
  - `>_` terminal;
  - 📁 files;
  - `+` new chat.
- **Steps**: commands, edits and tool calls show as one-line cards. Tap a card to open it. Pictures from a step show under its card.
- **Tasks and agents**: a chip above the message box shows the work that runs in this chat. Tap it for progress, live transcripts, output and Stop. For chats in VS Code, Pocket reads agents from the files that Claude Code saves (`diskJobs`).
- **Clawd** (`clawd()` in `app.js`) types while Claude works, stands while Claude thinks, and waves when a chat needs an answer. Settings → Animations → Off keeps it still.

## The message box

- **+**: add photos or files.
- **/**: the command menu. You can also type `/` anywhere in a message, at the start or after a space or `'"(`. A list of commands opens, and the command goes in at the cursor (`slashWord`, `takeCmd`).
- **Auto / Plan / …**: the permission mode for this chat. "Bypass permissions" is set for each chat and is never the default.
- **Model · effort**: the model and effort for this chat.
- **NN%**: the context used. Tap it for the Context sheet.
- **■ / ↑**: Stop and Send. You can send while Claude works: the message joins the turn.
- One suggestion at a time: the box shows a ghost suggestion only when it has text, so it does not collide with the command list.
- The phone keyboard's own mic does voice input. Pocket has no mic button.

## The "/" menu

| Group | Items |
|---|---|
| Message | Add photos or files · Mention a file |
| Files | Browse files |
| Chat | New chat · Rewind · Copy this chat · Side question · Find in this chat · Continue in VS Code · Files changed · Bookmarks · Tasks and agents · Copy last reply · Export |
| Model | Model and effort · Permissions · Output style · Context · Compact |
| Setup | Account and usage · MCP servers · Instructions and memory · Permission rules and hooks |
| Pocket | Settings |

- **Continue in VS Code**: copies `claude --resume <id>` and opens the chat's folder in code-server.
- **Copy** buttons appear on code blocks in replies.
- **Find in this chat**: the sheet stays above the keyboard. It jumps between hits.

## Pictures

There are three kinds of pictures:

1. **Your photos**:
   - Before you send, tap a photo in the message box to see it whole, with Remove. The × on its corner removes it at once.
   - They upload when you add them, and show in your message bubble.
   - They are served from `/img/<chat>/<message>/<n>`.
   - A message that Claude has not picked up yet is served from memory.
2. **Pictures inside a tool result**, for example from Read on a PNG: Pocket serves the base64 data from the transcript, at `/img/<chat>/<message>/<n>/<tool call>`.
3. **Playwright screenshots**:
   - Playwright saves the file in the chat's folder and writes only a line such as `- [Screenshot of viewport](./shot.png)`.
   - `picLinks` in `items.mjs` counts these lines.
   - The server reads the file from the chat's folder, using the path in the transcript, never one from the URL.
   - Only PNG, JPEG, GIF and WebP files are served.
   - Other links to picture files (for example in `grep` output) are not shown.

If a step asks for a picture before Claude Code saves it, the page tries again after 3 seconds. Then it shows "Photo not found".

## Context and compact

- The chip and the Context sheet show the **measured** context: the input, cache-read, cache-write and output tokens of the last main-chain request (`ctxUsed` in `items.mjs`).
- The window size comes from Claude Code (`maxTokens`). The page keeps it for each model.
- The parts list (system prompt, tools, memory, skills, messages) is Claude Code's own estimate, so its total can differ from the measured value. The sheet says so.
- "Older messages are summarized automatically near N" shows the auto-compact point.
- **Compact now** (in the Context sheet) and **Compact** (in the "/" menu) send `/compact`. If the message box has text, they stop and ask you to send or clear it first.

## Layout on a phone: keyboard and full screen

These are the hard parts on Android Chrome.

### Keyboard

- Pocket sets `navigator.virtualKeyboard.overlaysContent = true`. The keyboard then covers the page, and Pocket sizes the page itself in `fit()`:
  - `--vh` = window height minus keyboard height. The message box sits right on the keyboard, with no gap.
  - `--kb` = keyboard height. Bottom sheets (Find, Context) move up by this, so the keyboard does not cover them.
  - The class `html.kb` is set while the keyboard is open. It removes the bottom padding of the footer.
- `fit()` uses the keyboard **height**, not its top position. Android's full-screen notice moves the page for a moment and leaves the top position wrong, so the box "flew up". After each full-screen change, `fit()` runs again at 0.3, 0.8 and 2.5 seconds.
- If the keyboard API gives no height 0.9 seconds after a field gets focus, Pocket turns it off and uses `visualViewport` instead.
- When you zoom with two fingers (`visualViewport.scale > 1`), `fit()` does nothing.

### Full screen

- The installed app asks for full screen in its manifest. Android then hides the status bar with no notice.
- Settings → Full screen also uses the browser's full-screen API (`requestFullscreen`). Chrome shows "Drag from top and swipe from the left or right edge to exit full screen" **each** time the API is used. The photo picker also ends full screen. So Pocket:
  - never uses the API when the app is already full screen by itself (`display-mode: fullscreen`);
  - in all other cases, uses it at most once each time Pocket opens, on your first tap;
  - waits 2 seconds after a picker closes before it does anything.
- If the status bar comes back after you add a photo, your installed app is from before the manifest asked for full screen. Remove Pocket from the home screen and install it again. Settings → Full screen tells you which mode you have.
- **No white band**: the glass design draws its colours on a layer behind a see-through page. The page root keeps the base colour, so when full screen ends for a moment (photo picker), the gap shows that colour, not white.
- **Top bar in the camera row**: in full screen, the top bar sits level with the front camera.

## Settings

Settings are at the bottom of the chat list, and each browser keeps its own. Pictures and font files are kept in the browser (IndexedDB).

| Section | Settings |
|---|---|
| Themes | Design (Claude or r1ytm), colour themes, your own colours, Pure black (OLED) |
| Glass, Fonts, Background | Glass effect (r1ytm design only), fonts (from the box or Google, through the box), background picture |
| Screen | Full screen · Compact (smaller text, tighter edges) · Top bar in the camera row |
| Layout | Hide the chat list (laptop) · Always centre the message bar · Keep the prompt in view · Animations (System, On, Off) |
| Chat | Focus view (hides thinking and tool steps; pictures from steps still show) |
| Files | Hidden files · where Files opens |
| Model | Match VS Code (new chats use the model and effort from `~/.claude/settings.json`) |
| Tell me when | Notification choices |

- Spacing: `--g` and `--i` at the end of `app.css` set the edges for every screen.
- Colours and fonts are defined in `public/theme.js`.
- A model choice in Pocket applies to that chat only. Pocket does not write it back to VS Code.
- Pinned chats are kept in the browser too.

## Notifications

- `push.mjs` sends web push notifications, and `public/sw.js` shows them.
- The keys and the phones that signed up are in `~/.local/state/pocket/push.json`. If you lose that file, turn notifications on again on each phone.
- The Alerts tile in the drawer shows the notifications that are waiting.

## Files and state

Pocket keeps its own state in `~/.local/state/pocket`:
- unread marks and bookmarks;
- uploads, which are deleted after 7 days;
- push keys;
- the font cache.

File browser:
- It lists and downloads anything that your user can read.
- A download uses a ticket that works for 10 minutes.
- Folders are zipped while they are sent.
- **Back**: Android's back gesture on a folder's or file's options, a picture or a delete question goes back to the tree (`subSheet` in `app.js`), not out of Files.
- **Upload**: the ↑ button on a folder's row saves files from the phone into that folder, up to 25 MB each. A name that is taken gets " (1)", " (2)"; nothing is overwritten.
- **Picture preview**: tap the name of a PNG, JPEG, GIF, WebP, AVIF, BMP or ICO file to see it. SVG files are only downloaded, because an SVG opened on its own can run script.
- **Delete permanently**: in the "…" menu of a file or folder. A second tap confirms it. There is no bin. Pocket refuses `/`, top-level folders such as `/usr`, your home folder and any folder above it (`keepSafe` in `items.mjs`).

## Updates and restarts

- The server reads static files from disk on each request.
- A watcher on `public/` makes a new version hash. It tells open pages, and they reload by themselves. A page with an upload in progress shows a notice instead.
- After a change to the server, run `sudo systemctl reload pocket`. The reload waits until no chat is working, then restarts.
- `sudo systemctl restart pocket` stops running chats at once, including the one that asked for it.
- To test without the live service:

```sh
POCKET_STATE=/tmp/pocket-test-state PORT=8124 CLAUDE_BIN=$HOME/.local/bin/claude node server.mjs
```

## Memory

- The server reads a chat's transcript once with the SDK, then reads only the new lines (`history` in `server.mjs`). A long chat's transcript can be hundreds of MB, and the old way read it all again at each new step.
- A full read happens again only after a rewind or a compact. The log then shows "history: full read of <id>".
- Only one chat runs as a Claude Code process. When you start or open another, the others close as soon as nothing runs, waits or is scheduled in them (`oneLive` in `server.mjs`).
- The chat list is read from disk at most once a minute (60 chats). Busy and waiting marks reuse it.
- Home shows one recent chat and one recent folder. The chat list (☰) has the rest.
- Only the open chat's transcript is kept in memory. Your earlier prompts (for autosuggest) are kept on the phone and fetched at most every 30 minutes.
- The token count reads only new bytes of each transcript, 16 MB at a time.
- The service runs Node with `--optimize-for-size --max-semi-space-size=1 --expose-gc` and `MALLOC_ARENA_MAX=2`. After a full transcript read, a chat unloading and a cost scan it frees memory at once (`tidy` in `server.mjs`). It uses about 90 MB idle.
- The service's memory figure in systemd also counts the kernel's file cache of the transcripts. The kernel frees this cache when it needs memory.

## Tests

```sh
npm test      # node --test: one sample for each transcript shape that broke the display before
```

## Limits

- Use VS Code or a terminal for these: plugins, MCP sign-in, sandbox and Chrome settings, cloud sessions, sign-in and sign-out, diagrams.
- Prompts queued in VS Code: Claude Code saves their text only when it picks them up, so Pocket shows only a count until then.
- Background commands of chats in VS Code are not shown. Stop works only for chats that run in Pocket.
- A Pocket-started chat can report a 400k window where a new process reports 1M. The cause is not known.
