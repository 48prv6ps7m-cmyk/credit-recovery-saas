
   

/* ==========================================================================
   VendorCredit AI — app.js (Exact match for index.html)
   ========================================================================== */

// >>> PASTE YOUR REAL VALUES HERE (keep them out of public screenshots) <<<
const ADMIN_PASS_SHA256 = "cb9e7951154d107c44f4cb0ea8abff75281a117bb1d0637d9425938af46aa5ef";
const APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbyayGZhkdveZEUzg5hb7xFBoiuhEqUC120JEc-h_RP5uqWJzzIfpglDPGhPLADnMUiDZQ/exec";       // Your Google Apps Script Web App /exec URL
const MAKE_CLAIM_WEBHOOK = "https://hook.us2.make.com/qoqojdmiciq8762u5xok9336a43d2gmb";    // Optional Make draft/queue webhook
const MAKE_APPROVE_WEBHOOK = "https://hook.us2.make.com/mnhr4cigd12npcjyo78x52vzzi82w6qw";  // Your Make Approve & Send (Brevo) webhook

const STORAGE_KEYS = {
  makeKey: "vc_make_api_key",
  clientProfile: "vc_client_profile",
  queue: "vc_local_queue"
};

let lastClientFindings = [];
let localQueue = loadQueue();

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* --------------------------------------------------------------------------
   Accounting & Parsing Helpers
   -------------------------------------------------------------------------- */

function parseMoneyValue(raw) {
  if (raw === null || raw === undefined) return { amount: 0, currency: "USD" };
  const str = String(raw).trim();

  let currency = "USD";
  if (/\bJMD\b|J\$/i.test(str)) currency = "JMD";
  else if (/\bCAD\b|C\$/i.test(str)) currency = "CAD";
  else if (/\bEUR\b|€/i.test(str)) currency = "EUR";
  else if (/\bGBP\b|£/i.test(str)) currency = "GBP";

  const negativeParens = /^\(.*\)$/.test(str);
  const cleaned = str.replace(/[^0-9.-]/g, "");
  let amount = parseFloat(cleaned);
  if (Number.isNaN(amount)) amount = 0;
  if (negativeParens && amount > 0) amount = -amount;

  return { amount, currency };
}

function summarizeAuditItems(items, options = {}) {
  const tolerance = typeof options.tolerance === "number" ? options.tolerance : 1.0;
  const byCurrency = {};

  for (const item of items || []) {
    const cur = item.currency || "USD";
    if (!byCurrency[cur]) {
      byCurrency[cur] = {
        currency: cur,
        grossFlagged: 0,
        creditsTotal: 0,
        duplicatesTotal: 0,
        overchargesTotal: 0,
        nearDupReviewCount: 0,
        netRecoverable: 0,
        count: 0
      };
    }

    const bucket = byCurrency[cur];
    const absAmt = Math.abs(Number(item.amount) || 0);
    const reason = String(item.reason || "").toLowerCase();

    bucket.count += 1;
    bucket.grossFlagged += absAmt;

    if (reason.includes("credit")) {
      bucket.creditsTotal += absAmt;
    } else if (reason.includes("duplicate")) {
      bucket.duplicatesTotal += absAmt;
      if (typeof item.diff === "number" && item.diff > 0 && item.diff <= tolerance) {
        bucket.nearDupReviewCount += 1;
      }
    } else if (reason.includes("overcharge")) {
      bucket.overchargesTotal += absAmt;
    }
  }

  for (const cur of Object.keys(byCurrency)) {
    const b = byCurrency[cur];
    b.netRecoverable = Math.max(0, (b.duplicatesTotal + b.overchargesTotal) - b.creditsTotal);
  }

  return byCurrency;
}

function formatAccountingSummary(items) {
  const summary = summarizeAuditItems(items);
  const currencies = Object.keys(summary);
  if (currencies.length === 0) {
    return "Gross: $0.00 | Credits: $0.00 | Net: $0.00";
  }

  return currencies
    .map((cur) => {
      const b = summary[cur];
      const fmt = (n) =>
        n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const reviewNote = b.nearDupReviewCount > 0 ? ` | Review: ${b.nearDupReviewCount}` : "";
      return `${cur} Gross: ${fmt(b.grossFlagged)} | Credits: ${fmt(b.creditsTotal)} | Net: ${fmt(b.netRecoverable)}${reviewNote}`;
    })
    .join(" • ");
}

