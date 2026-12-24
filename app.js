const MAKE_DRAFT_WEBHOOK = "https://hook.us2.make.com/qoqojdmiciq8762u5xok9336a43d2gmb";
const MAKE_APPROVE_WEBHOOK = "https://hook.us2.make.com/mnhr4cigd12npcjyo78x52vzzi82w6qw";
const GAS_URL = "https://script.google.com/macros/s/AKfycbyayGZhkdveZEUzg5hb7xFBoiuhEqUC120JEc-h_RP5uqWJzzIfpglDPGhPLADnMUiDZQ/exec";

// Optional UI-only gate: leave blank while testing on iPhone XR
const ADMIN_PASS_SHA256 = "cb9e7951154d107c44f4cb0ea8abff75281a117bb1d0637d9425938af46aa5ef";

const PDF_LIB_URL = ["https://cdnjs.cloudflare.com", "ajax", "libs", "pdf.js", "3.11.174", "pdf.min.js"].join("/");
const PDF_WORKER_URL = ["https://cdnjs.cloudflare.com", "ajax", "libs", "pdf.js", "3.11.174", "pdf.worker.min.js"].join("/");

const pdfScript = document.createElement("script");
pdfScript.src = PDF_LIB_URL;
pdfScript.onload = () => {
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
  }
};
document.head.appendChild(pdfScript);

function setStatus(id, msg, isError = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerText = msg;
  el.style.color = isError ? "#f87171" : "#34d399";
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function getStoredApiKey() {
  const inputKey = (document.getElementById("makeKeyInput")?.value || "").trim();
  return inputKey || localStorage.getItem("vc_make_key") || "";
}

/* ---------- GOOGLE APPS SCRIPT HELPERS (text/plain avoids Safari CORS preflight) ---------- */
async function addClaimToSheet(payload, apiKey) {
  if (!GAS_URL.includes("/macros/s/") || GAS_URL.includes("YOUR_DEPLOY_ID")) {
    return { ok: false, skipped: true, error: "GAS_URL not configured" };
  }
  const res = await fetch(GAS_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      action: "add",
      api_key: apiKey,
      ...payload
    })
  });
  return res.json();
}

async function approveClaimInSheet(taskId, apiKey) {
  if (!GAS_URL.includes("/macros/s/") || GAS_URL.includes("YOUR_DEPLOY_ID")) {
    return { ok: false, skipped: true, error: "GAS_URL not configured" };
  }
  const res = await fetch(GAS_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      action: "approve",
      api_key: apiKey,
      task_id: taskId
    })
  });
  return res.json();
}

function switchTab(tabId, btnEl) {
  ["landingTab", "clientTab", "adminTab"].forEach((id) => {
    document.getElementById(id)?.classList.toggle("hidden", id !== tabId);
  });
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    const active = btn === btnEl;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });
}

function parseCSVLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

/* ---------- LANDING TAB SCANNER ---------- */
function runDemoData() {
  const sample = [
    { Vendor: "Sysco Caribbean Foods", Invoice: "INV-88412", Amount: "4250.00", Type: "Paid" },
    { Vendor: "Sysco Caribbean Foods", Invoice: "INV-88412", Amount: "4250.00", Type: "Duplicate Payment" },
    { Vendor: "Tropical Hardware Supply", Invoice: "CM-9012", Amount: "-3180.50", Type: "Unapplied Credit Memo" },
    { Vendor: "Miami Logistics Freight", Invoice: "INV-44109", Amount: "6849.50", Type: "Overcharge Rebate" }
  ];
  analyzeLandingRows(sample);
}

function maskVendor(name) {
  if (!name) return "██████ Supply Co.";
  const parts = name.trim().split(/\s+/);
  return name.substring(0, 2) + "██████ " + (parts[parts.length - 1] || "Corp");
}

