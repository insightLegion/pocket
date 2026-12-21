# Installing Pocket

Pocket is a phone-friendly web page for the Claude Code on your own machine.
It runs as a small service on your machine, uses your own Claude sign-in, and opens through code-server.
Chats keep running when the page is closed.

## How to install

1. Unzip this file on your machine (for example in your home folder).
2. Open Claude Code in the unzipped `pocket` folder.
3. Paste the prompt below.

## Prompt to paste into Claude Code

```
Install Pocket from this folder for me.

1. Read install.sh and README.md first, and tell me in two or three lines what the script will change on this machine.
2. Check what it needs: Node.js 20 or newer, npm, Claude Code (`claude`) installed and signed in for my user, systemd, and sudo.
   If something is missing, tell me how to fix it and stop.
3. If a service called "pocket" or port 8123 is already in use, ask me before choosing another name or port
   (the script takes SERVICE=... and PORT=...).
4. Run ./install.sh and show me its output.
5. Check that `systemctl is-active pocket` says active and that `curl -s http://127.0.0.1:8123/` returns the page.
6. Give me the address to open (the script prints it), and tell me how to add it to my phone's home screen and pin it on my laptop.
Do not change anything outside the install folder and the service file without asking me.
```

## By hand

```
./install.sh                      # installs to ~/pocket, port 8123, service "pocket"
PORT=8130 SERVICE=pocket2 ./install.sh   # if the name or port is taken
```

Then open `<your code-server address>/proxy/8123/`. On a phone: browser menu → Add to Home screen.
On a laptop: the install icon in the address bar, or the Pin card on Pocket's home page.

## Good to know

- Pocket can do anything your user can do on this machine, through Claude Code. It listens on 127.0.0.1 only;
  code-server's sign-in protects it. Do not expose the port any other way.
- Restarting the service stops chats that are working; `sudo systemctl reload pocket` waits for them.
- Settings (colours, fonts, background) are saved in each browser.
