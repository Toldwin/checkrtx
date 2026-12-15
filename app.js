/* ============================================================
   CheckRTX — surveillance de disponibilité RTX 5090 & 5080 Founders Edition
   Interroge l'API NVIDIA (directement depuis le navigateur : les
   headers + empreinte TLS du navigateur suffisent à ne pas être
   bloqué par Akamai). Toutes les 20 s, on parcourt les pages du
   catalogue des deux GPU ; la FE se repère à son prix (< seuil) —
   les cartes AIB sont toutes vendues bien au-dessus (4000 € pour
   la 5090, 1500 € pour la 5080). Les onglets de la page choisissent
   le catalogue affiché ; l'alarme couvre les deux.
   ============================================================ */

"use strict";

const API_BASE = "https://api.nvidia.partners/edge/product/search";
const REQUEST_TIMEOUT_MS = 12000; // timeout par requête HTTP
const MAX_PAGES = 30;             // garde-fou de pagination

/* ---------- Cibles surveillées (un onglet par GPU) ---------- */
const GPU_TARGETS = [
  { id: "rtx5090", gpu: "RTX 5090", label: "RTX 5090 FE", defaultThreshold: 4000 },
  { id: "rtx5080", gpu: "RTX 5080", label: "RTX 5080 FE", defaultThreshold: 1500 },
];

/* ---------- État global ---------- */
const initialTab = (() => {
  const saved = localStorage.getItem("checkrtx.tab");
  return GPU_TARGETS.some((t) => t.id === saved) ? saved : "rtx5090";
})();

const state = {
  intervalMs: 20000,
  activeGpu: initialTab, // onglet affiché (persisté) ; l'alarme couvre les deux
  muted: localStorage.getItem("checkrtx.muted") === "1", // persisté entre les rechargements
  timerId: null,
  progressTimer: null,
  checkCount: 0,
  lastCheckAt: null,
  fetching: false,
  changes: [], // historique des changements du catalogue (restauré au démarrage)
  /* Un état par cible : seuil (éditable), derniers produits, candidats FE, dispo */
  gpus: Object.fromEntries(GPU_TARGETS.map((t) => [t.id, {
    threshold: t.defaultThreshold,
    products: [],
    feCandidates: [],
    availableNow: false,
    fetchedAt: null,
  }])),
};

const activeTarget = () => GPU_TARGETS.find((t) => t.id === state.activeGpu);
const gState = (id) => state.gpus[id];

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
  catalogTitle: $("catalogTitle"),
  productsBody: $("productsBody"),
  feAlert: $("feAlert"),
  feAlertBody: $("feAlertBody"),
  feAlertClose: $("feAlertClose"),
  simBtn: $("simBtn"),
  logList: $("logList"),
  changeList: $("changeList"),
  clearChangesBtn: $("clearChangesBtn"),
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

/* ---------- Changements du catalogue : ajouts / suppressions / prix ----------
   Chaque cycle compare le relevé au snapshot précédent de la cible (clé = lien
   interne produit, sinon SKU). Seuls les VRAIS changements sont journalisés —
   un simple refresh ne génère rien. L'historique est persisté en localStorage :
   il survit aux rechargements ; un snapshot par GPU permet de comparer avec le
   dernier relevé connu, même après fermeture de la page. Les cartes simulées
   (bouton de test) sont exclues de l'historique. */
const MAX_CHANGES = 200;

function productKey(p) {
  if (p.internalLink) return "u:" + String(p.internalLink).split("?")[0];
  if (p.productSKU) return "s:" + String(p.productSKU).trim();
  return "n:" + String(p.displayName || p.productTitle || "?").trim().toLowerCase();
}

function productName(p) {
  return p.displayName || p.productTitle || ("SKU " + (p.productSKU || "?"));
}

const CHANGE_META = {
  add: { icon: "➕", label: "Ajout" },
  remove: { icon: "➖", label: "Suppression" },
  price: { icon: "💰", label: "Prix" },
};

function changeMsg(c) {
  const m = CHANGE_META[c.kind] || { icon: "•", label: "Changement" };
  const head = `${m.icon} ${m.label} (${c.gpu})`;
  if (c.kind === "price") {
    return `${head} — <strong>${escHtml(c.name)}</strong> · ${fmtPrice(c.from)} → ${fmtPrice(c.to)}`;
  }
  const price = Number.isFinite(c.price) ? ` (${fmtPrice(c.price)})` : "";
  return `${head} — <strong>${escHtml(c.name)}</strong>${price}`;
}