function formatMoney(amount, currency) {
  const n = Math.abs(Number(amount) || 0);
  const numStr = n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency && currency !== "USD" ? `${currency} ${numStr}` : `$${numStr}`;
}

/* --------------------------------------------------------------------------
   CSV Parser & Audit Engine
   -------------------------------------------------------------------------- */

function parseCSVRows(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  const normalized = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    const next = normalized[i + 1];

    if (ch === '"') {
      if (inQuotes && next === '"') {
        cell += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" && !inQuotes) {
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c !== "")) rows.push(row);
  }

  return rows;
}

function auditCSV(csvText) {
  const rows = parseCSVRows(csvText);
  if (rows.length <= 1) return [];

  const header = rows[0].map((h) => h.toLowerCase());
  const vendorIdx = header.findIndex((h) => h.includes("vendor") || h.includes("supplier"));
  const invIdx = header.findIndex((h) => h.includes("invoice") || h.includes("ref") || h.includes("inv"));
  const amtIdx = header.findIndex((h) => h.includes("amount") || h.includes("total") || h.includes("amt"));
  const typeIdx = header.findIndex((h) => h.includes("type") || h.includes("status") || h.includes("reason"));

  const seenExact = new Map();
  const items = [];

  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i];
    const vendor = (cols[vendorIdx >= 0 ? vendorIdx : 0] || "Unknown Vendor").trim();
    const invoice = (cols[invIdx >= 0 ? invIdx : 1] || "N/A").trim();
    const rawAmount = cols[amtIdx >= 0 ? amtIdx : 2] ?? "0";
    const status = String(cols[typeIdx >= 0 ? typeIdx : 3] || "").toLowerCase().trim();

    const parsed = parseMoneyValue(rawAmount);
    const key = `${vendor.toLowerCase()}_${invoice.toLowerCase()}`;

    let reason = "";
    let diff = 0;

    if (parsed.amount < 0 || status.includes("credit")) {
      reason = "Unapplied Credit Memo";
    } else if (invoice !== "N/A" && seenExact.has(key)) {
      const prev = seenExact.get(key);
      diff = Math.abs(Math.abs(parsed.amount) - Math.abs(prev.amount));
      reason = "Duplicate Invoice Payment";
    } else if (status.includes("overcharge") || status.includes("duplicate")) {
      reason = "Billing Overcharge";
    }

    if (invoice !== "N/A" && !seenExact.has(key)) {
      seenExact.set(key, { amount: parsed.amount });
    }

    if (reason) {
      items.push({
        vendor,
        invoice,
        amount: Math.abs(parsed.amount),
        currency: parsed.currency,
        reason,
        diff
      });
    }
  }

  return items;
}

/* --------------------------------------------------------------------------
   Tab 1: Public Landing Page Scanner & Demo Data
   -------------------------------------------------------------------------- */

function maskVendor(name) {
  const s = String(name || "Vendor").trim();
  if (s.length <= 2) return s[0] + "***";
  return s.slice(0, 2) + "••••" + s.slice(-1);
}

function renderLandingResults(items) {
  const section = $("resultsSection");
  const totalEl = $("totalFound");
  const countEl = $("issueCount");
  const tbody = $("findingsTable");

  if (section) section.classList.remove("hidden");

  const summary = summarizeAuditItems(items);
  const currencies = Object.keys(summary);
  const primaryGross = currencies.length ? summary[currencies[0]].grossFlagged : 0;

  if (totalEl) {
    totalEl.textContent = formatMoney(primaryGross, currencies[0] || "USD");
  }
  if (countEl) {
    countEl.textContent = `Across ${items.length} flagged vendor ${items.length === 1 ? "discrepancy" : "discrepancies"} • ${formatAccountingSummary(items)}`;
  }
  if (tbody) {
    if (!items.length) {
      tbody.innerHTML = `<tr><td colspan="4">No discrepancies detected in this ledger.</td></tr>`;
      return;
    }
    tbody.innerHTML = items
      .map(
        (item) => `
        <tr>
          <td>${escapeHtml(maskVendor(item.vendor))}</td>
          <td>${escapeHtml(item.invoice)}</td>
          <td>${escapeHtml(item.reason)}</td>
          <td class="amt-col" style="white-space:nowrap;">${escapeHtml(formatMoney(item.amount, item.currency))}</td>
        </tr>`
      )
      .join("");
  }
}