function analyzeLandingRows(rows) {
  const seenInvoices = new Set();
  const findings = [];
  let total = 0;

  rows.forEach((row) => {
    const vendor = String(row.Vendor || row.vendor || row.Supplier || "Unknown Vendor").trim();
    const inv = String(row.Invoice || row.invoice || row["Invoice #"] || "N/A").trim();
    const rawAmt = parseFloat(String(row.Amount || row.amount || "0").replace(/[^0-9.-]+/g, ""));
    const type = String(row.Type || row.Status || "").toLowerCase();

    if (Number.isNaN(rawAmt) || rawAmt === 0) return;
    const key = vendor.toLowerCase() + "_" + inv.toLowerCase();

    if (rawAmt < 0 || type.includes("credit")) {
      const val = Math.abs(rawAmt);
      findings.push({ vendor, inv, reason: "Unapplied Credit Memo", amount: val });
      total += val;
    } else if (inv !== "N/A" && seenInvoices.has(key)) {
      findings.push({ vendor, inv, reason: "Duplicate Invoice Payment", amount: rawAmt });
      total += rawAmt;
    } else if (type.includes("duplicate") || type.includes("overcharge") || type.includes("rebate")) {
      findings.push({ vendor, inv, reason: "Billing Overcharge / Rebate", amount: rawAmt });
      total += rawAmt;
    }
    if (inv !== "N/A") seenInvoices.add(key);
  });

  const table = document.getElementById("findingsTable");
  if (!table) return;
  table.innerHTML = "";

  if (!findings.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 4;
    td.style.color = "#94a3b8";
    td.innerText = "No obvious duplicates or negative credits found.";
    tr.appendChild(td);
    table.appendChild(tr);
  } else {
    findings.forEach((f) => {
      const tr = document.createElement("tr");
      [
        maskVendor(f.vendor),
        f.inv.slice(0, 4) + "***",
        f.reason,
        "$" + f.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      ].forEach((text, i) => {
        const td = document.createElement("td");
        td.innerText = text;
        if (i === 3) td.className = "amt-col";
        tr.appendChild(td);
      });
      table.appendChild(tr);
    });
  }

  const totalEl = document.getElementById("totalFound");
  if (totalEl) totalEl.innerText = "$" + total.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const countEl = document.getElementById("issueCount");
  if (countEl) countEl.innerText = "Across " + findings.length + " flagged vendor discrepancies";
  document.getElementById("resultsSection")?.classList.remove("hidden");
}

/* ---------- CLIENT PORTAL & ADMIN ---------- */
function saveClientProfile() {
  localStorage.setItem("vc_company", document.getElementById("clientCompany")?.value || "");
  localStorage.setItem("vc_alias", document.getElementById("clientAlias")?.value || "");
  setStatus("profileStatus", "Workspace saved!");
}

function saveMakeKeyFromInput() {
  const val = (document.getElementById("makeKeyInput")?.value || "").trim();
  if (!val) {
    return setStatus("keyStatus", "Paste a key first.", true);
  }
  localStorage.setItem("vc_make_key", val);
  setStatus("keyStatus", "Key saved in this iPhone browser.");
}

function clearStoredMakeKey() {
  localStorage.removeItem("vc_make_key");
  const inp = document.getElementById("makeKeyInput");
  if (inp) inp.value = "";
  setStatus("keyStatus", "Cleared — paste a new key before approving.");
}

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

  for (const item of items) {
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
    // Net recoverable avoids double-counting when credits offset overcharges/duplicates
    b.netRecoverable = Math.max(0, (b.duplicatesTotal + b.overchargesTotal) - b.creditsTotal);
  }

  return byCurrency;
}

