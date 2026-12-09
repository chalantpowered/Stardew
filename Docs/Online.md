# Online co-op

The title screen has a Co-op button. Under it are two ways to play together:

- **Split-screen.** Host a farm, then press Start/+ on a second controller (two Joy-Cons count as one). Everything stays in this browser.
- **Online.** Host a farm, and the launcher opens a room. A badge at the top of the screen shows a six-letter code; click it to copy. The other player opens Co-op, picks **Join LAN Game**, and types the code into the address box. Case, spaces and dashes don't matter.

## How it works

`Platform/ArxNet` replaces the game's Lidgren networking, which can't run in a browser, with its own server and client.

- A split-screen farmhand talks to the host through memory.
- An online farmhand talks to `Platform/Zero/Online.js` through `globalThis.ArxWire`.

All online traffic goes through the Firebase Realtime Database over its REST API, with anonymous sign-in. The launcher bundles no SDK and makes no direct browser-to-browser connection.

1. The host writes the room under `rooms/<code>` and follows `rooms/<code>/joins` over the REST event stream.
2. A farmhand writes `joins/<uid>/hello`. The host answers with `ok` and opens the connection.
3. Each farmhand has two lanes. The farmhand writes numbered parts to `up`; the host writes to `down`. Every game frame is base64 text, split into parts of up to 192 KiB. A side keeps one write in flight per lane and batches whatever queued up meanwhile, so parts land in order.
4. The receiver rebuilds frames in sequence and deletes the parts it has read, once a second, so the database stays small.
5. Both sides write a heartbeat every 20 seconds. After five minutes of silence the connection is dropped. A host saving the day sends nothing until the save ends. Time a page spends frozen doesn't count against the other player.

Room codes skip characters that look alike (0/O, 1/I/L). The host refreshes the room every minute. A room that hasn't been refreshed for ten minutes can be taken over by a new host. Closing the room deletes it and everything under it.

## Setting up Firebase

Do this once, in your own Firebase project. The free Spark plan works; see the limits below for its download allowance.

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
- A farmhand's lanes can be read only by that farmhand and the host.
- Only the farmhand can write `up`, and only the host can write `down`.

## Limits

- Every message makes a round trip through Firebase, so expect about 100 to 300 ms of lag, more than a direct connection. Farming and chatting play fine; fast fishing or combat can feel slightly behind for the farmhand.
- The Spark plan allows 10 GB of downloads a month and 100 simultaneous connections. A play session uses very roughly 100 to 300 MB an hour per farmhand, depending on activity. The usage graph is under Realtime Database → Usage. The Blaze plan removes the cap, and you pay per GB.
- Each farmhand needs an empty cabin on the host's farm, as in the PC game.
- Launchers from before 26.12.7 have no `Online.js`. Their game still updates to the new release, keeps split-screen working, and logs that online play is unavailable.

## Testing

`Platform/Online/Rules.json` was tested against the Firebase emulator. Run it with `firebase emulators:start --only database,auth`, then point `Online.Database` at `http://127.0.0.1:9000/?ns=<project>-default-rtdb` and `Online.Auth` at `http://127.0.0.1:9099/`.
