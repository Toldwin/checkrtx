/* ============================================================
   CheckRTX — surveillance de disponibilité RTX 5090 Founders Edition
   Interroge l'API NVIDIA (directement depuis le navigateur : les
   headers + empreinte TLS du navigateur suffisent à ne pas être
   bloqué par Akamai). Toutes les 20 s, on parcourt les pages du
   catalogue RTX 5090 ; la FE se repère à son prix (< seuil) — les
   cartes AIB sont toutes vendues bien au-dessus de 4000 €.
   ============================================================ */

"use strict";

const API_BASE = "https://api.nvidia.partners/edge/product/search";
const REQUEST_TIMEOUT_MS = 12000; // timeout par requête HTTP
const MAX_PAGES = 30;             // garde-fou de pagination

/* ---------- État global ---------- */
const state = {
  intervalMs: 20000,
  feThreshold: 4000,
  muted: localStorage.getItem("checkrtx.muted") === "1", // persisté entre les rechargements
  timerId: null,
  progressTimer: null,
  checkCount: 0,
  lastCheckAt: null,
  everAvailable: false,   // la FE a-t-elle déjà été vue disponible ? (pour l'alerte)
  availableNow: false,
  fetching: false,
};

/* ---------- DOM ---------- */
const $ = (id) => document.getElementById(id);
const els = {
  banner: $("statusBanner"),
  statusIcon: $("statusIcon"),
  statusTitle: $("statusTitle"),
  statusDetail: $("statusDetail"),
  nextCheckLabel: $("nextCheckLabel"),
  progressBar: $("progressBar"),
  lastCheck: $("lastCheck"),
  statProducts: $("statProducts"),
  statCheapest: $("statCheapest"),
  statFeCount: $("statFeCount"),
  statChecks: $("statChecks"),
  productsBody: $("productsBody"),
  logList: $("logList"),
  intervalInput: $("intervalInput"),
  thresholdInput: $("thresholdInput"),
  checkNowBtn: $("checkNowBtn"),
};

/* ---------- Utilitaires ---------- */

// "€8,999.99" | "1 949,00 €" | "1949.5" -> number (NaN si illisible)
function parsePrice(raw) {
  if (raw == null) return NaN;
  let s = String(raw).replace(/[\s\u00a0\u202f]/g, "").replace(/€|eur/gi, "");
  if (!/^\d/.test(s)) return NaN;
  const hasDot = s.includes("."), hasComma = s.includes(",");
  if (hasDot && hasComma) s = s.replace(/,/g, "");        // 8,999.99 -> 8999.99
  else if (hasComma) s = s.replace(",", ".");              // 1949,50 -> 1949.50
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : NaN;
}

function fmtPrice(n) {
  return new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(n);
}

function fmtTime(d) {
  return d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/* ---------- Disponibilité : la règle réelle du shop NVIDIA ----------
   Constat sur le terrain : productAvailable reste false partout, stock à 0,
   même sur des cartes achetables via nvidia.fr. La source de vérité est
   retailers[].isAvailable === true (chaque retailer porte un purchaseLink
   vers la page d'achat — LDLC, Materiel.net…). Une carte est disponible dès
   qu'au moins un vendeur l'affiche isAvailable. */
function retailerAvailable(r) {
  return r.isAvailable === true || (typeof r.stock === "number" && r.stock > 0);
}

function isPurchasable(p) {
  if (p.productAvailable === true) return true;
  const rets = Array.isArray(p.retailers) ? p.retailers : [];
  return rets.some(retailerAvailable);
}

// "https://www.ldlc.com" -> "ldlc.com" ; repli texte brut si ce n'est pas une URL
function retailerLabel(raw) {
  const s = String(raw || "").trim();
  try {
    return new URL(s).hostname.replace(/^www\./, "");
  } catch (_) {
    return s.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/.*$/, "") || "?";
  }
}

function escHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/* ---------- Journal ---------- */
const MAX_LOG = 100;
function addLog(kind, message) {
  const li = document.createElement("li");
  li.className = kind; // ok | err | info
  li.innerHTML = `<span class="ts">${fmtTime(new Date())}</span><span class="msg"></span>`;
  li.querySelector(".msg").textContent = message;
  els.logList.prepend(li);
  while (els.logList.children.length > MAX_LOG) els.logList.lastChild.remove();
}

/* ---------- Son : bip par seconde quand la FE est dispo + bouton mute ---------- */
let audioCtx = null;
function getAudioCtx() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return audioCtx;
}

// Chrome : sans geste utilisateur, l'AudioContext reste "suspended"
// et les bips partiraient dans le vide. On débloque à la première
// interaction (clic / touche), et on resume aussi au moment du bip.
["pointerdown", "keydown"].forEach((evt) =>
  window.addEventListener(evt, () => { if (audioCtx && audioCtx.state === "suspended") audioCtx.resume(); }, { once: false })
);

function beep(volume = 0.2) {
  try {
    const ctx = getAudioCtx();
    if (ctx.state === "suspended") ctx.resume(); // no-op si déjà running
    [0, 0.25, 0.5].forEach((delay, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination);
      osc.frequency.value = 880 + i * 220;
      gain.gain.setValueAtTime(0.001, ctx.currentTime + delay);
      gain.gain.exponentialRampToValueAtTime(volume, ctx.currentTime + delay + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + delay + 0.2);
      osc.start(ctx.currentTime + delay);
      osc.stop(ctx.currentTime + delay + 0.25);
    });
  } catch (_) { /* audio bloqué : tant pis */ }
}

/* --- Alarme continue : un bip par seconde tant que la FE est disponible --- */
let alarmTimer = null;

function startAlarm() {
  if (alarmTimer) return;             // déjà en marche
  beep();                              // bip immédiat de confirmation
  alarmTimer = setInterval(() => beep(), 1000);
}

function stopAlarm() {
  clearInterval(alarmTimer);
  alarmTimer = null;
}

// Réconcilie alarme ↔ état FE/mute (appelé à chaque check et sur toggle mute)
function syncAlarm(feAvailable) {
  if (feAvailable && !state.muted) startAlarm();
  else stopAlarm();
}

/* --- Bouton mute --- */
const soundBtn = document.createElement("button");
soundBtn.id = "muteBtn";

function renderMuteBtn() {
  soundBtn.textContent = state.muted ? "🔇 Son : muet" : "🔊 Son : activé";
  soundBtn.title = state.muted
    ? "Cliquer pour réactiver la sonnerie (bip/s quand la FE est dispo)"
    : "Cliquer pour couper la sonnerie";
}

soundBtn.addEventListener("click", () => {
  state.muted = !state.muted;
  localStorage.setItem("checkrtx.muted", state.muted ? "1" : "0");
  renderMuteBtn();
  if (state.muted) { stopAlarm(); addLog("info", "🔇 Son coupé."); }
  else { beep(0.25); syncAlarm(state.availableNow); addLog("info", "🔊 Son activé — un bip par seconde quand la FE est disponible."); }
});

renderMuteBtn();
document.querySelector(".controls").appendChild(soundBtn);

