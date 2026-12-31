

// app.js — Full VendorCredit AI frontend controller
const VCA_CONFIG = Object.freeze({
  API_URL: "https://script.google.com/macros/s/AKfycbxXDgilpCIusGEhHIXfOpI9ttE2ter7vj5JNm7WZipjYtfoe07Lqh9nvqEajftM41cJhA/exec",
  PDF_SCANNER_URL: "https://vca-pdf-proxy.eushanemckenzie17.workers.dev", // Cloudflare Worker proxy (no trailing slash)
  NOTION_TERMS_URL: "https://fishy-newsprint-f06.notion.site/VendorCredit-AI-Terms-of-Service-Policies-Mutual-NDA-43f738a98db780e191adf3f70b295543",
  DOMAIN: "vendorcreditai.online",
  TAT_HOURS: 6,
  SLA_TARGET: "6h_hitl",
  TIERS: {
    SPRINT_299: "sprint_299",
    STANDARD: "standard",
    MANAGED_8500: "managed_8500"
  }
});

const VCA_PLAN_LIMITS = Object.freeze({
  sprint_299: { maxInvoices: 250, tatHours: 6, label: "Sprint (250/batch)" },
  standard: { maxInvoices: 500, tatHours: 6, label: "Standard (500/batch)" },
  managed_8500: { maxInvoices: 500, tatHours: 6, label: "Managed (500/batch)" }
});

const STORAGE_KEYS = Object.freeze({
  SUPPLIERS: "vca_suppliers_v1",
  PREFILL: "vca_prefill_claim_v1"
});

function getPlanLimit(tier) {
  return VCA_PLAN_LIMITS[tier] || VCA_PLAN_LIMITS.standard;
}

function enforceBatchCap(tier, invoiceCount) {
  const limit = getPlanLimit(tier);
  if (invoiceCount > limit.maxInvoices) {
    throw new Error(
      `Batch exceeds ${limit.label} limit (${invoiceCount}/${limit.maxInvoices} invoices). Split your CSV/PDF upload or upgrade tiers.`
    );
  }
  return limit;
}

function parseCsvText(csvText) {
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return { headers: [], rows: [], rowCount: 0, totalAmount: 0 };

  const splitRow = line => {
    const out = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === "," && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const headers = splitRow(lines[0]);
  const rows = lines.slice(1).map(line => {
    const vals = splitRow(line);
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = vals[idx] ?? ""; });
    return obj;
  });

  const amountKey = headers.find(h => /amount|total|balance|claim/i.test(h));
  const totalAmount = amountKey
    ? rows.reduce((sum, r) => sum + (parseFloat(String(r[amountKey]).replace(/[^0-9.-]/g, "")) || 0), 0)
    : 0;

  return { headers, rows, rowCount: rows.length, totalAmount: Number(totalAmount.toFixed(2)) };
}

async function scanPdfInvoice(file) {
  const formData = new FormData();
  formData.append("file", file);

  const res = await fetch(`${VCA_CONFIG.PDF_SCANNER_URL}/scan-pdf`, {
    method: "POST",
    body: formData
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.detail || data.error || `PDF scanner error (${res.status})`);
  }
  return data;
}

function buildClientForwardableDraft(payload) {
  const tatHours = payload.tatHours || VCA_CONFIG.TAT_HOURS;
  return [
    `To: ${payload.supplierEmail || "[supplier-email]"}`,
    `Subject: Claims Package — ${payload.clientName} (Ref: ${payload.claimRef})`,
    ``,
    `Hello ${payload.supplierName} Accounts Receivable / Claims Team,`,
    ``,
    `${payload.clientName} is sharing a formal claims verification package (Reference: ${payload.claimRef}).`,
    `Summary: ${payload.claimSummary || "Attached invoice & supporting documentation."}`,
    `Review SLA: Target ${tatHours}-hour HITL review & verification turnaround.`,
    ``,
    `Please reply directly to ${payload.clientEmail} to confirm receipt or dispute details.`,
    `Note: Future automated status notices from VendorCredit AI are only sent if your organization opts in.`,
    `Terms & Policies: ${VCA_CONFIG.NOTION_TERMS_URL}`
  ].join("\n");
}

