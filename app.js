
/* ==========================================================================
   VendorCredit AI — app.js (Client Portal + Admin HITL Hub + Accounting)
   ========================================================================== */

// Keep your existing config constants or wire them via window / localStorage
const APPS_SCRIPT_URL = window.APPS_SCRIPT_URL || "https://script.google.com/macros/s/AKfycbyayGZhkdveZEUzg5hb7xFBoiuhEqUC120JEc-h_RP5uqWJzzIfpglDPGhPLADnMUiDZQ/exec";
const MAKE_CLAIM_WEBHOOK = window.MAKE_CLAIM_WEBHOOK || "https://hook.us2.make.com/qoqojdmiciq8762u5xok9336a43d2gmb";
const MAKE_APPROVE_WEBHOOK = window.MAKE_APPROVE_WEBHOOK || "https://hook.us2.make.com/mnhr4cigd12npcjyo78x52vzzi82w6qw";
const ADMIN_PASS_SHA256 = window.ADMIN_PASS_SHA256 || "cb9e7951154d107c44f4cb0ea8abff75281a117bb1d0637d9425938af46aa5ef";

const STORAGE_KEYS = {
  apiKey: "vendorcredit_api_key",
  claimsCache: "vendorcredit_claims_cache_v1"
};

let lastAuditItems = [];
let claimsQueue = loadCachedClaims();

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

/* --------------------------------------------------------------------------
   CSV Parser & Audit Logic
   -------------------------------------------------------------------------- */

function parseCSVRows(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  const normalized = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");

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

  const seenExact = new Map(); // key -> { amount, rowIndex }
  const items = [];

  for (let i = 1; i < rows.length; i++) {
    const cols = rows[i];
    const vendor = (cols[vendorIdx >= 0 ? vendorIdx : 0] || "Unknown Vendor").trim();
    const invoice = (cols[invIdx >= 0 ? invIdx : 1] || "N/A").trim();
    const rawAmount = cols[amtIdx >= 0 ? amtIdx : 2] ?? "0";
    const status = String(cols[typeIdx >= 0 ? typeIdx : 3] || "").toLowerCase().trim();

    const parsed = parseMoneyValue(rawAmount);
    const amt = parsed.amount;
    const currency = parsed.currency;
    const key = `${vendor.toLowerCase()}_${invoice.toLowerCase()}`;

    let reason = "";
    let diff = 0;

    if (amt < 0 || status.includes("credit")) {
      reason = "Unapplied Credit Memo";
    } else if (invoice !== "N/A" && seenExact.has(key)) {
      const prev = seenExact.get(key);
      diff = Math.abs(Math.abs(amt) - Math.abs(prev.amount));
      reason = "Duplicate Invoice Payment";
    } else if (status.includes("overcharge") || status.includes("duplicate")) {
      reason = "Billing Overcharge";
    }

    if (invoice !== "N/A" && !seenExact.has(key)) {
      seenExact.set(key, { amount: amt, rowIndex: i });
    }

    if (reason) {
      items.push({
        vendor,
        invoice,
        amount: amt,
        currency,
        reason,
        diff,
        vendorEmail: ""
      });
    }
  }

  return items;
}

/* --------------------------------------------------------------------------
   UI Rendering (#scanSummary + Audit Table)
   -------------------------------------------------------------------------- */

function renderAuditResults(items) {
  lastAuditItems = Array.isArray(items) ? items : [];

  const summaryEl = document.getElementById("scanSummary");
  const totalEl = document.getElementById("totalRecoverable");
  const tbody = document.getElementById("auditResultsBody");

  const summaryByCur = summarizeAuditItems(lastAuditItems);
  const currencies = Object.keys(summaryByCur);
  const primaryNet = currencies.length > 0 ? summaryByCur[currencies[0]].netRecoverable : 0;

  if (totalEl) {
    totalEl.textContent = `$${primaryNet.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })}`;
  }

  if (summaryEl) {
    const count = lastAuditItems.length;
    const breakdownText = formatAccountingSummary(lastAuditItems);
    summaryEl.innerHTML = `
      <strong>Recoverable Found (${count} ${count === 1 ? "item" : "items"})</strong>
      <div class="accounting-breakdown">${escapeHtml(breakdownText)}</div>
    `;
  }

  if (tbody) {
    if (lastAuditItems.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4">No duplicate invoices or unapplied credits detected.</td></tr>`;
      return;
    }

    tbody.innerHTML = lastAuditItems
      .map((item, idx) => {
        const formattedAmt = `${item.currency === "USD" ? "$" : `${item.currency} `}${Math.abs(
          Number(item.amount) || 0
        ).toFixed(2)}`;
        return `
          <tr>
            <td>${escapeHtml(item.vendor)}</td>
            <td>${escapeHtml(item.invoice)}</td>
            <td>${escapeHtml(item.reason)}</td>
            <td style="white-space:nowrap;">${escapeHtml(formattedAmt)}</td>
          </tr>
        `;
      })
      .join("");
  }
}

/* --------------------------------------------------------------------------
   Backend API & Queue Helpers (Safari CORS-safe text/plain)
   -------------------------------------------------------------------------- */

