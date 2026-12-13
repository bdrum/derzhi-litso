/**
 * Telegram Mini App share-card renderer & stateless photo-sharing client.
 *
 * Renders a Telegram Native Dark result card (720x900 JPEG) strictly in transient RAM
 * from the in-memory reaction snapshot, and submits it ONLY upon explicit user action.
 */

const TELEGRAM_SDK_URL = "https://telegram.org/js/telegram-web-app.js";

export function isTelegramHost(win = globalThis.window) {
  if (!win) return false;
  if (win.Telegram?.WebApp) return true;
  if (win.TelegramWebviewProxy?.postEvent) return true;
  if (win.external?.notify) return true;
  const loc = `${win.location?.search ?? ""}${win.location?.hash ?? ""}`;
  if (/tgWebApp/i.test(loc)) return true;
  const ref = win.document?.referrer ?? "";
  return ref.includes("telegram.org");
}

/**
 * Load official telegram-web-app.js ONLY when running inside a real Telegram host
 * (never makes external network requests during local/offline E2E or ordinary browser visits).
 */
export function ensureTelegramWebApp(win = globalThis.window, { timeoutMs = 2500 } = {}) {
  if (!win || !win.document) return Promise.resolve(null);
  if (win.Telegram?.WebApp) return Promise.resolve(win.Telegram.WebApp);
  if (!isTelegramHost(win)) return Promise.resolve(null);

  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(win.Telegram?.WebApp ?? null);
    };
    const timer = setTimeout(finish, timeoutMs);
    const existing = win.document.querySelector(`script[src="${TELEGRAM_SDK_URL}"]`);
    if (existing) {
      existing.addEventListener("load", finish, { once: true });
      existing.addEventListener("error", finish, { once: true });
      return;
    }
    const script = win.document.createElement("script");
    script.src = TELEGRAM_SDK_URL;
    script.async = true;
    script.addEventListener("load", finish, { once: true });
    script.addEventListener("error", finish, { once: true });
    (win.document.head ?? win.document.documentElement).appendChild(script);
  });
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function fitText(ctx, text, maxWidth) {
  const str = String(text ?? "").trim();
  if (ctx.measureText(str).width <= maxWidth) return str;
  let out = str;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

/**
 * Render a 720x900 JPEG result card strictly in transient RAM and return a data URL.
 */
export function renderShareCard({
  snapshotCanvas = null,
  scoreText = "0,0 с",
  modeText = "Смешок",
  episodeTitle = "Держи лицо",
  isWin = false,
  botHandle = "@try_to_not_laugh_bot",
  doc = globalThis.document,
}) {
  if (!doc?.createElement) {
    throw new Error("canvas_unavailable");
  }
  const W = 720;
  const H = 900;
  const canvas = doc.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_2d_unavailable");

  // Background (Telegram Native Dark + top sky glow)
  ctx.fillStyle = "#11141a";
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(W / 2, 40, 20, W / 2, 120, 480);
  glow.addColorStop(0, isWin ? "rgba(50, 213, 131, 0.22)" : "rgba(42, 171, 238, 0.24)");
  glow.addColorStop(1, "rgba(17, 20, 26, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);

  // Main card panel
  drawRoundedRect(ctx, 36, 36, W - 72, H - 72, 34);
  ctx.fillStyle = "#1a2029";
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.11)";
  ctx.stroke();

  // Top outcome pill
  const chipText = `${isWin ? "ПОБЕДА" : "УЛЫБКА ПОЙМАНА"} · ${modeText.toUpperCase()}`;
  ctx.font = '800 21px "SF Pro Display", Inter, -apple-system, Roboto, sans-serif';
  const chipW = Math.min(W - 140, ctx.measureText(chipText).width + 48);
  const chipX = (W - chipW) / 2;
  drawRoundedRect(ctx, chipX, 74, chipW, 44, 22);
  ctx.fillStyle = isWin ? "rgba(50, 213, 131, 0.16)" : "rgba(255, 90, 95, 0.18)";
  ctx.fill();
  ctx.strokeStyle = isWin ? "rgba(50, 213, 131, 0.45)" : "rgba(255, 90, 95, 0.45)";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.fillStyle = isWin ? "#32d583" : "#ff8a8e";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(chipText, W / 2, 97);

  // Giant score
  ctx.font = '900 94px "SF Mono", ui-monospace, Menlo, Consolas, monospace';
  ctx.fillStyle = "#f2f6fa";
  ctx.fillText(scoreText, W / 2, 184);

  // Episode subtitle
  ctx.font = '600 25px "SF Pro Display", Inter, -apple-system, Roboto, sans-serif';
  ctx.fillStyle = "#8e9cab";
  ctx.fillText(fitText(ctx, `«${episodeTitle}»`, W - 130), W / 2, 246);

  // Snapshot Polaroid frame
  const photoX = 76;
  const photoY = 286;
  const photoW = W - 152;
  const photoH = 426;

  drawRoundedRect(ctx, photoX, photoY, photoW, photoH, 24);
  ctx.fillStyle = "#0e1218";
  ctx.fill();

  if (snapshotCanvas && snapshotCanvas.width > 0 && snapshotCanvas.height > 0) {
    ctx.save();
    drawRoundedRect(ctx, photoX, photoY, photoW, photoH, 24);
    ctx.clip();
    // Cover-crop cleanly so there are no ugly black bars around the face photo.
    const srcW = snapshotCanvas.width;
    const srcH = snapshotCanvas.height;
    const scale = Math.max(photoW / srcW, photoH / srcH);
    const drawW = srcW * scale;
    const drawH = srcH * scale;
    const drawX = photoX + (photoW - drawW) / 2;
    const drawY = photoY + (photoH - drawH) / 2;
    ctx.drawImage(snapshotCanvas, drawX, drawY, drawW, drawH);

    // Subtle timestamp badge on bottom-left of photo
    const stamp = `${scoreText} · СТОП-КАДР`;
    ctx.font = '800 18px "SF Mono", ui-monospace, Menlo, monospace';
    const stampW = ctx.measureText(stamp).width + 26;
    drawRoundedRect(ctx, photoX + 18, photoY + photoH - 52, stampW, 34, 10);
    ctx.fillStyle = "rgba(11, 14, 19, 0.82)";
    ctx.fill();
    ctx.fillStyle = "#68c9fa";
    ctx.textAlign = "left";
    ctx.fillText(stamp, photoX + 31, photoY + photoH - 34);
    ctx.restore();
  } else {
    // Clean trophy / 60s emblem when winning without a bust snapshot
    ctx.save();
    ctx.strokeStyle = isWin ? "#32d583" : "#2aabee";
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(W / 2, photoY + photoH / 2 - 18, 92, 0, Math.PI * 2);
    ctx.stroke();
    ctx.font = '900 58px "SF Mono", ui-monospace, Menlo, monospace';
    ctx.fillStyle = isWin ? "#32d583" : "#68c9fa";
    ctx.textAlign = "center";
    ctx.fillText(scoreText.replace(" с", ""), W / 2, photoY + photoH / 2 - 14);
    ctx.font = '700 24px "SF Pro Display", Inter, -apple-system, Roboto, sans-serif';
    ctx.fillStyle = "#8e9cab";
    ctx.fillText(isWin ? "Ни одной улыбки до финала!" : "Держи лицо", W / 2, photoY + photoH / 2 + 126);
    ctx.restore();
  }

  // Subtle border over photo
  drawRoundedRect(ctx, photoX, photoY, photoW, photoH, 24);
  ctx.lineWidth = 2;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.14)";
  ctx.stroke();

  // Footer CTA & bot handle
  ctx.textAlign = "center";
  ctx.font = '750 28px "SF Pro Display", Inter, -apple-system, Roboto, sans-serif';
  ctx.fillStyle = "#f2f6fa";
  ctx.fillText(isWin ? "Сможешь повторить?" : "Сможешь продержаться дольше?", W / 2, 766);

  ctx.font = '600 21px "SF Mono", ui-monospace, Menlo, monospace';
  ctx.fillStyle = "#68c9fa";
  ctx.fillText(`Держи лицо · ${botHandle}`, W / 2, 812);

  const dataUrl = canvas.toDataURL("image/jpeg", 0.88);
  // Immediately release transient canvas RAM.
  canvas.width = 0;
  canvas.height = 0;
  return dataUrl;
}