async function postToAppsScript(body) {
  if (!VCA_CONFIG.API_URL || VCA_CONFIG.API_URL.includes("REPLACE_WITH_")) {
    throw new Error("Set VCA_CONFIG.API_URL to your deployed Apps Script Web App URL.");
  }
  const res = await fetch(VCA_CONFIG.API_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || "Apps Script rejected request.");
  return data;
}

function loadSuppliers() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEYS.SUPPLIERS) || "[]");
  } catch {
    return [];
  }
}

function saveSuppliers(list) {
  try {
    localStorage.setItem(STORAGE_KEYS.SUPPLIERS, JSON.stringify(list));
  } catch {}
}

function setStatusBox(el, message, type = "ok") {
  if (!el) return;
  el.textContent = message;
  el.dataset.type = type;
  el.style.display = "block";
}

document.addEventListener("DOMContentLoaded", () => {
  const tierSelect = document.getElementById("tierSelect");
  const managedOptInBox = document.getElementById("managedOptInBox");
  const scanBtn = document.getElementById("scanBtn");
  const scanPdfBtn = document.getElementById("scanPdfBtn");
  const applyPdfToClaimBtn = document.getElementById("applyPdfToClaimBtn");
  const pdfScanOutput = document.getElementById("pdfScanOutput");
  const loadSampleBtn = document.getElementById("loadSampleBtn");
  const scanOutput = document.getElementById("scanOutput");
  const form = document.getElementById("onboardingForm") || document.getElementById("claimForm");
  const submitOutput = document.getElementById("submitOutput");
  const claimStatus = document.getElementById("claimStatus");
  const draftOutput = document.getElementById("draftOutput");

  let latestScanSummary = "";
  let latestScannedCount = 0;
  let latestPdfResults = [];
  let suppliers = loadSuppliers();

  // Optional tab switcher for portal.html
  const tabButtons = document.querySelectorAll(".tab[data-tab]");
  const panels = document.querySelectorAll("section[data-panel]");
  tabButtons.forEach(btn => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      tabButtons.forEach(b => b.classList.toggle("active", b === btn));
      panels.forEach(p => { p.hidden = p.dataset.panel !== target; });
    });
  });

  // Preselect tier from query string if present
  const params = new URLSearchParams(window.location.search);
  const queryTier = params.get("tier");
  if (tierSelect && Object.values(VCA_CONFIG.TIERS).includes(queryTier)) {
    tierSelect.value = queryTier;
  }

  const syncTierUi = () => {
    const activeTier = tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
    if (managedOptInBox) {
      managedOptInBox.style.display = activeTier === VCA_CONFIG.TIERS.MANAGED_8500 ? "block" : "none";
    }
    const capBadge = document.getElementById("invoiceCapBadge");
    if (capBadge) {
      const limit = getPlanLimit(activeTier);
      capBadge.textContent = `Invoice Cap: ${limit.maxInvoices}/batch · ${limit.tatHours}h TAT`;
    }
  };
  tierSelect?.addEventListener("change", syncTierUi);
  syncTierUi();

  // Supplier Directory (with opt-in / suppression status)
  const supplierForm = document.getElementById("supplierForm");
  const suppliersBody = document.getElementById("suppliersBody");
  const supplierStatus = document.getElementById("supplierStatus");
  const claimSupplierSelect = document.getElementById("claimSupplierSelect");

  function renderSuppliers() {
    if (suppliersBody) {
      suppliersBody.innerHTML = suppliers.map(s => `
        <tr>
          <td><strong>${s.vendor}</strong></td>
          <td>${s.email || "-"}</td>
          <td>${s.note || "-"}</td>
          <td>${s.alias || "-"}</td>
          <td><span class="pill">${s.optInState || "attested_opt_in"}</span></td>
          <td class="actions-cell">
            <button type="button" class="btn ghost sm" data-fill-sup="${s.id}">Use</button>
            <button type="button" class="btn ghost sm" data-del-sup="${s.id}">Remove</button>
          </td>
        </tr>
      `).join("");
    }
    if (claimSupplierSelect) {
      const current = claimSupplierSelect.value;
      claimSupplierSelect.innerHTML = `<option value="">-- Optional --</option>` +
        suppliers.map(s => `<option value="${s.id}">${s.vendor} (${s.optInState || "attested_opt_in"})</option>`).join("");
      claimSupplierSelect.value = current;
    }
  }

  function applySupplierToClaim(sup) {
    if (!sup) return;
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v) el.value = v; };
    setVal("claimVendor", sup.vendor);
    setVal("supplierName", sup.vendor);
    setVal("claimVendorEmail", sup.email);
    setVal("supplierEmail", sup.email);
    setVal("claimVendorContactNote", sup.note);
    setVal("claimAlias", sup.alias);
    setVal("claimCurrency", sup.currency || "USD");
    const optInBox = document.getElementById("claimOptInConfirmed");
    if (optInBox) optInBox.checked = sup.optInState === "attested_opt_in";
  }

  supplierForm?.addEventListener("submit", e => {
    e.preventDefault();
    const id = document.getElementById("supId")?.value || `sup_${Date.now()}`;
    const entry = {
      id,
      vendor: document.getElementById("supVendor")?.value.trim() || "",
      email: document.getElementById("supEmail")?.value.trim() || "",
      note: document.getElementById("supNote")?.value.trim() || "",
      alias: document.getElementById("supAlias")?.value.trim() || "",
      currency: (document.getElementById("supCurrency")?.value || "USD").trim().toUpperCase(),
      optInState: document.getElementById("supOptInState")?.value || "attested_opt_in"
    };
    const idx = suppliers.findIndex(s => s.id === id);
    if (idx >= 0) suppliers[idx] = entry;
    else suppliers.push(entry);
    saveSuppliers(suppliers);
    renderSuppliers();
    supplierForm.reset();
    document.getElementById("supId").value = "";
    setStatusBox(supplierStatus, `Saved ${entry.vendor} (${entry.optInState}).`, "ok");
  });

  suppliersBody?.addEventListener("click", e => {
    const fillId = e.target.dataset?.fillSup;
    const delId = e.target.dataset?.delSup;
    if (fillId) {
      applySupplierToClaim(suppliers.find(s => s.id === fillId));
    } else if (delId) {
      suppliers = suppliers.filter(s => s.id !== delId);
      saveSuppliers(suppliers);
      renderSuppliers();
    }
  });

  claimSupplierSelect?.addEventListener("change", () => {
    applySupplierToClaim(suppliers.find(s => s.id === claimSupplierSelect.value));
  });

  renderSuppliers();

  // Sample loader
  loadSampleBtn?.addEventListener("click", () => {
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    setVal("claimRef", "CLM-2026-104");
    setVal("clientName", "BlueRidge Distribution");
    setVal("clientEmail", "ap@blueridge.example");
    setVal("supplierName", "Pacific Pallet & Crate");
    setVal("claimVendor", "Pacific Pallet & Crate");
    setVal("supplierEmail", "billing@pacificpallet.example");
    setVal("claimVendorEmail", "billing@pacificpallet.example");
    setVal("claimAmount", "2070.00");
    setVal("claimSummary", "Duplicate freight charge on INV-8841 ($1,450.00) + damaged pallet credit ($620.00).");
    setVal("claimNotes", "Duplicate freight charge on INV-8841 ($1,450.00) + damaged pallet credit ($620.00).");
  });

  // PDF Proxy scan
  async function runPdfScan() {
    const activeTier = tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
    const files = Array.from(document.getElementById("pdfInput")?.files || []);
    if (!files.length) throw new Error("Select one or more PDF invoices first.");
    enforceBatchCap(activeTier, files.length);

    if (pdfScanOutput) pdfScanOutput.textContent = `Scanning ${files.length} PDF(s) via vca-pdf-proxy...`;

    const results = [];
    for (const file of files) {
      const data = await scanPdfInvoice(file);
      results.push({ file: file.name, ...data });
    }
    latestPdfResults = results;
    latestScannedCount = Math.max(latestScannedCount, results.length);

    const amounts = results.flatMap(r => r.signals?.amounts_found || []);
    if (amounts.length) {
      latestScanSummary = `PDF amounts=[${amounts.join(", ")}]`;
    }
    if (pdfScanOutput) pdfScanOutput.textContent = JSON.stringify(results, null, 2);
    return results;
  }

  scanPdfBtn?.addEventListener("click", async () => {
    try {
      await runPdfScan();
    } catch (err) {
      if (pdfScanOutput) pdfScanOutput.textContent = `PDF scan error: ${err.message}`;
    }
  });

  applyPdfToClaimBtn?.addEventListener("click", () => {
    if (!latestPdfResults.length) {
      if (pdfScanOutput) pdfScanOutput.textContent = "Scan a PDF first before loading into claim.";
      return;
    }
    const first = latestPdfResults[0];
    const amounts = first.signals?.amounts_found || [];
    const maxAmt = amounts.length ? Math.max(...amounts.map(n => Number(n) || 0)) : null;
    const amountEl = document.getElementById("claimAmount");
    const notesEl = document.getElementById("claimNotes");
    const summaryEl = document.getElementById("claimSummary");
    if (amountEl && maxAmt) amountEl.value = maxAmt.toFixed(2);
    const line = `PDF (${first.file}) amounts: [${amounts.join(", ")}]`;
    if (notesEl) notesEl.value = notesEl.value ? `${notesEl.value}\n${line}` : line;
    if (summaryEl && !summaryEl.value.trim()) summaryEl.value = line;
  });

  // Combined CSV + PDF scan button with batch cap enforcement
  scanBtn?.addEventListener("click", async () => {
    const activeTier = tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
    const pdfFiles = Array.from(document.getElementById("pdfInput")?.files || []);
    const csvFiles = Array.from(document.getElementById("csvInput")?.files || []);
    const report = {};

    try {
      if (scanOutput) scanOutput.textContent = "Scanning...";
      if (csvFiles.length) {
        const parsed = [];
        for (const f of csvFiles) parsed.push({ file: f.name, ...parseCsvText(await f.text()) });
        const csvRows = parsed.reduce((s, x) => s + (x.rowCount || 0), 0);
        enforceBatchCap(activeTier, csvRows);
        latestScannedCount = csvRows;
        report.csv = parsed;
      }
      if (pdfFiles.length) {
        enforceBatchCap(activeTier, pdfFiles.length);
        report.pdf = await runPdfScan();
      }
      if (!pdfFiles.length && !csvFiles.length) {
        throw new Error("Select a PDF, a CSV, or both first.");
      }

      const csvRows = (report.csv || []).reduce((s, x) => s + (x.rowCount || 0), 0);
      const csvTotal = (report.csv || []).reduce((s, x) => s + (x.totalAmount || 0), 0);
      const amounts = (report.pdf || []).flatMap(r => r.signals?.amounts_found || []);
      latestScanSummary = `CSV rows=${csvRows}, CSV total=$${csvTotal.toFixed(2)}, PDF amounts=[${amounts.join(", ") || "none"}]`;

      const summaryEl = document.getElementById("claimSummary");
      if (summaryEl && !summaryEl.value.trim()) summaryEl.value = latestScanSummary;
      if (scanOutput) scanOutput.textContent = JSON.stringify(report, null, 2);
    } catch (err) {
      if (scanOutput) scanOutput.textContent = `Scan error: ${err.message}`;
    }
  });

  // Claim / Onboarding submission with batch cap, ESP anti-ban, SLA & final-sale guards
  form?.addEventListener("submit", async e => {
    e.preventDefault();
    try {
      const tier = tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
      const planLimit = enforceBatchCap(tier, latestScannedCount);

      const supplierName = (document.getElementById("claimVendor")?.value || document.getElementById("supplierName")?.value || "").trim();
      const supplierEmail = (document.getElementById("claimVendorEmail")?.value || document.getElementById("supplierEmail")?.value || "").trim();

      const matchedSupplier = suppliers.find(s =>
        (supplierEmail && s.email && s.email.toLowerCase() === supplierEmail.toLowerCase()) ||
        (supplierName && s.vendor.toLowerCase() === supplierName.toLowerCase())
      );
      if (matchedSupplier?.optInState === "suppressed") {
        throw new Error(`ESP guard blocked submission: ${matchedSupplier.vendor} is marked suppressed/bounced.`);
      }

      const legacyOptIn = Boolean(document.getElementById("supplierOptInConfirmed")?.checked);
      const portalOptInEl = document.getElementById("claimOptInConfirmed");
      const supplierOptInConfirmed = portalOptInEl ? Boolean(portalOptInEl.checked) : legacyOptIn;

      const legacyAck = Boolean(document.getElementById("finalSaleAck")?.checked);
      const portalAckEl = document.getElementById("claimFinalSaleAck");
      const finalSaleAcknowledged = portalAckEl ? Boolean(portalAckEl.checked) : legacyAck;

      if (!finalSaleAcknowledged) throw new Error("Final-sale disclosure must be checked.");
      if (tier === VCA_CONFIG.TIERS.MANAGED_8500 && !supplierOptInConfirmed) {
        throw new Error("$8,500/yr Managed tier requires verified supplier opt-in & ESP attestation.");
      }

      const optInSourceInput = (document.getElementById("claimOptInSource")?.value || "").trim();
      const baseSummary = (document.getElementById("claimSummary")?.value || document.getElementById("claimNotes")?.value || "").trim();
      const slaNote = `SLA: ${planLimit.tatHours}h HITL TAT (cap ${planLimit.maxInvoices}/batch)`;
      const claimSummary = baseSummary ? `${baseSummary} | ${slaNote}` : slaNote;

      const payload = {
        action: "log_onboarding",
        tier,
        tatHours: planLimit.tatHours,
        slaTarget: VCA_CONFIG.SLA_TARGET,
        batchCap: planLimit.maxInvoices,
        claimRef: (document.getElementById("claimRef")?.value || "").trim(),
        clientName: (document.getElementById("clientName")?.value || "").trim(),
        clientEmail: (document.getElementById("clientEmail")?.value || "").trim(),
        supplierName,
        supplierEmail,
        claimSummary,
        scanSummary: latestScanSummary,
        supplierOptInConfirmed,
        optInSource: optInSourceInput || (tier === VCA_CONFIG.TIERS.MANAGED_8500 ? "portal_attestation_v1" : "client_self_send"),
        finalSaleAcknowledged
      };

      if (draftOutput) draftOutput.textContent = buildClientForwardableDraft(payload);
      if (submitOutput) submitOutput.textContent = "Submitting to Apps Script...";
      setStatusBox(claimStatus, "Submitting claim to OnboardingLog...", "ok");

      const result = await postToAppsScript(payload);
      if (submitOutput) submitOutput.textContent = JSON.stringify(result, null, 2);
      setStatusBox(claimStatus, `Claim logged (${planLimit.tatHours}h TAT SLA).`, "ok");
    } catch (err) {
      if (submitOutput) submitOutput.textContent = `Error: ${err.message}`;
      setStatusBox(claimStatus, err.message, "error");
    }
  });
});