/* ---------- Appel API (avec timeout) ---------- */
async function fetchPage(page) {
  const params = new URLSearchParams({
    page: String(page),
    limit: "12",
    locale: "fr-fr",
    category: "GPU",
    sorting: "fp",
    gpu: "RTX 5090",
  });
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}?${params}`, {
      signal: ctrl.signal,
      headers: { Accept: "application/json" }, // le reste des headers vient du navigateur
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function fetchAllProducts() {
  const products = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const json = await fetchPage(page);
    const details = (json.searchedProducts && json.searchedProducts.productDetails) || [];
    for (const p of details) products.push(p);
    if (!details.length) break; // plus de pages
  }
  return products;
}

/* ---------- Rendu du tableau ---------- */
function renderProducts(products) {
  const sorted = [...products].sort((a, b) => parsePrice(a.productPrice) - parsePrice(b.productPrice));
  els.productsBody.innerHTML = "";
  for (const p of sorted) {
    const price = parsePrice(p.productPrice);
    const isFe = Number.isFinite(price) && price < state.feThreshold;
    const retailers = Array.isArray(p.retailers) ? p.retailers : [];
    const availRets = retailers.filter(retailerAvailable);

    // Nom du produit -> lien vers la fiche NVIDIA (marketplace.nvidia.com),
    // comme les URL que l'on suit à la main sur le shop.
    const name = escHtml(p.displayName || p.productTitle || "?");
    const nameCell = p.internalLink
      ? `<a class="product-link" href="${escHtml(p.internalLink)}" target="_blank" rel="noopener" title="Ouvrir la fiche NVIDIA">${name}</a>`
      : name;

    // Vendeurs disponibles -> liens d'achat avec leur prix
    const vendorHtml = availRets.length
      ? availRets.map((r) => {
          const label = escHtml(retailerLabel(r.retailerName));
          const sale = parsePrice(r.salePrice);
          const suffix = Number.isFinite(sale) ? ` · ${fmtPrice(sale)}` : "";
          const href = r.purchaseLink || r.directPurchaseLink;
          return href
            ? `<a href="${escHtml(href)}" target="_blank" rel="noopener">${label}${suffix}</a>`
            : `${label}${suffix}`;
        }).join(" ")
      : '<span class="muted">—</span>';

    const tr = document.createElement("tr");
    if (isFe) tr.className = "fe-row";
    tr.innerHTML = `
      <td>${nameCell}</td>
      <td class="muted">${escHtml(p.productSKU || "")}</td>
      <td>${Number.isFinite(price) ? fmtPrice(price) : "—"}</td>
      <td>${isPurchasable(p)
        ? '<span class="badge ok">disponible</span>'
        : '<span class="badge ko">épuisé</span>'}</td>
      <td class="vendors">${vendorHtml}</td>`;
    els.productsBody.appendChild(tr);
  }
}

/* ---------- Boucle principale ---------- */
async function runCheck() {
  if (state.fetching) return;
  state.fetching = true;
  const startedAt = Date.now();
  let status, detail, kind;
  try {
    const products = await fetchAllProducts();

    state.checkCount++;
    state.lastCheckAt = new Date();

    // --- Détection FE : flag isFounderEdition et/ou prix < seuil ---
    const feCandidates = products.filter((p) => {
      const price = parsePrice(p.productPrice);
      return p.isFounderEdition === true || (Number.isFinite(price) && price < state.feThreshold);
    });
    // Une FE est disponible si l'un de ses vendeurs l'affiche isAvailable.
    const feAvailable = feCandidates.some(isPurchasable);

    // --- Stats ---
    const prices = products.map((p) => parsePrice(p.productPrice)).filter(Number.isFinite);
    els.statProducts.textContent = String(products.length);
    els.statCheapest.textContent = prices.length ? fmtPrice(Math.min(...prices)) : "—";
    els.statFeCount.textContent = String(feCandidates.length);
    els.statChecks.textContent = String(state.checkCount);

    renderProducts(products);

    // --- Bandeau de statut ---
    if (feAvailable) {
      kind = "available";
      status = "🚨 RTX 5090 Founders Edition DISPONIBLE !";
      const cheapestFe = feCandidates.reduce((m, p) => Math.min(m, parsePrice(p.productPrice)), Infinity);
      detail = `Prix : ${fmtPrice(cheapestFe)} — achète vite !`;
    } else if (feCandidates.length > 0) {
      kind = "waiting";
      status = "👀 Founders Edition détectée au catalogue…";
      detail = `${feCandidates.length} produit(s) sous ${fmtPrice(state.feThreshold)} mais hors stock pour l'instant.`;
    } else {
      kind = "waiting";
      status = "Surveillance active — FE introuvable (épuisée ou absente du catalogue)";
      detail = `${products.length} produits RTX 5090 listés, tous au-dessus de ${fmtPrice(state.feThreshold)}.`;
    }

    // --- Changement d'état : alerte sonore + titre ---
    const wasAvailable = state.availableNow;
    if (feAvailable && !wasAvailable) addLog("ok", "✅ PASSAGE EN DISPONIBLE — RTX 5090 FE en stock !");
    else if (!feAvailable && wasAvailable) addLog("info", "⬇️ Retour à l'épuisement de la FE.");
    else addLog("ok", `Vérification #${state.checkCount} — ${products.length} produits, ${feCandidates.length} candidat(s) FE.`);

    // Sonnerie : un bip par seconde tant que la FE est dispo.
    // Réconciliation à chaque check (et sur le toggle mute) ; en cas d'erreur
    // réseau on ne coupe pas l'alarme en cours — elle sera réconciliée au
    // prochain check réussi.
    state.availableNow = feAvailable;
    syncAlarm(feAvailable);
    document.title = feAvailable ? "✅ RTX 5090 FE DISPONIBLE !" : "⏳ CheckRTX — surveillance…";
  } catch (e) {
    kind = "error";
    status = "Erreur lors de la vérification";
    detail = `${e && e.name === "AbortError" ? "Timeout (" + REQUEST_TIMEOUT_MS + " ms)" : String(e && e.message || e)} — nouvelle tentative dans ${Math.round(state.intervalMs / 1000)} s.`;
    addLog("err", `Échec de la vérification : ${detail}`);
  }

  els.banner.className = "banner " + kind;
  els.statusIcon.textContent = kind === "available" ? "🚨" : kind === "error" ? "⚠️" : "⏳";
  els.statusTitle.textContent = status;
  els.statusDetail.textContent = detail;
  if (state.lastCheckAt) {
    els.lastCheck.textContent = `Dernière vérification : ${fmtTime(state.lastCheckAt)} (${Date.now() - startedAt} ms)`;
  }
  state.fetching = false;

  scheduleNext();
}