function runDemoData() {
  const demo = [
    { vendor: "Caribbean Cold Storage, Ltd.", invoice: "INV-3001", amount: 4250.0, currency: "USD", reason: "Duplicate Invoice Payment", diff: 0 },
    { vendor: "Island Paper Goods", invoice: "CM-3002", amount: 1120.75, currency: "USD", reason: "Unapplied Credit Memo", diff: 0 },
    { vendor: "Sysco Caribbean Foods", invoice: "INV-2001", amount: 500.0, currency: "USD", reason: "Duplicate Invoice Payment", diff: 0 },
    { vendor: "Tropical Hardware Supply", invoice: "CM-2002", amount: 250.0, currency: "USD", reason: "Unapplied Credit Memo", diff: 0 },
    { vendor: "Miami Logistics Freight", invoice: "INV-2003", amount: 300.0, currency: "USD", reason: "Billing Overcharge", diff: 0 }
  ];
  renderLandingResults(demo);
}

/* --------------------------------------------------------------------------
   Tab 2: Client Portal Profile & CSV Audit
   -------------------------------------------------------------------------- */

function saveClientProfile() {
  const company = ($("clientCompany")?.value || "").trim();
  const alias = ($("clientAlias")?.value || "").trim();
  localStorage.setItem(STORAGE_KEYS.clientProfile, JSON.stringify({ company, alias }));
  const status = $("profileStatus");
  if (status) status.textContent = "Workspace profile saved on this device.";
}

function loadClientProfile() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.clientProfile);
    if (!raw) return;
    const p = JSON.parse(raw);
    if ($("clientCompany") && p.company) $("clientCompany").value = p.company;
    if ($("clientAlias") && p.alias) $("clientAlias").value = p.alias;
  } catch {
    // ignore
  }
}

function renderClientAuditResults(items) {
  lastClientFindings = items || [];
  const summaryBox = $("scanSummary");
  const totalEl = $("totalRecoverable");
  const tbody = $("auditResultsBody");

  if (summaryBox) summaryBox.classList.remove("hidden");

  const summary = summarizeAuditItems(lastClientFindings);
  const currencies = Object.keys(summary);
  const primaryGross = currencies.length ? summary[currencies[0]].grossFlagged : 0;

  if (totalEl) {
    totalEl.textContent = `${formatMoney(primaryGross, currencies[0] || "USD")} Recoverable Found (${lastClientFindings.length} ${lastClientFindings.length === 1 ? "item" : "items"})`;
  }

  let breakdownEl = $("accountingBreakdown");
  if (!breakdownEl && totalEl && totalEl.parentNode) {
    breakdownEl = document.createElement("div");
    breakdownEl.id = "accountingBreakdown";
    breakdownEl.style.fontSize = "12px";
    breakdownEl.style.color = "#cbd5e1";
    breakdownEl.style.marginTop = "4px";
    breakdownEl.style.marginBottom = "10px";
    totalEl.insertAdjacentElement("afterend", breakdownEl);
  }
  if (breakdownEl) {
    breakdownEl.textContent = formatAccountingSummary(lastClientFindings);
  }

  if (tbody) {
    if (!lastClientFindings.length) {
      tbody.innerHTML = `<tr><td colspan="5">No duplicate invoices or unapplied credits detected.</td></tr>`;
      return;
    }

    tbody.innerHTML = lastClientFindings
      .map(
        (item, idx) => `
        <tr>
          <td>${escapeHtml(item.vendor)}</td>
          <td>${escapeHtml(item.invoice)}</td>
          <td>${escapeHtml(item.reason)}</td>
          <td style="white-space:nowrap;">${escapeHtml(formatMoney(item.amount, item.currency))}</td>
          <td><button type="button" class="btn btn-sm" onclick="queueClientFinding(${idx})">Queue Claim</button></td>
        </tr>`
      )
      .join("");
  }
}