const VCA_SESSION_KEY = "vca_client_session_v1";
const VCA_PLAN_CAPS = Object.freeze({
  sprint_299: 250,
  standard: 500,
  monthly_850: 500,
  managed_8500: 500,
  annual_8500: 500
});

function getApiUrl_() {
  return (window.API_URL || window.VCA_API_URL || "").trim();
}

function readClientSession_() {
  try {
    const raw = sessionStorage.getItem(VCA_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.email || parsed.status !== "active") return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function writeClientSession_(session) {
  sessionStorage.setItem(VCA_SESSION_KEY, JSON.stringify(session));
}

function clearClientSession_() {
  sessionStorage.removeItem(VCA_SESSION_KEY);
}

function applyClientSessionUi_(session) {
  const capBadge = document.getElementById("invoiceCapBadge");
  const tierSelect = document.getElementById("tierSelect");
  const statusEl = document.getElementById("clientAuthStatus");
  const lockBtn = document.getElementById("lockSessionBtn");

  if (!session) {
    if (capBadge) capBadge.textContent = "Batch cap: 500/batch · 6h TAT";
    if (statusEl) statusEl.textContent = "Portal locked — enter email & access key.";
    if (lockBtn) lockBtn.hidden = true;
    return;
  }

  const effectiveCap =
    Number(session.batchCap) || VCA_PLAN_CAPS[session.plan] || 500;
  const tatHours = Number(session.tatHours) || 6;

  window.vcaActiveSession = {
    email: session.email,
    plan: session.plan,
    status: session.status,
    batchCap: effectiveCap,
    tatHours: tatHours,
    verifiedAt: session.verifiedAt
  };

  if (tierSelect && session.plan) {
    const hasOption = Array.from(tierSelect.options).some(
      opt => opt.value === session.plan
    );
    if (hasOption) tierSelect.value = session.plan;
  }

  if (typeof window.syncTierUi === "function") {
    window.syncTierUi();
  }

  if (capBadge) {
    capBadge.textContent = `Batch cap: ${effectiveCap}/batch · ${tatHours}h TAT`;
  }
  if (statusEl) {
    statusEl.textContent = `Unlocked: ${session.email} (${session.plan} · ${effectiveCap}/batch)`;
  }
  if (lockBtn) lockBtn.hidden = false;
}

async function verifyClientAccessKey_(email, accessKey) {
  const apiUrl = getApiUrl_();
  if (!apiUrl) {
    throw new Error("Missing API_URL configuration.");
  }

  const res = await fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "verify_client_key",
      email: String(email || "").trim().toLowerCase(),
      accessKey: String(accessKey || "").trim().toUpperCase()
    })
  });

  const data = await res.json();
  if (!res.ok || !data || !data.ok) {
    throw new Error((data && data.error) || "Invalid email or access key.");
  }

  const plan = String(data.plan || "standard").trim();
  const batchCap = Number(data.batchCap) || VCA_PLAN_CAPS[plan] || 500;

  return {
    email: String(data.email || email).trim().toLowerCase(),
    plan,
    status: String(data.status || "active").trim().toLowerCase(),
    batchCap,
    tatHours: Number(data.tatHours) || 6,
    verifiedAt: new Date().toISOString()
  };
}