function formatAccountingSummary(items) {
  const summary = summarizeAuditItems(items);
  const currencies = Object.keys(summary);
  if (currencies.length === 0) {
    return "Recoverable Found (0 items) — Gross: $0.00 | Net: $0.00";
  }

  return currencies.map((cur) => {
    const b = summary[cur];
    const fmt = (n) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const reviewNote = b.nearDupReviewCount > 0 ? ` | Review: ${b.nearDupReviewCount}` : "";
    return `${cur} Gross: ${fmt(b.grossFlagged)} | Credits: ${fmt(b.creditsTotal)} | Net: ${fmt(b.netRecoverable)}${reviewNote}`;
  }).join(" • ");
}
function auditCSV(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const headers = parseCSVLine(lines[0]).map((h) => h.replace(/^"|"$/g, "").toLowerCase());
  const seen = new Set();
  const found = [];

  lines.slice(1).forEach((line) => {
    const cols = parseCSVLine(line).map((c) => c.replace(/^"|"$/g, ""));
    const row = {};
    headers.forEach((h, i) => (row[h] = cols[i] || ""));

    const vendor = (row.vendor || row.supplier || "Unknown Supplier").trim();
    const inv = (row.invoice || row["invoice #"] || row.ref || "N/A").trim();
    const amt = parseFloat(String(row.amount || row.total || "0").replace(/[^0-9.-]+/g, ""));
    const status = String(row.type || row.status || "").toLowerCase();

    if (Number.isNaN(amt) || amt === 0) return;
    const key = vendor.toLowerCase() + "_" + inv.toLowerCase();

    if (amt < 0 || status.includes("credit")) {
      found.push({ vendor, inv, reason: "Unapplied Credit Memo", amount: Math.abs(amt) });
    } else if (inv !== "N/A" && seen.has(key)) {
      found.push({ vendor, inv, reason: "Duplicate Invoice Payment", amount: amt });
    } else if (status.includes("overcharge") || status.includes("duplicate")) {
      found.push({ vendor, inv, reason: "Billing Overcharge", amount: amt });
    }
    if (inv !== "N/A") seen.add(key);
  });
  return found;
}