async function postJsonTextPlain(url, payload) {
  if (!url) throw new Error("Missing webhook/script URL.");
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

function getApiKey() {
  const input = document.getElementById("adminApiKeyInput");
  const fromInput = input && input.value ? input.value.trim() : "";
  if (fromInput) {
    localStorage.setItem(STORAGE_KEYS.apiKey, fromInput);
    return fromInput;
  }
  return (localStorage.getItem(STORAGE_KEYS.apiKey) || "").trim();
}

function loadCachedClaims() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.claimsCache);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCachedClaims() {
  try {
    localStorage.setItem(STORAGE_KEYS.claimsCache, JSON.stringify(claimsQueue));
  } catch {
    // Ignore storage quota errors on mobile Safari
  }
}

async function addClaimToSheet(claim) {
  const apiKey = getApiKey();
  const payload = {
    action: "add_claim",
    api_key: apiKey,
    claim
  };

  const targetUrl = APPS_SCRIPT_URL || MAKE_CLAIM_WEBHOOK;
  const result = await postJsonTextPlain(targetUrl, payload);

  const taskId = result.task_id || result.id || Math.floor(100 + Math.random() * 899);
  const record = {
    task_id: String(taskId),
    vendor: claim.vendor,
    invoice: claim.invoice,
    amount: claim.amount,
    currency: claim.currency || "USD",
    reason: claim.reason,
    vendor_email: claim.vendor_email || "",
    status: "PENDING",
    created_at: new Date().toISOString()
  };

  claimsQueue.unshift(record);
  saveCachedClaims();
  renderClaimsQueue();
  return record;
}

async function approveClaimInSheet(taskId) {
  const apiKey = getApiKey();
  const claim = claimsQueue.find((c) => String(c.task_id) === String(taskId));
  if (!claim) return;

  const payload = {
    action: "approve_claim",
    api_key: apiKey,
    task_id: claim.task_id,
    vendor: claim.vendor,
    invoice: claim.invoice,
    amount: claim.amount,
    currency: claim.currency || "USD",
    reason: claim.reason,
    vendor_email: claim.vendor_email || ""
  };

  const targetUrl = MAKE_APPROVE_WEBHOOK || APPS_SCRIPT_URL;
  await postJsonTextPlain(targetUrl, payload);

  claim.status = "SENT";
  claim.approved_at = new Date().toISOString();
  saveCachedClaims();
  renderClaimsQueue();
}

function renderClaimsQueue() {
  const container = document.getElementById("claimsQueueList");
  if (!container) return;

  if (claimsQueue.length === 0) {
    container.innerHTML = `<p>No claims in queue yet.</p>`;
    return;
  }

  container.innerHTML = claimsQueue
    .map(
      (c) => `
      <div class="claim-row" data-task-id="${escapeHtml(c.task_id)}">
        <div>
          <strong>#${escapeHtml(c.task_id)}</strong> — ${escapeHtml(c.vendor)} (${escapeHtml(c.invoice)})
          <div>${escapeHtml(c.currency || "USD")} ${Number(c.amount || 0).toFixed(2)} • ${escapeHtml(c.status)}</div>
        </div>
        ${
          c.status !== "SENT"
            ? `<button type="button" onclick="approveClaimInSheet('${escapeHtml(c.task_id)}')">Approve & Send</button>`
            : `<span>Sent</span>`
        }
      </div>
    `
    )
    .join("");
}

/* --------------------------------------------------------------------------
   Admin Auth (SHA-256) & File Listeners
   -------------------------------------------------------------------------- */

async function sha256Hex(value) {
  const buf = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function unlockAdminHub() {
  const passInput = document.getElementById("adminPassInput");
  const hubPanel = document.getElementById("adminHubPanel");
  const statusEl = document.getElementById("adminAuthStatus");
  const candidate = passInput ? passInput.value : "";

  if (!ADMIN_PASS_SHA256) {
    if (statusEl) statusEl.textContent = "ADMIN_PASS_SHA256 is not configured.";
    return;
  }

  const hash = await sha256Hex(candidate);
  if (hash === ADMIN_PASS_SHA256.toLowerCase()) {
    if (hubPanel) hubPanel.style.display = "block";
    if (statusEl) statusEl.textContent = "Unlocked.";
  } else {
    if (statusEl) statusEl.textContent = "Invalid passphrase.";
  }
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

document.addEventListener("DOMContentLoaded", () => {
  const savedKey = localStorage.getItem(STORAGE_KEYS.apiKey);
  const keyInput = document.getElementById("adminApiKeyInput");
  if (keyInput && savedKey) keyInput.value = savedKey;

  const fileInput = document.getElementById("auditFiles");
  if (fileInput) {
    fileInput.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []);
      const combined = [];

      for (const file of files) {
        if (file.name.toLowerCase().endsWith(".csv")) {
          const text = await file.text();
          combined.push(...auditCSV(text));
        }
      }

      renderAuditResults(combined);
    });
  }

  const sendClaimBtn = document.getElementById("sendClaimBtn");
  if (sendClaimBtn) {
    sendClaimBtn.addEventListener("click", async () => {
      const statusEl = document.getElementById("claimStatus");
      try {
        const primary = lastAuditItems[0] || {
          vendor: "Manual Claim",
          invoice: "N/A",
          amount: 0,
          currency: "USD",
          reason: "Manual Review"
        };
        const saved = await addClaimToSheet(primary);
        if (statusEl) statusEl.textContent = `Claim #${saved.task_id} sent to Make! (Sheet saved)`;
      } catch (err) {
        if (statusEl) statusEl.textContent = `Error: ${err.message}`;
      }
    });
  }

  renderClaimsQueue();
});