async function queueClientFinding(idx) {
  const item = lastClientFindings[idx];
  const statusEl = $("clientQueueStatus");
  if (!item) return;

  const vendorEmail = ($("defaultVendorEmail")?.value || "").trim();
  const company = ($("clientCompany")?.value || "Client Company").trim();

  if (statusEl) statusEl.textContent = `Queueing claim for ${item.invoice}...`;

  try {
    const saved = await addClaimToSheet({
      company,
      vendor: item.vendor,
      vendor_email: vendorEmail,
      invoice: item.invoice,
      amount: item.amount,
      currency: item.currency || "USD",
      reason: item.reason
    });
    if (statusEl) statusEl.textContent = `Claim #${saved.task_id} sent to Make! (Sheet saved)`;
  } catch (err) {
    if (statusEl) statusEl.textContent = `Queue error: ${err.message}`;
  }
}

/* --------------------------------------------------------------------------
   Backend API (Safari CORS-safe text/plain) & Queue
   -------------------------------------------------------------------------- */

async function postJsonTextPlain(url, payload) {
  if (!url) throw new Error("Webhook/Apps Script URL not set in app.js.");
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: res.ok, raw: text };
  }
}

function getStoredMakeKey() {
  return (localStorage.getItem(STORAGE_KEYS.makeKey) || "").trim();
}

function saveMakeKeyFromInput() {
  const val = ($("makeKeyInput")?.value || "").trim();
  const status = $("keyStatus");
  if (!val) {
    if (status) status.textContent = "Please paste a key first.";
    return;
  }
  localStorage.setItem(STORAGE_KEYS.makeKey, val);
  if (status) status.textContent = "API key saved on this iPhone.";
}

function clearStoredMakeKey() {
  localStorage.removeItem(STORAGE_KEYS.makeKey);
  if ($("makeKeyInput")) $("makeKeyInput").value = "";
  if ($("keyStatus")) $("keyStatus").textContent = "Stored API key cleared.";
}

function loadQueue() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.queue);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveQueue() {
  try {
    localStorage.setItem(STORAGE_KEYS.queue, JSON.stringify(localQueue));
  } catch {
    // ignore
  }
}

async function addClaimToSheet(claim) {
  const apiKey = getStoredMakeKey();
  const targetUrl = APPS_SCRIPT_URL || MAKE_CLAIM_WEBHOOK;
  let taskId = Math.floor(100 + Math.random() * 899);

  if (targetUrl) {
    const res = await postJsonTextPlain(targetUrl, {
      action: "add_claim",
      api_key: apiKey,
      ...claim
    });
    if (res && (res.task_id || res.id)) {
      taskId = res.task_id || res.id;
    }
  }

  const record = {
    task_id: String(taskId),
    company: claim.company || "",
    vendor: claim.vendor || "",
    vendor_email: claim.vendor_email || "",
    invoice: claim.invoice || "",
    amount: Number(claim.amount || 0),
    currency: claim.currency || "USD",
    reason: claim.reason || "",
    status: "PENDING",
    created_at: new Date().toISOString()
  };

  localQueue.unshift(record);
  saveQueue();
  renderLocalQueue();
  return record;
}

async function approveClaimInSheet(taskId) {
  const statusEl = $("queueActionStatus");
  const claim = localQueue.find((c) => String(c.task_id) === String(taskId));
  if (!claim) return;

  if (statusEl) statusEl.textContent = `Sending claim #${taskId}...`;

  try {
    const apiKey = getStoredMakeKey();
    const targetUrl = MAKE_APPROVE_WEBHOOK || APPS_SCRIPT_URL;
    if (targetUrl) {
      await postJsonTextPlain(targetUrl, {
        action: "approve_claim",
        api_key: apiKey,
        ...claim
      });
    }
    claim.status = "SENT";
    claim.approved_at = new Date().toISOString();
    saveQueue();
    renderLocalQueue();
    if (statusEl) statusEl.textContent = `Claim #${taskId} approved and sent.`;
  } catch (err) {
    if (statusEl) statusEl.textContent = `Send error: ${err.message}`;
  }
}