export function ensureWriteAccess(webApp) {
  if (!webApp || typeof webApp.requestWriteAccess !== "function") {
    return Promise.resolve(true);
  }
  return new Promise(resolve => {
    let done = false;
    const finish = allowed => {
      if (done) return;
      done = true;
      resolve(Boolean(allowed));
    };
    try {
      webApp.requestWriteAccess(allowed => finish(allowed));
      setTimeout(() => finish(true), 8000);
    } catch {
      finish(true);
    }
  });
}

export function sharePreparedMessage(webApp, preparedMessageId) {
  if (!webApp || typeof webApp.shareMessage !== "function" || !preparedMessageId) {
    return Promise.resolve({ supported: false, sent: false });
  }
  return new Promise(resolve => {
    let done = false;
    const finish = payload => {
      if (done) return;
      done = true;
      resolve(payload);
    };
    try {
      webApp.shareMessage(preparedMessageId, sent => finish({ supported: true, sent: Boolean(sent) }));
    } catch (err) {
      // [UI-03 #96] Distinguish shareMessage launch failure from explicit user cancellation.
      finish({ supported: true, sent: false, failed: true, error: err?.message ?? "share_error" });
    }
  });
}

export async function submitPhotoShare({
  apiUrl,
  initData,
  mode,
  token,
  episodeTitle,
  imageDataUrl,
  fetchImpl = globalThis.fetch,
}) {
  if (!apiUrl || !initData) {
    return { ok: false, error: "unavailable" };
  }
  const res = await fetchImpl(apiUrl, {
    method: "POST",
    mode: "cors",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ initData, mode, token, episodeTitle, imageDataUrl }),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, error: `http_${res.status}` };
  }
  if (!res.ok || !data?.ok) {
    return {
      ok: false,
      status: res.status,
      error: data?.error ?? `http_${res.status}`,
      message: data?.message ?? "Не удалось отправить карточку.",
    };
  }
  return data;
}