function changeLi(c) {
  const li = document.createElement("li");
  li.className = "chg chg-" + c.kind;
  li.innerHTML = `<span class="ts">${fmtTime(new Date(c.ts))}</span><span class="msg"></span>`;
  li.querySelector(".msg").innerHTML = changeMsg(c);
  return li;
}

function renderChangesList() {
  els.changeList.innerHTML = "";
  if (!state.changes.length) {
    const li = document.createElement("li");
    li.className = "chg placeholder";
    li.innerHTML = '<span class="ts"></span><span class="msg">Aucun changement enregistré pour l\'instant — les ajouts, suppressions et changements de prix du catalogue s\'afficheront ici (historique conservé entre les rechargements).</span>';
    els.changeList.appendChild(li);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const c of state.changes) frag.appendChild(changeLi(c));
  els.changeList.appendChild(frag);
}

function recordChange(target, kind, extra) {
  const entry = Object.assign({ ts: Date.now(), gpu: target.gpu, kind }, extra);
  state.changes.unshift(entry);
  if (state.changes.length > MAX_CHANGES) state.changes.length = MAX_CHANGES;
  localStorage.setItem("checkrtx.changes", JSON.stringify(state.changes));

  const placeholder = els.changeList.firstElementChild;
  if (placeholder && placeholder.classList.contains("placeholder")) placeholder.remove();
  els.changeList.prepend(changeLi(entry));
}

function persistSnapshots() {
  const out = {};
  for (const t of GPU_TARGETS) {
    const g = gState(t.id);
    if (g.snapshot) out[t.id] = g.snapshot;
  }
  localStorage.setItem("checkrtx.snapshots", JSON.stringify(out));
}

/* Comparaison au snapshot précédent : enregistre les ajouts, suppressions et
   changements de prix, puis remplace le snapshot par le relevé courant. */
function diffCatalog(target) {
  const g = gState(target.id);
  const prev = g.snapshot;
  const next = {};
  for (const p of g.products) {
    if (p.__sim) continue; // carte de simulation : exclue de l'historique
    next[productKey(p)] = { name: productName(p), price: parsePrice(p.productPrice) };
  }

  if (!prev) {
    addLog("info", `📌 Référence ${target.gpu} établie (${Object.keys(next).length} produits suivis).`);
  } else {
    for (const [key, cur] of Object.entries(next)) {
      const old = prev[key];
      if (!old) recordChange(target, "add", { name: cur.name, price: cur.price });
      else if (Number.isFinite(old.price) && Number.isFinite(cur.price)
        && Math.abs(old.price - cur.price) > 0.001) {
        recordChange(target, "price", { name: cur.name, from: old.price, to: cur.price });
      }
    }
    for (const [key, old] of Object.entries(prev)) {
      if (!next[key]) recordChange(target, "remove", { name: old.name });
    }
  }

  g.snapshot = next;
  persistSnapshots();
}

els.clearChangesBtn.addEventListener("click", () => {
  state.changes = [];
  localStorage.removeItem("checkrtx.changes");
  renderChangesList();
});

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

// Réconcilie alarme ↔ état FE/mute (appelé à chaque check et sur toggle mute).
// Les changements d'état sont journalisés pour que l'on voie toujours si
// l'alarme tourne ou a été étouffée par le mute.
function syncAlarm(feAvailable) {
  const wasRunning = !!alarmTimer;
  if (feAvailable && !state.muted) startAlarm();
  else stopAlarm();
  if (!!alarmTimer !== wasRunning) {
    addLog("info", alarmTimer
      ? "🔊 Alarme : un bip par seconde tant qu'une FE est disponible."
      : "🔇 Alarme coupée.");
  }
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
  else {
    beep(0.25);
    const anyAvailable = GPU_TARGETS.some((t) => gState(t.id).availableNow);
    syncAlarm(anyAvailable);
    addLog("info", "🔊 Son activé — un bip par seconde quand une FE est disponible.");
  }
});

renderMuteBtn();
document.querySelector(".controls").appendChild(soundBtn);

/* --- Onglets de GPU (RTX 5090 / RTX 5080) --- */
const tabButtons = Array.from(document.querySelectorAll("#gpuTabs button[data-gpu]"));

function renderGpuTabs() {
  for (const btn of tabButtons) {
    const on = btn.dataset.gpu === state.activeGpu;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  }
}