async function auditPDF(file) {
  if (!window.pdfjsLib) {
    setStatus("clientQueueStatus", "PDF engine still loading — select the PDF again in 2 seconds.", true);
    return [];
  }
  const buf = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
  let fullText = "";
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    fullText += content.items.map((it) => it.str).join(" ") + "\n";
  }

  const found = [];
  const invMatch = fullText.match(/(?:Invoice|Credit\s*Memo|Ref)[#:\s]*([A-Z0-9-]{4,15})/i);
  const inv = invMatch ? invMatch[1] : file.name.replace(/\.pdf$/i, "");
  const amounts = [...fullText.matchAll(/\$\s?([0-9,]+\.[0-9]{2})/g)].map((m) => parseFloat(m[1].replace(/,/g, "")));

  if (/credit\s*memo|credit\s*balance|overpayment/i.test(fullText) && amounts.length) {
    found.push({
      vendor: file.name.split("_")[0] || "PDF Supplier",
      inv,
      reason: "PDF Credit Memo / Overpayment",
      amount: Math.max(...amounts)
    });
  }
  return found;
}

function displayFindings(findings) {
  const body = document.getElementById("auditResultsBody");
  if (!body) return;
  body.innerHTML = "";
  let total = 0;

  if (!findings.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.innerText = "No duplicate invoices or unapplied credits detected.";
    tr.appendChild(td);
    body.appendChild(tr);
  }

  findings.forEach((f) => {
    total += f.amount;
    const tr = document.createElement("tr");
    [f.vendor, f.inv, f.reason, "$" + f.amount.toFixed(2)].forEach((val) => {
      const td = document.createElement("td");
      td.innerText = val;
      tr.appendChild(td);
    });
    const tdAct = document.createElement("td");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-sm";
    btn.innerText = "Queue Claim";
    btn.onclick = () => queueClaimToMake(f, "clientQueueStatus");
    tdAct.appendChild(btn);
    tr.appendChild(tdAct);
    body.appendChild(tr);
  });

  const totalEl = document.getElementById("totalRecoverable");
  if (totalEl) {
    totalEl.innerText = "$" + total.toLocaleString("en-US", { minimumFractionDigits: 2 }) + " Recoverable Found (" + findings.length + " items)";
  }
  document.getElementById("scanSummary")?.classList.remove("hidden");
}

async function queueClaimToMake(f, statusId = "manualStatus") {
  const company = f.company || document.getElementById("clientCompany")?.value || "Client Company";
  const alias = localStorage.getItem("vc_alias") || document.getElementById("clientAlias")?.value || "";
  const vendorEmail = (f.vendor_email || document.getElementById("defaultVendorEmail")?.value || "ar@supplier.com").trim();
  const taskId = String(Math.floor(100 + Math.random() * 900));

  const payload = {
    task_id: taskId,
    company,
    recovery_alias: alias,
    vendor: f.vendor || "Unknown Supplier",
    vendor_email: vendorEmail,
    invoice: f.inv || "N/A",
    amount: Number(f.amount || 0).toFixed(2),
    reason: f.reason || "Billing Discrepancy"
  };

  const q = JSON.parse(localStorage.getItem("vc_queue") || "[]");
  q.push({ ...payload, status: "PENDING" });
  localStorage.setItem("vc_queue", JSON.stringify(q));
  renderQueue();

  setStatus(statusId, "Saving Claim #" + taskId + " to Google Sheets & Make...");
  const apiKey = getStoredApiKey();
  let sheetNote = "";

  if (apiKey) {
    try {
      const sheetRes = await addClaimToSheet(payload, apiKey);
      if (sheetRes.ok) {
        sheetNote = "Sheet saved";
      } else if (!sheetRes.skipped) {
        sheetNote = "Sheet error: " + (sheetRes.error || "failed");
      }
    } catch (err) {
      sheetNote = "Sheet network error";
    }
  } else {
    sheetNote = "No API key saved (skipped Sheet)";
  }

  try {
    const res = await fetch(MAKE_DRAFT_WEBHOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      setStatus(statusId, "Claim #" + taskId + " sent to Make! (" + sheetNote + ")");
    } else {
      setStatus(statusId, "Make HTTP " + res.status + " (" + sheetNote + ")", true);
    }
  } catch (err) {
    setStatus(statusId, "Make network error (" + sheetNote + ")", true);
  }
}

async function unlockAdmin() {
  const pass = document.getElementById("adminPassInput")?.value || "";
  if (ADMIN_PASS_SHA256) {
    const digest = await sha256Hex(pass);
    if (digest !== ADMIN_PASS_SHA256) {
      return setStatus("adminStatus", "Wrong passphrase.", true);
    }
  }
  document.getElementById("adminLock")?.classList.add("hidden");
  document.getElementById("adminDashboard")?.classList.remove("hidden");
  setStatus("keyStatus", localStorage.getItem("vc_make_key") ? "Key saved in this browser." : "No key saved yet.");
  renderQueue();
}

async function triggerMakeDraft() {
  await queueClaimToMake({
    company: document.getElementById("mCompany")?.value || "",
    vendor: document.getElementById("mVendor")?.value || "",
    vendor_email: document.getElementById("mVendorEmail")?.value || "",
    inv: document.getElementById("mInvoice")?.value || "",
    amount: parseFloat(document.getElementById("mAmount")?.value || "0"),
    reason: document.getElementById("mReason")?.value || ""
  }, "manualStatus");
}

function renderQueue() {
  const list = document.getElementById("localQueueList");
  if (!list) return;
  const q = JSON.parse(localStorage.getItem("vc_queue") || "[]");
  if (!q.length) {
    list.innerText = "No claims queued in this browser session yet.";
    return;
  }
  list.innerHTML = "";

  q.forEach((item, idx) => {
    const div = document.createElement("div");
    div.style.cssText = "border-top:1px solid #1e293b; padding:12px 0; display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px;";
    const info = document.createElement("div");
    info.innerText = "HITL #" + item.task_id + ": " + item.company + " -> " + item.vendor + " ($" + item.amount + " | " + item.reason + ") [" + item.status + "]";
    div.appendChild(info);

    if (item.status === "PENDING") {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn btn-sm";
      b.innerText = "Approve & Send";
      b.onclick = async () => {
        const inputKey = (document.getElementById("makeKeyInput")?.value || "").trim();
        const apiKey = inputKey || localStorage.getItem("vc_make_key") || "";
        if (!apiKey) {
          return setStatus("queueActionStatus", "Paste your API Key in the box above first.", true);
        }
        if (inputKey) localStorage.setItem("vc_make_key", inputKey);

        setStatus("queueActionStatus", "Approving HITL #" + item.task_id + " in Sheet & Make...");

        try {
          const sheetRes = await approveClaimInSheet(item.task_id, apiKey);
          if (!sheetRes.ok && !sheetRes.skipped) {
            return setStatus("queueActionStatus", "Sheet rejected: " + (sheetRes.error || "check API key / task_id"), true);
          }
        } catch (err) {
          return setStatus("queueActionStatus", "Network/CORS error calling Google Sheet.", true);
        }

        try {
          const res = await fetch(MAKE_APPROVE_WEBHOOK, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-make-apikey": apiKey
            },
            body: JSON.stringify({ task_id: item.task_id, ...item })
          });
          if (!res.ok) {
            localStorage.removeItem("vc_make_key");
            setStatus("queueActionStatus", "Rejected by Make (HTTP " + res.status + ") — key cleared.", true);
            return;
          }
          q[idx].status = "SENT";
          localStorage.setItem("vc_queue", JSON.stringify(q));
          renderQueue();
          setStatus("queueActionStatus", "HITL #" + item.task_id + " marked SENT in Sheet & Make!");
        } catch (err) {
          setStatus("queueActionStatus", "Sheet updated, but network/CORS error calling Make.", true);
        }
      };
      div.appendChild(b);
    }
    list.appendChild(div);
  });
}

