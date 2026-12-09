const JoyCon = (function () {
  const LeftID = /joy-con l/i;
  const RightID = /joy-con r/i;
  const Rest = { pressed: false, touched: false, value: 0 };

  const B = function (Pad, I) {
    return Pad.buttons[I] || Rest;
  };

  // SDL hands out player slots in connect order and P1 takes the first one.
  // The lower slot gets an inert pad so P1 stays on keyboard and mouse,
  // and the merged pair lands in the next slot for P2.
  const Idle = function (Pad) {
    return {
      id: Pad.id,
      index: Pad.index,
      connected: true,
      timestamp: 0,
      mapping: "standard",
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 17 }, function () { return Rest; }),
      hapticActuators: [],
      vibrationActuator: null
    };
  };

  const Merge = function (L, R, Index) {
    return {
      id: "Joy-Con L+R (Vendor: 057e Product: 2008)",
      index: Index,
      connected: true,
      timestamp: Math.max(L.timestamp, R.timestamp),
      mapping: "standard",
      axes: [L.axes[0] || 0, L.axes[1] || 0, R.axes[0] || 0, R.axes[1] || 0],
      buttons: [
        B(R, 0), B(R, 1), B(R, 2), B(R, 3),
        B(L, 4), B(R, 5),
        B(L, 6), B(R, 7),
        B(L, 8), B(R, 9),
        B(L, 10), B(R, 11),
        B(L, 12), B(L, 13), B(L, 14), B(L, 15),
        B(R, 16)
      ],
      hapticActuators: [],
      vibrationActuator: null
    };
  };

  const Last = {};
  const Trace = function (Pad) {
    const Down = [];
    Pad.buttons.forEach(function (Button, I) { if (Button.pressed) Down.push(I); });
    const Key = Down.join(",");
    if (Last[Pad.index] === Key) return;
    Last[Pad.index] = Key;
    if (Down.length) console.log("[JoyCon] " + Pad.id + " #" + Pad.index + " mapping=" + Pad.mapping + " pressed " + Key);
  };

  const Original = navigator.getGamepads.bind(navigator);

  navigator.getGamepads = function () {
    const All = Array.from(Original());
    const L = All.find(function (P) { return P && LeftID.test(P.id); });
    const R = All.find(function (P) { return P && RightID.test(P.id); });
    if (L) Trace(L);
    if (R) Trace(R);
    if (!L || !R) return All;
    const Low = Math.min(L.index, R.index);
    const High = Math.max(L.index, R.index);
    const Out = All.slice();
    Out[Low] = Idle(All[Low]);
    Out[High] = Merge(L, R, High);
    return Out;
  };
})();
