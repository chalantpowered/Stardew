const JoyCon = (function () {
  // P1 plays on keyboard and mouse; every gamepad belongs to P2 and up.
  // SDL gives P1 gamepad slot 0, so slot 0 holds an inert pad and each real
  // pad moves up one slot, in getGamepads() and in the connect events SDL reads.
  const LeftID = /joy-con \(?l\)?(?![+\w])|product: ?2006|057e-2006/i;
  const RightID = /joy-con \(?r\)?(?![+\w])|product: ?2007|057e-2007/i;
  const Rest = { pressed: false, touched: false, value: 0 };
  const Original = navigator.getGamepads.bind(navigator);
  const Listen = window.addEventListener.bind(window);
  const Unlisten = window.removeEventListener.bind(window);

  const Idle = {
    id: "Idle (STANDARD GAMEPAD Vendor: 0000 Product: 0000)",
    index: 0,
    connected: true,
    timestamp: 0,
    mapping: "standard",
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 17 }, function () { return Rest; }),
    vibrationActuator: null
  };

  const Moved = function (Pad, Index) {
    return {
      id: Pad.id,
      index: Index,
      connected: Pad.connected,
      timestamp: Pad.timestamp,
      mapping: Pad.mapping,
      axes: Pad.axes,
      buttons: Pad.buttons,
      vibrationActuator: Pad.vibrationActuator || null
    };
  };

  const B = function (Pad, I) {
    return Pad.buttons[I] || Rest;
  };

  // Some browsers expose the two halves separately; Chrome usually pairs them
  // itself as "Joy-Con L+R", which passes through untouched.
  const Merge = function (L, R) {
    return {
      id: "Joy-Con L+R (STANDARD GAMEPAD Vendor: 057e Product: 200e)",
      index: L.index,
      connected: true,
      timestamp: Math.max(L.timestamp, R.timestamp),
      mapping: "standard",
      axes: [L.axes[0] || 0, L.axes[1] || 0, R.axes[0] || 0, R.axes[1] || 0],
      buttons: [
        B(R, 0), B(R, 1), B(R, 2), B(R, 3),
        B(L, 4), B(R, 5), B(L, 6), B(R, 7),
        B(L, 8), B(R, 9), B(L, 10), B(R, 11),
        B(L, 12), B(L, 13), B(L, 14), B(L, 15),
        B(R, 16)
      ],
      vibrationActuator: L.vibrationActuator || R.vibrationActuator || null
    };
  };

  const Real = function () {
    const Pads = Array.from(Original()).filter(Boolean);
    const L = Pads.find(function (P) { return LeftID.test(P.id); });
    const R = Pads.find(function (P) { return RightID.test(P.id); });
    if (!L || !R) return Pads;
    return Pads.filter(function (P) { return P !== L && P !== R; }).concat([Merge(L, R)]);
  };

  // Virtual slot of a real pad is its own index plus one; slot 0 is the idle pad.
  const Slot = function (Pad) {
    return Real().some(function (P) { return P.index === Pad.index; }) ? Pad.index + 1 : -1;
  };

  const Last = {};
  const Trace = function (Pad, Index) {
    const Down = [];
    Pad.buttons.forEach(function (Button, I) { if (Button.pressed) Down.push(I); });
    const Key = Down.join(",");
    if (Last[Index] === Key) return;
    Last[Index] = Key;
    if (Down.length) console.log("[JoyCon] slot " + Index + " \"" + Pad.id + "\" pressed " + Key);
  };

  navigator.getGamepads = function () {
    const Pads = Real();
    if (!Pads.length) return [];
    const Out = [Idle];
    Pads.forEach(function (Pad) {
      Out[Pad.index + 1] = Moved(Pad, Pad.index + 1);
      Trace(Pad, Pad.index + 1);
    });
    for (let I = 0; I < Out.length; I++) if (!Out[I]) Out[I] = null;
    return Out;
  };

  let IdleShown = false;
  const Wrapped = new WeakMap();

  const Wrap = function (Type, Handler) {
    return function (Event) {
      const Pad = Event.gamepad;
      if (Type === "gamepadconnected") {
        const Index = Slot(Pad);
        if (Index < 0) return;
        if (!IdleShown) {
          IdleShown = true;
          Handler.call(window, { type: Type, gamepad: Idle });
        }
        Handler.call(window, { type: Type, gamepad: navigator.getGamepads()[Index] });
      } else {
        Handler.call(window, { type: Type, gamepad: Moved(Pad, Pad.index + 1) });
      }
    };
  };

  window.addEventListener = function (Type, Handler, Options) {
    if ((Type === "gamepadconnected" || Type === "gamepaddisconnected") && typeof Handler === "function") {
      if (!Wrapped.has(Handler)) Wrapped.set(Handler, Wrap(Type, Handler));
      return Listen(Type, Wrapped.get(Handler), Options);
    }
    return Listen(Type, Handler, Options);
  };

  window.removeEventListener = function (Type, Handler, Options) {
    return Unlisten(Type, (Handler && Wrapped.get(Handler)) || Handler, Options);
  };

  Listen("gamepadconnected", function (Event) {
    const Pad = Event.gamepad;
    console.log("[JoyCon] connected \"" + Pad.id + "\" buttons=" + Pad.buttons.length + " → P2 slot " + Slot(Pad));
  });
})();