window.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab, btn));
  });

  const csvInput = document.getElementById("csvFile");
  if (csvInput) {
    csvInput.addEventListener("change", function (e) {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function (evt) {
        const lines = evt.target.result.split(/\r?\n/).filter((l) => l.trim());
        if (lines.length < 2) return;
        const headers = parseCSVLine(lines[0]).map((h) => h.replace(/^"|"$/g, ""));
        const rows = lines.slice(1).map((line) => {
          const vals = parseCSVLine(line).map((v) => v.replace(/^"|"$/g, ""));
          const obj = {};
          headers.forEach((h, i) => (obj[h] = vals[i] || ""));
          return obj;
        });
        analyzeLandingRows(rows);
      };
      reader.readAsText(file);
    });
  }

  const companyInput = document.getElementById("clientCompany");
  const aliasInput = document.getElementById("clientAlias");
  const keyInput = document.getElementById("makeKeyInput");
  if (companyInput) companyInput.value = localStorage.getItem("vc_company") || "";
  if (aliasInput) aliasInput.value = localStorage.getItem("vc_alias") || "";
  if (keyInput && localStorage.getItem("vc_make_key")) {
    keyInput.value = localStorage.getItem("vc_make_key");
  }
  renderQueue();

  const auditInput = document.getElementById("auditFiles");
  if (auditInput) {
    auditInput.addEventListener("change", async function (e) {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      let findings = [];
      for (const file of files) {
        if (file.name.toLowerCase().endsWith(".csv")) {
          findings = findings.concat(auditCSV(await file.text()));
        } else if (file.name.toLowerCase().endsWith(".pdf")) {
          findings = findings.concat(await auditPDF(file));
        }
      }
      displayFindings(findings);
    });
  }
});
