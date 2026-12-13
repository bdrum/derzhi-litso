/**
 * [UI-01 #94] Private UGC pack inventory presentation without raw HTML interpolation.
 */

export function describePack(x) {
  if (x.status !== "ready") {
    return (
      {
        queued: "Впереди " + x.ahead,
        processing: "Собираю",
        hidden: "Набор скрыт",
        failed: "Не удалось собрать",
        cancelled: "Отменено",
      }[x.status] ?? ""
    );
  }
  const sec = ms => (ms / 1000).toFixed(1).replace(".", ",") + " с";
  const lines = [sec(x.durationMs), "Клипов " + x.clipCount];
  if (x.job === "queued" || x.job === "processing") lines.push("Обновляется");
  if (x.error) lines.push("Проверь последнюю сборку");
  const s = x.stats;
  if (s) {
    lines.push("Сыграли " + s.players, "До конца " + s.winners);
    if (s.meanMs !== null) lines.push("В среднем " + sec(s.meanMs));
    if (s.leaders.length) lines.push("Чаще всего улыбались на № " + s.leaders.join(", "));
  }
  return lines.join(" · ");
}

export function actions(x) {
  // [UI-02 #95] State-driven owner action list (publish disabled during active rebuild).
  if (x.status === "hidden") return ["Удалить"];
  if (x.status !== "ready") return ["Открыть бота", "Удалить"];
  const list = ["Играть", "Переименовать", "Открыть бота", "Удалить"];
  if (!["queued", "processing"].includes(x.job)) list.splice(1, 0, "Вызов");
  return list;
}

// [UI-03 #96] Enable 'Вызов' button now that first-publish + blind share flow is wired.
export function listPacks(container, data, api, { showChallenge = true } = {}) {
  container.replaceChildren();
  const quota = document.createElement("p");
  quota.textContent =
    data.used + " / " + data.limit + (data.used >= data.limit ? " · Удали ненужный набор" : "");
  container.append(quota);
  for (const x of data.packs) {
    const card = document.createElement("article");
    card.className = "pack-card";
    card.dataset.id = x.id;
    const h = document.createElement("h3");
    const desc = document.createElement("p");
    h.textContent = x.title;
    desc.textContent = describePack(x);
    if (x.status === "ready") {
      const img = document.createElement("img");
      img.alt = "";
      img.src = new URL("assets/thumb.jpg", x.previewBaseUrl || api + "/packs/" + x.id + "/").href;
      card.append(img);
    }
    const bar = document.createElement("div");
    bar.className = "ep-list";
    for (const label of actions(x)) {
      if (label === "Вызов" && !showChallenge) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-ghost";
      btn.dataset.action = label;
      btn.dataset.id = x.id;
      btn.textContent = label;
      bar.append(btn);
    }
    card.append(h, desc, bar);
    container.append(card);
  }
}