/* ---------- Compte à rebours ---------- */
function scheduleNext() {
  const seconds = Math.round(state.intervalMs / 1000);
  let remaining = seconds;
  els.progressBar.style.transition = "none";
  els.progressBar.style.width = "0%";
  // force reflow puis animation linéaire
  void els.progressBar.offsetWidth;
  els.progressBar.style.transition = `width ${state.intervalMs}ms linear`;
  els.progressBar.style.width = "100%";

  clearInterval(state.progressTimer);
  const tick = () => {
    els.nextCheckLabel.textContent = `Prochaine vérification dans ${remaining} s…`;
    remaining--;
  };
  tick();
  state.progressTimer = setInterval(() => {
    if (remaining > -1) tick();
  }, 1000);

  clearTimeout(state.timerId);
  state.timerId = setTimeout(runCheck, state.intervalMs);
}

/* ---------- Réglages utilisateur ---------- */
els.intervalInput.addEventListener("change", () => {
  const v = Math.max(5, Number(els.intervalInput.value) || 20);
  state.intervalMs = v * 1000;
  addLog("info", `Intervalle réglé sur ${v} s.`);
  scheduleNext();
});
els.thresholdInput.addEventListener("change", () => {
  const v = Math.max(100, Number(els.thresholdInput.value) || 4000);
  state.feThreshold = v;
  addLog("info", `Seuil FE réglé sur ${v} €.`);
});
els.checkNowBtn.addEventListener("click", runCheck);

/* ---------- Démarrage ---------- */
addLog("info", "Démarrage de la surveillance RTX 5090 FE (toutes les 20 s).");
runCheck();