const JoyCon = (function () {
  const LeftID = /joy-con l/i;
  const RightID = /joy-con r/i;

  // Chrome's standard gamepad mapping for Joy-Con L (bluetooth, individual):
  //   axes 0,1  = left stick X/Y
  //   btn  4    = L shoulder
  //   btn  6    = ZL trigger
  //   btn  8    = − (minus / select)
  //   btn  10   = L3 (stick click)
  //   btns 12-15 = D-pad up/down/left/right (the arrow cluster)
  //
  // Chrome's standard mapping for Joy-Con R (individual):
  //   axes 0,1  = right stick X/Y  →  merged axes 2,3
  //   btn  0    = B (south), 1 = A (east), 2 = Y (west), 3 = X (north)
  //   btn  5    = R shoulder
  //   btn  7    = ZR trigger
  //   btn  9    = + (plus / start)
  //   btn  11   = R3 (stick click)

  const B = function (Pad, I) {
    return (Pad && Pad.buttons[I]) || { pressed: false, touched: false, value: 0 };
  };

  const Merge = function (L, R) {
    return {
      id: "Joy-Con L+R",
      index: L.index,
      connected: true,
      timestamp: Math.max(L.timestamp, R.timestamp),
      mapping: "standard",
      axes: [
        (L.axes[0] || 0),  // left stick X
        (L.axes[1] || 0),  // left stick Y
        (R.axes[0] || 0),  // right stick X
        (R.axes[1] || 0),  // right stick Y
      ],
      buttons: [
        B(R,  0), B(R,  1), B(R,  2), B(R,  3),  //  0-3:  B/A/Y/X face buttons (from Joy-R)
        B(L,  4), B(R,  5),                        //  4-5:  L / R shoulder
        B(L,  6), B(R,  7),                        //  6-7:  ZL / ZR trigger
        B(L,  8), B(R,  9),                        //  8-9:  − (select) / + (start)
        B(L, 10), B(R, 11),                        // 10-11: L3 / R3
        B(L, 12), B(L, 13), B(L, 14), B(L, 15),   // 12-15: D-pad (from Joy-L arrow cluster)
      ],
      hapticActuators: [],
      vibrationActuator: null,
    };
  };

  const Original = navigator.getGamepads.bind(navigator);

  navigator.getGamepads = function () {
    const All = Array.from(Original());
    const L = All.find(function (P) { return P && LeftID.test(P.id); });
    const R = All.find(function (P) { return P && RightID.test(P.id); });
    if (!L || !R) return Original();
    const Out = All.slice();
    Out[L.index] = null;         // hide L — game tracks R's index for P2
    Out[R.index] = Merge(L, R); // merged controller lives at R's slot
    return Out;
  };
})();
