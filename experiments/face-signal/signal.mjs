export function createPacketClock() {
  let previous = 0;
  return now => {
    previous = Math.max(previous + 1, Math.floor(now));
    return previous;
  };
}

export function createSignalReader() {
  let previous = "missing";
  let previousTime = -Infinity;
  let since = 0;

  return (time, left, right) => {
    let signal = "missing";
    if (Number.isFinite(left) && Number.isFinite(right)) {
      signal = "neutral";
      // shortcut: fixed thresholds for measuring the signal, tune on labeled people before scoring games.
      if (Math.min(left, right) >= 0.5) {
        signal = "smile";
      } else if (Math.max(left, right) >= 0.5 && Math.abs(left - right) >= 0.25) {
        signal = left > right ? "left" : "right";
      }
    }

    if (signal !== previous || time - previousTime > 200 || time < previousTime) since = time;
    previous = signal;
    previousTime = time;
    if (signal === "missing" || signal === "neutral") return signal;
    return time - since >= 500 ? signal : "pending";
  };
}
