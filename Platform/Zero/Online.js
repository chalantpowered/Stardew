// Online co-op: Firebase finds the other player, WebRTC carries the game.
// The host opens a room under a six-letter code; a farmhand types that code into the
// co-op menu's address box. Firebase only relays the connection offer and answer; game
// traffic then flows browser to browser over a WebRTC data channel. Talks to Firebase
// over its REST API, so the launcher needs no SDK.
const Online = (function () {
  const Settings = (typeof Config !== "undefined" && Config.Online) || {};
  const Alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const Chunk = 16 * 1024 - 1;
  const High = 4 * 1024 * 1024;
  const Low = 1024 * 1024;
  const Store = "ArxOnlineIdentity";
  let Link = null;

  const Log = function () {
    console.log.apply(console, ["[Online]"].concat(Array.from(arguments)));
  };

  const Ready = function () {
    return Boolean(Link && Settings.ApiKey && Settings.Database && typeof RTCPeerConnection === "function");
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

  // Follows a database path over server-sent events and hands each new copy of it to Change.
  const Watch = function (Path, Change) {
    let Tree = null;
    let Stopped = false;
    let Abort = null;
    const Place = function (Root, Parts, Value) {
      if (!Parts.length) return Value;
      const Node = Root && typeof Root === "object" ? Object.assign({}, Root) : {};
      const Head = Parts[0];
      const Next = Place(Node[Head], Parts.slice(1), Value);
      if (Next === null || Next === undefined) delete Node[Head];
      else Node[Head] = Next;
      return Object.keys(Node).length ? Node : null;
    };
    const Apply = function (Kind, Body) {
      const Parts = String(Body.path || "/").split("/").filter(Boolean);
      if (Kind === "put") Tree = Place(Tree, Parts, Body.data);
      else for (const Name of Object.keys(Body.data || {})) Tree = Place(Tree, Parts.concat(Name.split("/").filter(Boolean)), Body.data[Name]);
      Change(Tree);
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
              if (Kind === "put" || Kind === "patch") Apply(Kind, JSON.parse(Data));
              else if (Kind === "auth_revoked") Auth.Expires = 0;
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

  // Data channels: the C# side sends frames of any size; a channel message holds at most
  // 16 KiB, so frames go out in parts, each led by one byte: 1 while more parts follow, 0 on the last.
  const Peers = new Map();

  const Notify = function (Name, Peer, Value) {
    if (!Link) return;
    try {
      if (Name === "open") Link.PeerOpen(Peer);
      else if (Name === "data") Link.PeerData(Peer, Value);
      else Link.PeerClose(Peer, Value || "");
    } catch (Failure) {
      console.error("[Online] game rejected", Name, "for", Peer, Failure);
    }
  };

  const Drop = function (Peer, Reason, Quiet) {
    const Entry = Peers.get(Peer);
    if (!Entry) return;
    Peers.delete(Peer);
    clearTimeout(Entry.Timer);
    try { Entry.Channel && Entry.Channel.close(); } catch (Failure) {}
    try { Entry.Connection.close(); } catch (Failure) {}
    if (!Quiet) Notify("close", Peer, Reason);
    Log(Peer, "closed:", Reason);
    Badge.Draw();
  };

  const Pump = function (Entry) {
    while (Entry.Waiting.length && Entry.Channel.readyState === "open" && Entry.Channel.bufferedAmount < High) {
      Entry.Channel.send(Entry.Waiting.shift());
    }
  };

  const Bind = function (Peer, Entry, Channel) {
    Entry.Channel = Channel;
    Channel.binaryType = "arraybuffer";
    Channel.bufferedAmountLowThreshold = Low;
    Channel.onbufferedamountlow = function () { Pump(Entry); };
    Channel.onopen = function () {
      clearTimeout(Entry.Timer);
      Entry.Open = true;
      Log(Peer, "connected");
      Notify("open", Peer);
      Badge.Draw();
    };
    Channel.onclose = function () { Drop(Peer, "The connection closed."); };
    Channel.onmessage = function (Event) {
      const Bytes = new Uint8Array(Event.data);
      Entry.Parts.push(Bytes.subarray(1));
      if (Bytes[0] === 1) return;
      let Size = 0;
      for (const Part of Entry.Parts) Size += Part.length;
      const Whole = new Uint8Array(Size);
      let At = 0;
      for (const Part of Entry.Parts) {
        Whole.set(Part, At);
        At += Part.length;
      }
      Entry.Parts = [];
      Notify("data", Peer, Whole);
    };
  };

  const Connection = function (Peer) {
    const Made = new RTCPeerConnection({ iceServers: Settings.Ice || [] });
    const Entry = { Connection: Made, Channel: null, Parts: [], Waiting: [], Open: false, Timer: 0 };
    Peers.set(Peer, Entry);
    Made.onconnectionstatechange = function () {
      if (Made.connectionState === "failed") Drop(Peer, "The connection to the other player failed. A strict network (some school, work or mobile networks) can block it.");
    };
    Entry.Timer = setTimeout(function () {
      if (!Entry.Open) Drop(Peer, "The other player could not be reached in time.");
    }, Settings.Connect || 30000);
    return Entry;
  };

  // Offers and answers travel whole, after candidate gathering, so one database write each suffices.
  const Gathered = function (Made) {
    return new Promise(function (Resolve) {
      if (Made.iceGatheringState === "complete") return Resolve();
      const Done = function () {
        if (Made.iceGatheringState !== "complete") return;
        Made.removeEventListener("icegatheringstatechange", Done);
        Resolve();
      };
      Made.addEventListener("icegatheringstatechange", Done);
      setTimeout(Resolve, Settings.Gather || 5000);
    });
  };

  // Hosting: one room at a time, under a fresh code.
  let Room = null;

  const Code = function () {
    const Random = crypto.getRandomValues(new Uint32Array(6));
    return Array.from(Random, function (Value) { return Alphabet[Value % Alphabet.length]; }).join("");
  };

  const Answer = async function (Uid, Offer) {
    const Peer = "fb-" + Uid;
    if (Peers.has(Peer)) Drop(Peer, "Replaced by a new connection.");
    const Entry = Connection(Peer);
    Entry.Connection.ondatachannel = function (Event) { Bind(Peer, Entry, Event.channel); };
    await Entry.Connection.setRemoteDescription({ type: "offer", sdp: Offer });
    await Entry.Connection.setLocalDescription(await Entry.Connection.createAnswer());
    await Gathered(Entry.Connection);
    if (!Room || Peers.get(Peer) !== Entry) return;
    await Request("PUT", "rooms/" + Room.Code + "/joins/" + Uid + "/answer", Entry.Connection.localDescription.sdp);
    Log("answered", Peer);
  };

  const Host = async function (Farm) {
    if (Room) Stop();
    const Opened = { Code: "", Farm: Farm, Seen: new Set(), Unwatch: null, Beat: 0 };
    Room = Opened;
    try {
      await Account();
      for (let Try = 0; Try < 8 && !Opened.Code; Try++) {
        const Candidate = Code();
        const Existing = await Request("GET", "rooms/" + Candidate + "/host");
        if (Existing === null) Opened.Code = Candidate;
      }
      if (!Opened.Code) throw new Error("no free room code");
      await Request("PUT", "rooms/" + Opened.Code, { host: Auth.Uid, farm: Farm, made: Now, seen: Now, version: 1 });
      if (Room !== Opened) return void Request("DELETE", "rooms/" + Opened.Code).catch(function () {});
      Opened.Beat = setInterval(function () {
        Request("PATCH", "rooms/" + Opened.Code, { seen: Now }).catch(function (Failure) { Log("heartbeat failed:", Failure.message); });
      }, Settings.Heartbeat || 60000);
      Opened.Unwatch = Watch("rooms/" + Opened.Code + "/joins", function (Joins) {
        for (const Uid of Object.keys(Joins || {})) {
          const Join = Joins[Uid] || {};
          const Mark = Uid + ":" + Join.at;
          if (!Join.offer || Join.answer || Opened.Seen.has(Mark)) continue;
          Opened.Seen.add(Mark);
          Log("farmhand knocking:", Uid);
          Answer(Uid, Join.offer).catch(function (Failure) { Log("answer failed:", Failure.message); Drop("fb-" + Uid, "Could not answer: " + Failure.message); });
        }
      });
      Log("hosting", Farm, "as room", Opened.Code);
      Badge.Draw();
    } catch (Failure) {
      console.error("[Online] could not open a room:", Failure);
      if (Room === Opened) Room = null;
      Badge.Fail("Online room failed: " + (Failure.message || Failure));
    }
  };

  const Stop = function () {
    const Closing = Room;
    Room = null;
    if (Closing) {
      clearInterval(Closing.Beat);
      if (Closing.Unwatch) Closing.Unwatch();
      if (Closing.Code) Request("DELETE", "rooms/" + Closing.Code).catch(function () {});
      Log("room", Closing.Code, "closed");
    }
    for (const Peer of Array.from(Peers.keys())) if (Peer !== "host") Drop(Peer, "The room closed.", true);
    Badge.Draw();
  };

  // Joining: offer to the host through the room, wait for the answer, then talk directly.
  let Joining = null;

  const Join = async function (Code) {
    if (Joining) Joining();
    if (Peers.has("host")) Drop("host", "Replaced by a new connection.", true);
    let Unwatch = null;
    Joining = function () { if (Unwatch) Unwatch(); };
    try {
      await Account();
      const Owner = await Request("GET", "rooms/" + Code + "/host");
      if (!Owner) return Notify("close", "host", "No farm is open under the code " + Code + ".");
      const Found = { farm: await Request("GET", "rooms/" + Code + "/farm") };
      const Entry = Connection("host");
      Bind("host", Entry, Entry.Connection.createDataChannel("arx", { ordered: true }));
      await Entry.Connection.setLocalDescription(await Entry.Connection.createOffer());
      await Gathered(Entry.Connection);
      if (Peers.get("host") !== Entry) return;
      await Request("PUT", "rooms/" + Code + "/joins/" + Auth.Uid, { offer: Entry.Connection.localDescription.sdp, at: Date.now() });
      Log("knocking on", Found.farm || "a farm", "(" + Code + ")");
      Unwatch = Watch("rooms/" + Code + "/joins/" + Auth.Uid + "/answer", function (Sdp) {
        if (typeof Sdp !== "string" || Entry.Connection.remoteDescription) return;
        Unwatch();
        Entry.Connection.setRemoteDescription({ type: "answer", sdp: Sdp }).catch(function (Failure) {
          Drop("host", "The host's answer was unusable: " + Failure.message);
        });
      });
      const Cleanup = function () {
        if (Unwatch) Unwatch();
        Request("DELETE", "rooms/" + Code + "/joins/" + Auth.Uid).catch(function () {});
      };
      Entry.Channel.addEventListener("open", Cleanup);
      Entry.Channel.addEventListener("close", Cleanup);
    } catch (Failure) {
      console.error("[Online] join failed:", Failure);
      if (Peers.has("host")) Drop("host", "Could not join: " + (Failure.message || Failure));
      else Notify("close", "host", "Could not join: " + (Failure.message || Failure));
    }
  };

  const Send = function (Peer, Frame) {
    const Entry = Peers.get(Peer);
    if (!Entry || !Entry.Open) return;
    const Bytes = Frame instanceof Uint8Array ? Frame : Uint8Array.from(Frame);
    try {
      for (let At = 0; At < Bytes.length || At === 0; At += Chunk) {
        const Part = Bytes.subarray(At, At + Chunk);
        const Message = new Uint8Array(Part.length + 1);
        Message[0] = At + Chunk < Bytes.length ? 1 : 0;
        Message.set(Part, 1);
        Entry.Waiting.push(Message);
        if (!Bytes.length) break;
      }
      Pump(Entry);
    } catch (Failure) {
      Drop(Peer, "Sending failed: " + Failure.message);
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
