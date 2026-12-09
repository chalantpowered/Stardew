// Online co-op, relayed through the Firebase Realtime Database.
// The host opens a room under a six-letter code; a farmhand types that code into the
// co-op menu's address box. Each farmhand then has two lanes under the room,
// joins/<uid>/up (farmhand to host) and joins/<uid>/down (host to farmhand). A sender
// writes numbered frames into its lane; the receiver follows the lane over the REST event
// stream, puts frames back in order, and deletes what it has read. Talks to Firebase over
// its REST API, so the launcher needs no SDK.
const Online = (function () {
  const Settings = (typeof Config !== "undefined" && Config.Online) || {};
  const Alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  // A frame part is at most this many bytes before base64; a batch write at most this many parts.
  const Chunk = 192 * 1024;
  const Batch = 24;
  const Store = "ArxOnlineIdentity";
  let Link = null;

  const Log = function () {
    console.log.apply(console, ["[Online]"].concat(Array.from(arguments)));
  };

  const Ready = function () {
    return Boolean(Link && Settings.ApiKey && Settings.Database);
  };

  // Anonymous Firebase sign-in, kept across visits so a player keeps one id.
  const Auth = { Token: "", Uid: "", Expires: 0 };

  const Account = async function () {
    if (Auth.Token && Date.now() < Auth.Expires - 60000) return Auth;
    const Base = Settings.Auth || "https://";
    const Key = encodeURIComponent(Settings.ApiKey);
    let Saved = "";
    try { Saved = localStorage.getItem(Store) || ""; } catch (Failure) {}
    let Reply = null;
    if (Saved) {
      const Answer = await fetch(Base + "securetoken.googleapis.com/v1/token?key=" + Key, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=" + encodeURIComponent(Saved)
      });
      if (Answer.ok) {
        const Body = await Answer.json();
        Reply = { Token: Body.id_token, Refresh: Body.refresh_token, Uid: Body.user_id, Life: Body.expires_in };
      }
    }
    if (!Reply) {
      const Answer = await fetch(Base + "identitytoolkit.googleapis.com/v1/accounts:signUp?key=" + Key, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ returnSecureToken: true })
      });
      if (!Answer.ok) throw new Error("Firebase sign-in failed (" + Answer.status + "). Is anonymous sign-in enabled?");
      const Body = await Answer.json();
      Reply = { Token: Body.idToken, Refresh: Body.refreshToken, Uid: Body.localId, Life: Body.expiresIn };
    }
    try { localStorage.setItem(Store, Reply.Refresh); } catch (Failure) {}
    Auth.Token = Reply.Token;
    Auth.Uid = Reply.Uid;
    Auth.Expires = Date.now() + Number(Reply.Life || 3600) * 1000;
    return Auth;
  };

  // Realtime Database REST. The database URL may carry query parameters (the emulator's ?ns=).
  const Address = function (Path) {
    const Base = new URL(Settings.Database);
    const Made = new URL(Base.origin + "/" + Path + ".json");
    Base.searchParams.forEach(function (Value, Name) { Made.searchParams.set(Name, Value); });
    Made.searchParams.set("auth", Auth.Token);
    return Made.toString();
  };

  const Request = async function (Method, Path, Value) {
    await Account();
    const Answer = await fetch(Address(Path), {
      method: Method,
      headers: Value === undefined ? {} : { "Content-Type": "application/json" },
      body: Value === undefined ? undefined : JSON.stringify(Value)
    });
    if (!Answer.ok) throw new Error(Method + " " + Path + " failed (" + Answer.status + ")");
    return Answer.json();
  };

  const Now = { ".sv": "timestamp" };

  // Follows a database path over server-sent events. Each change arrives as Event(Parts, Value):
  // Parts is the changed location below Path, Value its new content (null when deleted).
  const Watch = function (Path, Event) {
    let Stopped = false;
    let Abort = null;
    const Apply = function (Kind, Body) {
      const Parts = String(Body.path || "/").split("/").filter(Boolean);
      if (Kind === "put") return Event(Parts, Body.data);
      for (const Name of Object.keys(Body.data || {})) Event(Parts.concat(Name.split("/").filter(Boolean)), Body.data[Name]);
    };
    const Run = async function () {
      while (!Stopped) {
        try {
          await Account();
          const Control = new AbortController();
          Abort = Control;
          const Answer = await fetch(Address(Path), { headers: { Accept: "text/event-stream" }, signal: Control.signal });
          if (!Answer.ok || !Answer.body) throw new Error("watch " + Path + " failed (" + Answer.status + ")");
          const Reader = Answer.body.pipeThrough(new TextDecoderStream()).getReader();
          let Buffer = "";
          for (;;) {
            const Part = await Reader.read();
            if (Part.done) break;
            Buffer += Part.value;
            let Split;
            while ((Split = Buffer.indexOf("\n\n")) !== -1) {
              const Block = Buffer.slice(0, Split);
              Buffer = Buffer.slice(Split + 2);
              let Kind = "";
              let Data = "";
              for (const Line of Block.split("\n")) {
                if (Line.startsWith("event:")) Kind = Line.slice(6).trim();
                else if (Line.startsWith("data:")) Data += Line.slice(5).trim();
              }
              if (Kind === "put" || Kind === "patch") {
                try {
                  Apply(Kind, JSON.parse(Data));
                } catch (Failure) {
                  console.error("[Online] event on", Path, "failed:", Failure);
                }
              } else if (Kind === "auth_revoked") Auth.Expires = 0;
              if (Kind === "auth_revoked" || Kind === "cancel") Control.abort();
            }
          }
        } catch (Failure) {
          if (Stopped) return;
          if (!(Failure && Failure.name === "AbortError")) Log("watch", Path, "dropped:", Failure.message || Failure);
        }
        if (!Stopped) await new Promise(function (Resolve) { setTimeout(Resolve, 1500); });
      }
    };
    Run();
    return function () {
      Stopped = true;
      if (Abort) Abort.abort();
    };
  };

  const Encode = function (Bytes) {
    let Text = "";
    for (let At = 0; At < Bytes.length; At += 32768) Text += String.fromCharCode.apply(null, Bytes.subarray(At, At + 32768));
    return btoa(Text);
  };

  const Decode = function (Text) {
    const Raw = atob(Text);
    const Bytes = new Uint8Array(Raw.length);
    for (let At = 0; At < Raw.length; At++) Bytes[At] = Raw.charCodeAt(At);
    return Bytes;
  };

  // Lane keys are zero-padded sequence numbers, so they sort in sending order.
  const Key = function (Number) {
    return String(Number).padStart(12, "0");
  };

  // One relayed connection: on the host one per farmhand, on a farmhand the one to the host.
  // Out and In name this side's lanes, Lane the farmhand's folder under the room.
  const Peers = new Map();

  const Peer = function (Name, Lane, Out, In) {
    const Made = {
      Name: Name,
      Lane: Lane,
      Out: Out,
      In: In,
      Open: false,
      Sent: 0,
      Next: 0,
      Waiting: [],
      Busy: false,
      Pending: new Map(),
      Parts: [],
      Read: [],
      Early: [],
      Heard: Date.now(),
      Timer: 0,
      Beat: 0,
      Sweep: 0,
      Unwatch: null
    };
    Peers.set(Name, Made);
    const Every = Settings.Beat || 20000;
    let Last = Date.now();
    Made.Beat = setInterval(function () {
      const Moment = Date.now();
      // Saving the day can freeze this page for a long while. Time spent frozen is not the
      // other player's silence: their messages are still queued behind the freeze.
      if (Moment - Last > Every * 2) Made.Heard = Moment;
      Last = Moment;
      if (Made.Open) Request("PATCH", Made.Lane, Made.Out === "up" ? { beatUp: Now } : { beatDown: Now }).catch(function () {});
      if (Made.Open && Moment - Made.Heard > (Settings.Silence || 300000)) Drop(Made.Name, "The other player stopped answering.");
    }, Every);
    Made.Sweep = setInterval(function () { Clean(Made); }, 1000);
    return Made;
  };

  const Notify = function (Name, Who, Value) {
    if (!Link) return;
    try {
      if (Name === "open") Link.PeerOpen(Who);
      else if (Name === "data") Link.PeerData(Who, Value);
      else Link.PeerClose(Who, Value || "");
    } catch (Failure) {
      console.error("[Online] game rejected", Name, "for", Who, Failure);
    }
  };

  const Drop = function (Name, Reason, Quiet) {
    const Entry = Peers.get(Name);
    if (!Entry) return;
    Peers.delete(Name);
    clearTimeout(Entry.Timer);
    clearInterval(Entry.Beat);
    clearInterval(Entry.Sweep);
    if (Entry.Unwatch) Entry.Unwatch();
    if (Entry.Out === "up") Request("DELETE", Entry.Lane).catch(function () {});
    else Request("PATCH", Entry.Lane, { closed: true }).catch(function () {});
    if (!Quiet) Notify("close", Name, Reason);
    Log(Name, "closed:", Reason);
    Badge.Draw();
  };

  const Opened = function (Entry) {
    if (Entry.Open) return;
    Entry.Open = true;
    clearTimeout(Entry.Timer);
    Entry.Heard = Date.now();
    Log(Entry.Name, "connected");
    Notify("open", Entry.Name);
    for (const Whole of Entry.Early.splice(0)) Notify("data", Entry.Name, Whole);
    Badge.Draw();
  };

  // Writes queued parts, one batch in flight per peer, so they land in order.
  const Flush = function (Entry) {
    if (Entry.Busy || !Entry.Waiting.length || Peers.get(Entry.Name) !== Entry) return;
    const Taken = Entry.Waiting.splice(0, Batch);
    const Body = {};
    for (const Item of Taken) Body[Item[0]] = Item[1];
    Entry.Busy = true;
    Request("PATCH", Entry.Lane + "/" + Entry.Out, Body).then(function () {
      Entry.Busy = false;
      Flush(Entry);
    }, function (Failure) {
      Entry.Busy = false;
      Entry.Waiting = Taken.concat(Entry.Waiting);
      Entry.Failures = (Entry.Failures || 0) + 1;
      if (Entry.Failures > 5) return Drop(Entry.Name, "Sending failed: " + Failure.message);
      setTimeout(function () { Flush(Entry); }, 500 * Entry.Failures);
    });
  };

  // Frames go out as parts: "1" or "0" (more parts follow, or the last), then base64.
  const Send = function (Name, Frame) {
    const Entry = Peers.get(Name);
    if (!Entry || !Entry.Open) return;
    const Bytes = Frame instanceof Uint8Array ? Frame : Uint8Array.from(Frame);
    for (let At = 0; At < Bytes.length; At += Chunk) {
      const Last = At + Chunk >= Bytes.length;
      Entry.Waiting.push([Key(Entry.Sent++), (Last ? "0" : "1") + Encode(Bytes.subarray(At, At + Chunk))]);
    }
    Flush(Entry);
  };

  // A part arrived on this side's inbound lane: deliver every frame that is now complete, in order.
  const Arrive = function (Entry, Name, Value) {
    if (typeof Value !== "string") return;
    const Number = parseInt(Name, 10);
    if (!(Number >= Entry.Next)) return;
    Entry.Heard = Date.now();
    Entry.Pending.set(Number, Value);
    while (Entry.Pending.has(Entry.Next)) {
      const Part = Entry.Pending.get(Entry.Next);
      Entry.Pending.delete(Entry.Next);
      Entry.Read.push(Key(Entry.Next));
      Entry.Next++;
      Entry.Parts.push(Decode(Part.slice(1)));
      if (Part[0] === "1") continue;
      let Size = 0;
      for (const Piece of Entry.Parts) Size += Piece.length;
      const Whole = new Uint8Array(Size);
      let At = 0;
      for (const Piece of Entry.Parts) {
        Whole.set(Piece, At);
        At += Piece.length;
      }
      Entry.Parts = [];
      // Frames can outrun the open signal; hold them until the game knows the peer.
      if (Entry.Open) Notify("data", Entry.Name, Whole);
      else Entry.Early.push(Whole);
    }
  };

  // Deletes the parts already read, in one write a second.
  const Clean = function (Entry) {
    if (!Entry.Read.length) return;
    const Body = {};
    for (const Name of Entry.Read.splice(0)) Body[Name] = null;
    Request("PATCH", Entry.Lane + "/" + Entry.In, Body).catch(function () {});
  };

  // Hosting: one room at a time, under a fresh code. The host follows every farmhand's folder.
  let Room = null;

  const Code = function () {
    const Random = crypto.getRandomValues(new Uint32Array(6));
    return Array.from(Random, function (Value) { return Alphabet[Value % Alphabet.length]; }).join("");
  };

  // One change below rooms/<code>/joins, seen by the host.
  const Hosted = function (Opened_, Parts, Value) {
    if (!Parts.length) {
      for (const Uid of Object.keys(Value || {})) Hosted(Opened_, [Uid], Value[Uid]);
      if (Value === null) for (const Name of Array.from(Peers.keys())) if (Name !== "host") Drop(Name, "The farmhand left.");
      return;
    }
    const Uid = Parts[0];
    const Name = "fb-" + Uid;
    if (Parts.length === 1) {
      if (Value === null) return Drop(Name, "The farmhand left.");
      if (Value.hello && !Value.closed) {
        const Existing = Peers.get(Name);
        if (!Existing || Existing.At !== Value.hello) {
          if (Existing) Drop(Name, "Replaced by a new connection.");
          const Entry = Peer(Name, "rooms/" + Opened_.Code + "/joins/" + Uid, "down", "up");
          Entry.At = Value.hello;
          Log("farmhand knocking:", Uid);
          Opened(Entry);
          Request("PATCH", Entry.Lane, { ok: Value.hello }).catch(function (Failure) {
            Drop(Name, "Could not let the farmhand in: " + Failure.message);
          });
        }
      }
      const Entry = Peers.get(Name);
      if (Entry) {
        Entry.Heard = Date.now();
        for (const Part of Object.keys(Value.up || {})) Arrive(Entry, Part, Value.up[Part]);
      }
      return;
    }
    const Entry = Peers.get(Name);
    if (!Entry) {
      if (Parts[1] === "hello" && Value) Request("GET", "rooms/" + Opened_.Code + "/joins/" + Uid).then(function (Whole) { if (Whole) Hosted(Opened_, [Uid], Whole); }, function () {});
      return;
    }
    Entry.Heard = Date.now();
    if (Parts[1] === "up") {
      if (Parts.length === 2) for (const Part of Object.keys(Value || {})) Arrive(Entry, Part, Value[Part]);
      else Arrive(Entry, Parts[2], Value);
    } else if (Parts[1] === "hello" && Value && Value !== Entry.At) {
      Request("GET", "rooms/" + Opened_.Code + "/joins/" + Uid).then(function (Whole) { if (Whole) Hosted(Opened_, [Uid], Whole); }, function () {});
    }
  };

  const Host = async function (Farm) {
    if (Room) Stop();
    const Opened_ = { Code: "", Farm: Farm, Unwatch: null, Beat: 0 };
    Room = Opened_;
    try {
      await Account();
      for (let Try = 0; Try < 8 && !Opened_.Code; Try++) {
        const Candidate = Code();
        const Existing = await Request("GET", "rooms/" + Candidate + "/host");
        if (Existing === null) Opened_.Code = Candidate;
      }
      if (!Opened_.Code) throw new Error("no free room code");
      await Request("PUT", "rooms/" + Opened_.Code, { host: Auth.Uid, farm: Farm, made: Now, seen: Now, version: 2 });
      if (Room !== Opened_) return void Request("DELETE", "rooms/" + Opened_.Code).catch(function () {});
      Opened_.Beat = setInterval(function () {
        Request("PATCH", "rooms/" + Opened_.Code, { seen: Now }).catch(function (Failure) { Log("heartbeat failed:", Failure.message); });
      }, Settings.Heartbeat || 60000);
      Opened_.Unwatch = Watch("rooms/" + Opened_.Code + "/joins", function (Parts, Value) { if (Room === Opened_) Hosted(Opened_, Parts, Value); });
      Log("hosting", Farm, "as room", Opened_.Code);
      Badge.Draw();
    } catch (Failure) {
      console.error("[Online] could not open a room:", Failure);
      if (Room === Opened_) Room = null;
      Badge.Fail("Online room failed: " + (Failure.message || Failure));
    }
  };

  const Stop = function () {
    const Closing = Room;
    Room = null;
    for (const Name of Array.from(Peers.keys())) if (Name !== "host") Drop(Name, "The room closed.", true);
    if (Closing) {
      clearInterval(Closing.Beat);
      if (Closing.Unwatch) Closing.Unwatch();
      if (Closing.Code) setTimeout(function () { Request("DELETE", "rooms/" + Closing.Code).catch(function () {}); }, 500);
      Log("room", Closing.Code, "closed");
    }
    Badge.Draw();
  };

  // Joining: knock on the room, wait for the host to let this player in, then relay.
  const Join = async function (Code) {
    if (Peers.has("host")) Drop("host", "Replaced by a new connection.", true);
    try {
      await Account();
      const Owner = await Request("GET", "rooms/" + Code + "/host");
      if (!Owner) return Notify("close", "host", "No farm is open under the code " + Code + ".");
      const Farm = await Request("GET", "rooms/" + Code + "/farm");
      const Lane = "rooms/" + Code + "/joins/" + Auth.Uid;
      const Entry = Peer("host", Lane, "up", "down");
      const Hello = Date.now();
      Entry.Timer = setTimeout(function () {
        if (!Entry.Open) Drop("host", "The host did not answer. Is the farm still open?");
      }, Settings.Connect || 30000);
      await Request("DELETE", Lane).catch(function () {});
      await Request("PUT", Lane, { hello: Hello });
      if (Peers.get("host") !== Entry) return;
      Log("knocking on", Farm || "a farm", "(" + Code + ")");
      Entry.Unwatch = Watch(Lane, function (Parts, Value) {
        if (Peers.get("host") !== Entry) return;
        if (!Parts.length) {
          if (Value === null) {
            if (Entry.Open) Drop("host", "The host closed the farm.");
            return;
          }
          if (Value.closed) return Drop("host", "The host closed the connection.");
          if (Value.ok === Hello) Opened(Entry);
          Entry.Heard = Date.now();
          for (const Part of Object.keys(Value.down || {})) Arrive(Entry, Part, Value.down[Part]);
          return;
        }
        Entry.Heard = Date.now();
        if (Parts[0] === "ok" && Value === Hello) Opened(Entry);
        else if (Parts[0] === "closed" && Value) Drop("host", "The host closed the connection.");
        else if (Parts[0] === "down") {
          if (Parts.length === 1) for (const Part of Object.keys(Value || {})) Arrive(Entry, Part, Value[Part]);
          else Arrive(Entry, Parts[1], Value);
        }
      });
    } catch (Failure) {
      console.error("[Online] join failed:", Failure);
      if (Peers.has("host")) Drop("host", "Could not join: " + (Failure.message || Failure));
      else Notify("close", "host", "Could not join: " + (Failure.message || Failure));
    }
  };

  // A small corner badge while hosting: the code to share, and who is connected.
  const Badge = (function () {
    let Node = null;
    let Note = "";
    const Make = function () {
      if (Node || !document.body) return Node;
      Node = document.createElement("div");
      Node.id = "Online";
      Node.style.cssText = "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:20;padding:8px 14px;border-radius:10px;background:rgba(20,12,4,.78);color:#fbeed2;font:600 15px/1.3 system-ui,sans-serif;letter-spacing:.02em;display:none;cursor:pointer;user-select:none;box-shadow:0 2px 10px rgba(0,0,0,.35)";
      Node.title = "Click to copy the code";
      Node.addEventListener("click", function () {
        if (Room && Room.Code && navigator.clipboard) navigator.clipboard.writeText(Room.Code).then(function () { Flash("Copied"); }, function () {});
      });
      document.body.appendChild(Node);
      return Node;
    };
    const Flash = function (Text) {
      Note = Text;
      Draw();
      setTimeout(function () { Note = ""; Draw(); }, 1500);
    };
    const Draw = function () {
      if (!Make()) return;
      if (!Room || !Room.Code) {
        Node.style.display = "none";
        return;
      }
      let Joined = 0;
      for (const [Peer, Entry] of Peers) if (Peer !== "host" && Entry.Open) Joined++;
      const Spaced = Room.Code.slice(0, 3) + " " + Room.Code.slice(3);
      Node.textContent = "Online farm code: " + Spaced + (Joined ? " · " + Joined + " joined" : " · waiting for players") + (Note ? " · " + Note : "");
      Node.style.display = "block";
    };
    const Fail = function (Text) {
      if (!Make()) return;
      Node.textContent = Text;
      Node.style.display = "block";
      setTimeout(Draw, 8000);
    };
    return { Draw: Draw, Fail: Fail };
  })();

  // The game's ArxNet assembly calls these through [JSImport("globalThis.ArxWire.*")].
  globalThis.ArxWire = {
    available: function () { return Ready(); },
    host: function (Farm) { if (Ready()) Host(String(Farm || "")); },
    join: function (Code) { if (Ready()) Join(String(Code)); },
    send: Send,
    close: function (Peer) { Drop(Peer, "Closed by the game.", true); },
    stop: Stop
  };

  return {
    // Runtime hands over the assembly's exports once ArxNet has loaded.
    Attach: function (Exports) {
      Link = Exports;
      Log(Ready() ? "ready" : "off: Config.Online needs ApiKey and Database");
    },
    Ready: Ready
  };
})();
