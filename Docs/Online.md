# Online co-op

The title screen has a Co-op button. Under it are two ways to play together:

- **Split-screen.** Host a farm, then press Start/+ on a second controller (two Joy-Cons count as one). Everything stays in this browser.
- **Online.** Host a farm, and the launcher opens a room. A badge at the top of the screen shows a six-letter code; click it to copy. The other player opens Co-op, picks **Join LAN Game**, and types the code into the address box. Case, spaces and dashes don't matter.

## How it works

`Platform/ArxNet` replaces the game's Lidgren networking, which can't run in a browser, with its own server and client.

- A split-screen farmhand talks to the host through memory.
- An online farmhand talks to `Platform/Zero/Online.js` through `globalThis.ArxWire`.

Firebase is used only to introduce the two players:

1. The host writes the room under `rooms/<code>` and watches for joiners.
2. The joiner reads the room's host, then writes a WebRTC offer to `rooms/<code>/joins/<uid>`.
3. The host writes an answer next to it.

After that, game traffic goes browser to browser over a WebRTC data channel and doesn't touch Firebase. The launcher uses Firebase's REST API with anonymous sign-in, so there's no SDK to bundle.

Room codes skip characters that look alike (0/O, 1/I/L). The host refreshes the room every minute. A room that hasn't been refreshed for ten minutes can be taken over by a new host.

## Setting up Firebase

Do this once, in your own Firebase project. The free Spark plan is enough: Firebase carries only the introductions.

1. Create a project at console.firebase.google.com. Analytics isn't needed.
2. Under **Build → Authentication → Sign-in method**, enable **Anonymous**.
3. Under **Build → Realtime Database**, create a database in locked mode.
4. On the database's **Rules** tab, paste the contents of `Platform/Online/Rules.json` and publish.
5. Under **Project settings → General → Your apps**, add a Web app. From the config it shows, copy `apiKey` and `databaseURL`.
6. Put them in `Platform/Zero/Config.js` under `Online.ApiKey` and `Online.Database`. Then bundle the launcher and hand out the new HTML.

`apiKey` and `databaseURL` are public identifiers, not secrets. Every web app that uses Firebase ships them. Access is controlled by the rules:

- Signed-in players can read a room's `host` and `farm` only if they know its code.
- No one can list rooms.
- Only the room's host can change or close it.
- A joiner's offer can be read only by that joiner and the host, because it contains their network addresses.

## Limits

- WebRTC needs the two networks to let a direct connection through. Most home networks do. Some strict networks (some school, work and mobile carriers) block it, and the join then fails with a message. Supporting those networks needs a TURN relay server added to `Online.Ice`; none is configured.
- Each farmhand needs an empty cabin on the host's farm, as in the PC game.
- Launchers from before 26.12.7 have no `Online.js`. Their game still updates to the new release, keeps split-screen working, and logs that online play is unavailable.

## Testing

`Platform/Online/Rules.json` was tested against the Firebase emulator. Run it with `firebase emulators:start --only database,auth`, then point `Online.Database` at `http://127.0.0.1:9000/?ns=<project>-default-rtdb` and `Online.Auth` at `http://127.0.0.1:9099/`.