function setActiveGpu(id) {
  if (!gState(id)) return;
  state.activeGpu = id;
  localStorage.setItem("checkrtx.tab", id);
  // Le champ « Seuil FE » édite le seuil de l'onglet affiché.
  els.thresholdInput.value = String(gState(id).threshold);
  renderGpuTabs();
  renderActive();
}

tabButtons.forEach((btn) => btn.addEventListener("click", () => setActiveGpu(btn.dataset.gpu)));

/* ---------- Popup d'alerte FE : gros carte rouge clignotante ----------
   Apparait au passage « FE en stock » (transition false → true, y compris
   au premier relevé). Elle clignote jusqu'à fermeture ; la fermer coupe
   l'alarme sonore (mute persisté — le bouton Son peut la réactiver). */
let prevAnyAvailable = false;

function showFeAlert() {
  const lines = GPU_TARGETS.filter((t) => gState(t.id).availableNow).map((t) => {
    const g = gState(t.id);
    const avail = g.feCandidates.filter(isPurchasable);
    const cheapest = avail.reduce((m, p) => Math.min(m, parsePrice(p.productPrice)), Infinity);

    // Premier lien d'achat trouvé parmi les vendeurs disponibles des FE.
    let buyLink = null;
    for (const p of avail) {
      for (const r of Array.isArray(p.retailers) ? p.retailers : []) {
        const href = retailerAvailable(r) ? (r.purchaseLink || r.directPurchaseLink) : null;
        if (href) {
          buyLink = `<a href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(retailerLabel(r.retailerName))}</a>`;
          break;
        }
      }
      if (buyLink) break;
    }

    return `<p>⭐ <strong>${t.label}</strong>` +
      (Number.isFinite(cheapest) ? ` — dès ${fmtPrice(cheapest)}` : "") +
      (buyLink ? ` · acheter chez ${buyLink}` : "") + "</p>";
  });
  els.feAlertBody.innerHTML = lines.join("") || "<p>Une Founders Edition est en stock.</p>";
  els.feAlert.hidden = false;
}

function dismissFeAlert() {
  els.feAlert.hidden = true;
  // Fermer le popup coupe l'alarme sonore : on passe en mute (persisté).
  state.muted = true;
  localStorage.setItem("checkrtx.muted", "1");
  renderMuteBtn();
  stopAlarm();
  addLog("info", "🚨 Popup fermé — alarme sonore désactivée (bouton 🔊 Son pour la réactiver).");
}

els.feAlertClose.addEventListener("click", dismissFeAlert);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.feAlert.hidden) dismissFeAlert();
});

/* ---------- Bouton de test (pied de page, discret) : simule une FE dispo ---
   Déclare une Founders Edition disponible sur l'onglet AFFICHÉ sans attendre
   le stock réel : déclenche immédiatement le popup clignotant + l'alarme.
   La simulation survit aux cycles suivants (ré-injection dans computeFe) et
   s'arrête en recliquant le bouton. */
const SIM_PRICES = { rtx5090: "1849,00 €", rtx5080: "899,00 €" };

function makeSimProduct(target) {
  return {
    __sim: true,
    displayName: `${target.gpu} Founders Edition — SIMULATION`,
    productPrice: SIM_PRICES[target.id] || "—",
    isFounderEdition: true,
    retailers: [{
      retailerName: "NVIDIA Shop (test)",
      isAvailable: true,
      purchaseLink: "https://www.nvidia.com/fr-fr/shop/geforce/gpu/",
    }],
  };
}

function renderTestBtn() {
  const on = gState(state.activeGpu).simulated;
  els.simBtn.classList.toggle("on", on);
  els.simBtn.textContent = on
    ? "🧪 Simulation FE : ON — cliquer pour arrêter"
    : "🧪 Tester l'alerte (simuler une FE disponible)";
}

els.simBtn.addEventListener("click", () => {
  const t = activeTarget();
  const g = gState(t.id);
  if (g.simulated) {
    g.simulated = false;
    g.__simProduct = null;
    g.products = g.products.filter((p) => !p.__sim);
    computeFe(g);
    addLog("info", `🧪 Simulation ${t.label} arrêtée.`);
  } else {
    g.simulated = true;
    g.__simProduct = makeSimProduct(t);
    if (!g.products.includes(g.__simProduct)) g.products.push(g.__simProduct);
    computeFe(g);
    addLog("ok", `🧪 ${t.label} déclarée disponible (test de l'alerte : popup + alarme).`);
  }
  reconcileAvailability();
  renderActive();
});