function initClientPortalAuth_() {
  const form = document.getElementById("clientLoginForm");
  const lockBtn = document.getElementById("lockSessionBtn");
  const statusEl = document.getElementById("clientAuthStatus");

  applyClientSessionUi_(readClientSession_());

  if (lockBtn) {
    lockBtn.addEventListener("click", () => {
      clearClientSession_();
      window.vcaActiveSession = null;
      applyClientSessionUi_(null);
    });
  }

  if (!form) return;

  form.addEventListener("submit", async event => {
    event.preventDefault();

    const emailInput =
      form.querySelector('input[name="email"], #clientEmail, #loginEmail');
    const keyInput =
      form.querySelector('input[name="accessKey"], #clientAccessKey, #accessKey');
    const submitBtn = form.querySelector('button[type="submit"]');

    const email = emailInput ? emailInput.value.trim() : "";
    const accessKey = keyInput ? keyInput.value.trim() : "";

    if (!email || !accessKey) {
      if (statusEl) statusEl.textContent = "Enter both email and access key.";
      return;
    }

    if (submitBtn) submitBtn.disabled = true;
    if (statusEl) statusEl.textContent = "Verifying access key...";

    try {
      const session = await verifyClientAccessKey_(email, accessKey);
      writeClientSession_(session);
      applyClientSessionUi_(session);
      if (keyInput) keyInput.value = "";
    } catch (err) {
      clearClientSession_();
      window.vcaActiveSession = null;
      applyClientSessionUi_(null);
      if (statusEl) {
        statusEl.textContent = err && err.message ? err.message : "Verification failed.";
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

document.addEventListener("DOMContentLoaded", initClientPortalAuth_);