function renderLocalQueue() {
  const list = $("localQueueList");
  if (!list) return;

  if (!localQueue.length) {
    list.innerHTML = "No claims queued in this browser session yet.";
    return;
  }

  list.innerHTML = localQueue
    .map(
      (c) => `
      <div style="border-top:1px solid #1e293b; padding:12px 0; display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
        <div>
          <strong>#${escapeHtml(c.task_id)}</strong> — ${escapeHtml(c.vendor)} (${escapeHtml(c.invoice)})
          <div style="font-size:12px; color:#94a3b8;">
            ${escapeHtml(formatMoney(c.amount, c.currency))} • ${escapeHtml(c.vendor_email || "No AR email")} • ${escapeHtml(c.status)}
          </div>
        </div>
        ${
          c.status !== "SENT"
            ? `<button type="button" class="btn btn-sm" onclick="approveClaimInSheet('${escapeHtml(c.task_id)}')">Approve &amp; Send</button>`
            : `<span style="font-size:12px; color:#34d399; font-weight:700;">SENT</span>`
        }
      </div>`
    )
    .join("");
}

/* --------------------------------------------------------------------------
   Tab 3: Admin HITL Hub (SHA-256 Unlock + Manual Trigger)
   -------------------------------------------------------------------------- */

async function sha256Hex(value) {
  const buf = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function unlockAdmin() {
  const pass = $("adminPassInput")?.value || "";
  const statusEl = $("adminStatus");
  const lockBox = $("adminLock");
  const dash = $("adminDashboard");

  if (!ADMIN_PASS_SHA256 || ADMIN_PASS_SHA256.includes("PASTE_YOUR")) {
    if (statusEl) statusEl.textContent = "Set ADMIN_PASS_SHA256 at the top of app.js first.";
    return;
  }

  const hash = await sha256Hex(pass);
  if (hash === ADMIN_PASS_SHA256.toLowerCase()) {
    if (lockBox) lockBox.classList.add("hidden");
    if (dash) dash.classList.remove("hidden");
    if (statusEl) statusEl.textContent = "";
    renderLocalQueue();
  } else {
    if (statusEl) statusEl.textContent = "Invalid passphrase.";
  }
}

async function triggerMakeDraft() {
  const statusEl = $("manualStatus");
  const company = ($("mCompany")?.value || "").trim();
  const vendor = ($("mVendor")?.value || "").trim();
  const vendorEmail = ($("mVendorEmail")?.value || "").trim();
  const invoice = ($("mInvoice")?.value || "").trim();
  const amount = parseFloat($("mAmount")?.value || "0") || 0;
  const reason = ($("mReason")?.value || "").trim();

  if (!vendor || !invoice) {
    if (statusEl) statusEl.textContent = "Enter at least Supplier Name and Invoice #.";
    return;
  }

  if (statusEl) statusEl.textContent = "Queueing claim...";
  try {
    const saved = await addClaimToSheet({
      company,
      vendor,
      vendor_email: vendorEmail,
      invoice,
      amount,
      currency: "USD",
      reason
    });
    if (statusEl) statusEl.textContent = `Claim #${saved.task_id} queued!`;
  } catch (err) {
    if (statusEl) statusEl.textContent = `Error: ${err.message}`;
  }
}

/* --------------------------------------------------------------------------
   Wire File Listeners on Page Load
   -------------------------------------------------------------------------- */

document.addEventListener("DOMContentLoaded", () => {
  loadClientProfile();

  const savedKey = getStoredMakeKey();
  if ($("makeKeyInput") && savedKey) $("makeKeyInput").value = savedKey;

  const landingCsv = $("csvFile");
  if (landingCsv) {
    landingCsv.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      renderLandingResults(auditCSV(text));
    });
  }

    const clientFiles = $("auditFiles");
  if (clientFiles) {
    clientFiles.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      const combined = [];
      let skippedPdf = 0;

      for (const file of files) {
        if (file.name.toLowerCase().endsWith(".csv")) {
          const text = await file.text();
          combined.push(...auditCSV(text));
        } else if (file.name.toLowerCase().endsWith(".pdf")) {
          skippedPdf += 1;
        }
      }

            renderClientAuditResults(combined);
      const statusEl = $("clientQueueStatus");
      if (statusEl) {
        statusEl.textContent = skippedPdf > 0
          ? `Note: ${skippedPdf} PDF file(s) skipped — browser scanner currently parses .csv ledgers only.`
          : "";
      }
    });
  }

  renderLocalQueue();
});