/* ---------- Appel API (avec timeout) ---------- */
async function fetchPage(page, gpuQuery) {
  const params = new URLSearchParams({
    page: String(page),
    limit: "12",
    locale: "fr-fr",
    category: "GPU",
    sorting: "fp",
    gpu: gpuQuery,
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

async function fetchAllProducts(gpuQuery) {
  const products = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const json = await fetchPage(page, gpuQuery);
    const details = (json.searchedProducts && json.searchedProducts.productDetails) || [];
    for (const p of details) products.push(p);
    if (!details.length) break; // plus de pages
  }
  return products;
}

/* ---------- Rendu du tableau ---------- */
function renderProducts(products, threshold) {
  const sorted = [...products].sort((a, b) => parsePrice(a.productPrice) - parsePrice(b.productPrice));
  els.productsBody.innerHTML = "";
  for (const p of sorted) {
    const price = parsePrice(p.productPrice);
    const isFe = Number.isFinite(price) && price < threshold;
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

/* ---------- Détection FE d'une cible (flag isFounderEdition et/ou prix < seuil) ---------- */
function computeFe(g) {
  // Simulation active ? Le fetch remplace products à chaque cycle : on
  // ré-injecte la carte factice (même référence) pour qu'elle survive.
  if (g.simulated && g.__simProduct && !g.products.includes(g.__simProduct)) {
    g.products.push(g.__simProduct);
  }
  g.feCandidates = g.products.filter((p) => {
    const price = parsePrice(p.productPrice);
    return p.isFounderEdition === true || (Number.isFinite(price) && price < g.threshold);
  });
  // Une FE est disponible si l'un de ses vendeurs l'affiche isAvailable.
  g.availableNow = g.feCandidates.some(isPurchasable);
}

/* ---------- Rendu de l'onglet affiché (stats + bandeau + tableau) ---------- */
function renderActive() {
  const target = activeTarget();
  const g = gState(target.id);

  els.catalogTitle.textContent = `Catalogue ${target.gpu}`;
  els.statProducts.textContent = String(g.products.length);
  const prices = g.products.map((p) => parsePrice(p.productPrice)).filter(Number.isFinite);
  els.statCheapest.textContent = prices.length ? fmtPrice(Math.min(...prices)) : "—";
  els.statFeCount.textContent = String(g.feCandidates.length);

  renderProducts(g.products, g.threshold);

  // --- Bandeau de statut (cible affichée) ---
  let kind, status, detail;
  if (g.availableNow) {
    kind = "available";
    status = `🚨 ${target.label} DISPONIBLE !`;
    const cheapestFe = g.feCandidates.reduce((m, p) => Math.min(m, parsePrice(p.productPrice)), Infinity);
    detail = Number.isFinite(cheapestFe) ? `Prix : ${fmtPrice(cheapestFe)} — achète vite !` : "Une Founders Edition est en stock chez un vendeur.";
  } else if (g.feCandidates.length > 0) {
    kind = "waiting";
    status = `👀 Founders Edition détectée au catalogue…`;
    detail = `${g.feCandidates.length} produit(s) sous ${fmtPrice(g.threshold)} mais hors stock pour l'instant.`;
  } else if (!g.products.length && !g.fetchedAt) {
    kind = "waiting";
    status = "En attente de la première vérification…";
    detail = `Premier relevé du catalogue ${target.gpu} en cours.`;
  } else {
    kind = "waiting";
    status = "Surveillance active — FE introuvable (épuisée ou absente du catalogue)";
    detail = `${g.products.length} produits ${target.gpu} listés, tous au-dessus de ${fmtPrice(g.threshold)}.`;
  }

  els.banner.className = "banner " + kind;
  els.statusIcon.textContent = kind === "available" ? "🚨" : kind === "error" ? "⚠️" : "⏳";
  els.statusTitle.textContent = status;
  els.statusDetail.textContent = detail;

  renderTestBtn(); // l'état du bouton de test dépend de l'onglet affiché
}

/* ---------- Réconciliation des disponibilités (fin de cycle + bouton test) ---
   Journaux de transition par cible, alarme bip/s si l'un des deux FE est en
   stock, popup au passage false → true, titre d'onglet. */
let firstReconcileDone = false;

function reconcileAvailability() {
  for (const t of GPU_TARGETS) {
    const g = gState(t.id);
    if (g.availableNow && !g.wasAvailable) addLog("ok", `✅ PASSAGE EN DISPONIBLE — ${t.label} en stock !`);
    else if (!g.availableNow && g.wasAvailable) addLog("info", `⬇️ Retour à l'épuisement de la ${t.label}.`);
    g.wasAvailable = g.availableNow;
  }

  const anyAvailable = GPU_TARGETS.some((t) => gState(t.id).availableNow);

  // Un mute hérité (popup fermé une fois, localStorage persisté…) ne doit pas
  // étouffer un NOUVEAU passage en stock : on réarme le son. Seul un passage
  // détecté après le premier relevé compte — sinon un reload en plein stock
  // remetterait la sonnerie malgré le mute persisté.
  if (anyAvailable && !prevAnyAvailable && firstReconcileDone && state.muted) {
    state.muted = false;
    localStorage.setItem("checkrtx.muted", "0");
    renderMuteBtn();
    addLog("info", "🔊 Nouveau passage en stock — son réarmé (un mute précédent n'étouffe plus une nouvelle alerte).");
  }

  syncAlarm(anyAvailable);

  // Popup clignotant au passage en stock (transition false → true).
  if (anyAvailable && !prevAnyAvailable) showFeAlert();
  prevAnyAvailable = anyAvailable;

  firstReconcileDone = true;

  document.title = anyAvailable ? "✅ Founders Edition DISPONIBLE !" : "⏳ CheckRTX — surveillance…";
}

/* ---------- Boucle principale ---------- */
async function runCheck() {
  if (state.fetching) return;
  state.fetching = true;
  const startedAt = Date.now();
  state.checkCount++;
  state.lastCheckAt = new Date();
  els.statChecks.textContent = String(state.checkCount);

  // Les deux GPU sont relevés à chaque cycle (en parallèle), même si un seul
  // onglet est affiché : l'alarme doit couvrir les deux Founders Edition.
  const results = await Promise.all(GPU_TARGETS.map(async (target) => {
    const g = gState(target.id);
    try {
      g.products = await fetchAllProducts(target.gpu);
      computeFe(g);
      diffCatalog(target); // ajouts / suppressions / changements de prix vs snapshot précédent
      g.fetchedAt = new Date();
      return { target, ok: true };
    } catch (e) {
      g.fetchedAt = null;
      const msg = e && e.name === "AbortError" ? `timeout (${REQUEST_TIMEOUT_MS} ms)` : String((e && e.message) || e);
      addLog("err", `${target.label} — échec du relevé : ${msg}`);
      return { target, ok: false };
    }
  }));

  // --- Résumé du cycle (les journaux de transition sont dans reconcile) ---
  const parts = [];
  for (const r of results) {
    const g = gState(r.target.id);
    if (!r.ok) { parts.push(`${r.target.gpu} : échec`); continue; }
    parts.push(`${r.target.gpu} : ${g.products.length} produits, ${g.feCandidates.length} candidat(s) FE`);
  }

  reconcileAvailability();

  if (results.every((r) => r.ok)) addLog("ok", `Vérification #${state.checkCount} — ${parts.join(" · ")}.`);
  else addLog("err", `Vérification #${state.checkCount} — ${parts.join(" · ")}.`);

  renderActive();
  if (els.lastCheck.textContent !== undefined) {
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
  const g = gState(state.activeGpu);
  const v = Math.max(100, Number(els.thresholdInput.value) || g.threshold);
  g.threshold = v;
  addLog("info", `Seuil FE ${activeTarget().gpu} réglé sur ${v} €.`);
  renderActive(); // re-badge les lignes FE au nouveau seuil
});
els.checkNowBtn.addEventListener("click", runCheck);

/* ---------- Démarrage ---------- */
// Restauration de l'historique des changements + snapshots du cycle précédent
// (comparaison possible avec le dernier relevé connu, même après fermeture).
try {
  const saved = JSON.parse(localStorage.getItem("checkrtx.changes") || "[]");
  if (Array.isArray(saved)) state.changes = saved.filter((c) => c && CHANGE_META[c.kind]);
} catch (_) {}
try {
  const snaps = JSON.parse(localStorage.getItem("checkrtx.snapshots") || "{}");
  for (const t of GPU_TARGETS) {
    if (snaps && snaps[t.id]) gState(t.id).snapshot = snaps[t.id];
  }
} catch (_) {}
renderChangesList();

setActiveGpu(state.activeGpu); // synchronise classes d'onglets + champ seuil de l'onglet restauré
addLog("info", "Démarrage de la surveillance RTX 5090 & 5080 FE (toutes les 20 s).");
runCheck();