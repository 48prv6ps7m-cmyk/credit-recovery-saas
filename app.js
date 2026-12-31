

// app.js — Full VendorCredit AI frontend controller
const VCA_CONFIG = Object.freeze({
  API_URL: "https://script.google.com/macros/s/AKfycbxXDgilpCIusGEhHIXfOpI9ttE2ter7vj5JNm7WZipjYtfoe07Lqh9nvqEajftM41cJhA/exec",
  PDF_SCANNER_URL: "https://vca-pdf-proxy.eushanemckenzie17.workers.dev",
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
  sprint_299: { maxInvoices: 250, tatHours: 6, label: "Sprint (250/batch)", feeRate: 0 },
  standard: { maxInvoices: 500, tatHours: 6, label: "Standard (500/batch)", feeRate: 0.10 },
  monthly_850: { maxInvoices: 500, tatHours: 6, label: "Monthly (500/batch)", feeRate: 0.10 },
  managed_8500: { maxInvoices: 500, tatHours: 6, label: "Managed (500/batch)", feeRate: 0.075 },
  annual_8500: { maxInvoices: 500, tatHours: 6, label: "Annual (500/batch)", feeRate: 0.075 }
});

const STORAGE_KEYS = Object.freeze({
  SUPPLIERS: "vca_suppliers_v1",
  CLIENT_SESSION: "vca_client_session_v1",
  ADMIN_PASSCODE: "vca_admin_passcode_v1"
});

function getPlanLimit(tier) {
  return VCA_PLAN_LIMITS[tier] || VCA_PLAN_LIMITS.standard;
}

function getEffectiveCap(tier) {
  const sessionCap = Number(window.vcaActiveSession?.batchCap);
  if (sessionCap > 0) return sessionCap;
  return getPlanLimit(tier).maxInvoices;
}

function enforceBatchCap(tier, invoiceCount) {
  const limit = getPlanLimit(tier);
  const maxInvoices = getEffectiveCap(tier);
  if (invoiceCount > maxInvoices) {
    throw new Error(
      `Batch exceeds ${limit.label} limit (${invoiceCount}/${maxInvoices} invoices). Split your CSV/PDF upload or upgrade tiers.`
    );
  }
  return { ...limit, maxInvoices };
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
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === "," && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else cur += ch;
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
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Apps Script returned non-JSON response. Check Web App deployment permissions.");
  }
  if (!res.ok || !data.ok) {
    throw new Error(data.error || `Apps Script rejected request (${res.status}).`);
  }
  return data;
}

function loadSuppliers() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEYS.SUPPLIERS) || "[]"); }
  catch { return []; }
}

function saveSuppliers(list) {
  try { localStorage.setItem(STORAGE_KEYS.SUPPLIERS, JSON.stringify(list)); } catch {}
}

function readClientSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.CLIENT_SESSION);
    if (!raw) return null;
    const session = JSON.parse(raw);
    if (!session?.email || session.status !== "active") return null;
    return session;
  } catch {
    return null;
  }
}

function writeClientSession(session) {
  sessionStorage.setItem(STORAGE_KEYS.CLIENT_SESSION, JSON.stringify(session));
}

function clearClientSession() {
  sessionStorage.removeItem(STORAGE_KEYS.CLIENT_SESSION);
  window.vcaActiveSession = null;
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
  const scanOutput = document.getElementById("scanOutput");
  const form = document.getElementById("onboardingForm") || document.getElementById("claimForm");
  const submitOutput = document.getElementById("submitOutput");
  const claimStatus = document.getElementById("claimStatus");
  const draftOutput = document.getElementById("draftOutput");

  let latestScanSummary = "";
  let latestScannedCount = 0;
  let latestPdfResults = [];
  let suppliers = loadSuppliers();

  // Portal tab switching
  const tabButtons = document.querySelectorAll(".tab[data-tab]");
  const panels = document.querySelectorAll("section[data-panel]");
  function setActiveTab(target) {
    tabButtons.forEach(b => b.classList.toggle("active", b.dataset.tab === target));
    panels.forEach(p => { p.hidden = p.dataset.panel !== target; });
  }
  tabButtons.forEach(btn => btn.addEventListener("click", () => setActiveTab(btn.dataset.tab)));

  // Client portal session UI
  const loginBox = document.getElementById("clientLoginBox");
  const workspace = document.getElementById("clientWorkspace");
  const loginForm = document.getElementById("clientLoginForm");
  const loginStatus = document.getElementById("clientLoginStatus");
  const activeClientBadge = document.getElementById("activeClientBadge");
  const invoiceCapBadge = document.getElementById("invoiceCapBadge");
  const sprintNotice = document.getElementById("sprintScopeNotice");
  const lockPortalBtn = document.getElementById("lockPortalBtn");

  function syncTierUi() {
    const activeTier = tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
    if (managedOptInBox) {
      managedOptInBox.style.display = activeTier === VCA_CONFIG.TIERS.MANAGED_8500 ? "block" : "none";
    }
    if (invoiceCapBadge) {
      const limit = getPlanLimit(activeTier);
      const cap = getEffectiveCap(activeTier);
      invoiceCapBadge.textContent = `Invoice Cap: ${cap}/batch · ${limit.tatHours}h TAT`;
    }
  }
  tierSelect?.addEventListener("change", syncTierUi);

  function applyClientSession(session) {
    if (!session) {
      window.vcaActiveSession = null;
      if (loginBox) loginBox.hidden = false;
      if (workspace) workspace.hidden = true;
      if (activeClientBadge) activeClientBadge.textContent = "Locked";
      syncTierUi();
      return;
    }

    const plan = String(session.plan || "standard").trim();
    const batchCap = Number(session.batchCap) || getPlanLimit(plan).maxInvoices;
    window.vcaActiveSession = { ...session, plan, batchCap };

    if (loginBox) loginBox.hidden = true;
    if (workspace) workspace.hidden = false;
    if (activeClientBadge) activeClientBadge.textContent = `${session.email} (${plan})`;
    if (sprintNotice) sprintNotice.hidden = plan !== "sprint_299";

    if (tierSelect) {
      const match = Array.from(tierSelect.options).find(o => o.value === plan);
      if (match) tierSelect.value = plan;
    }
    syncTierUi();
  }

  applyClientSession(readClientSession());

  lockPortalBtn?.addEventListener("click", () => {
    clearClientSession();
    applyClientSession(null);
    setStatusBox(loginStatus, "Session locked.", "ok");
  });

  loginForm?.addEventListener("submit", async e => {
    e.preventDefault();
    const email = (document.getElementById("clientEmail")?.value || "").trim().toLowerCase();
    const accessKey = (document.getElementById("clientAccessKey")?.value || "").trim().toUpperCase();
    const btn = loginForm.querySelector('button[type="submit"]');

    if (!email || !accessKey) {
      setStatusBox(loginStatus, "Enter both email and access key.", "error");
      return;
    }

    if (btn) btn.disabled = true;
    setStatusBox(loginStatus, "Verifying access key...", "ok");
    try {
      const data = await postToAppsScript({ action: "verify_client_key", email, accessKey });
      const session = {
        email: data.email || email,
        plan: data.plan || "standard",
        status: data.status || "active",
        batchCap: Number(data.batchCap) || getPlanLimit(data.plan).maxInvoices,
        tatHours: Number(data.tatHours) || 6,
        verifiedAt: new Date().toISOString()
      };
      writeClientSession(session);
      applyClientSession(session);
      const keyEl = document.getElementById("clientAccessKey");
      if (keyEl) keyEl.value = "";
      setStatusBox(loginStatus, `Unlocked ${session.email}.`, "ok");
    } catch (err) {
      clearClientSession();
      applyClientSession(null);
      setStatusBox(loginStatus, err.message, "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Admin HITL Queue auth & provisioning
  const adminAuthBox = document.getElementById("adminAuthBox");
  const adminLoginForm = document.getElementById("adminLoginForm");
  const adminPasscodeInput = document.getElementById("adminPasscode");
  const adminStatus = document.getElementById("adminStatus");
  const adminProvisionSection = document.getElementById("adminProvisionSection");
  const adminQueueSection = document.getElementById("adminQueueSection");
  const provisionClientForm = document.getElementById("provisionClientForm");
  const provisionStatus = document.getElementById("provisionStatus");
  const provisionOutputBox = document.getElementById("provisionOutputBox");
  const provisionInviteText = document.getElementById("provisionInviteText");
  const copyInviteBtn = document.getElementById("copyInviteBtn");
  const lockAdminBtn = document.getElementById("lockAdminBtn");

  function setAdminUnlocked(unlocked) {
    if (adminAuthBox) adminAuthBox.hidden = unlocked;
    if (adminProvisionSection) adminProvisionSection.hidden = !unlocked;
    if (adminQueueSection) adminQueueSection.hidden = !unlocked;
  }

  function getSavedAdminPasscode() {
    try { return sessionStorage.getItem(STORAGE_KEYS.ADMIN_PASSCODE) || ""; }
    catch { return ""; }
  }

  function saveAdminPasscode(code) {
    try { sessionStorage.setItem(STORAGE_KEYS.ADMIN_PASSCODE, code); } catch {}
  }

  function clearAdminPasscode() {
    try { sessionStorage.removeItem(STORAGE_KEYS.ADMIN_PASSCODE); } catch {}
  }

  setAdminUnlocked(Boolean(getSavedAdminPasscode()));

  lockAdminBtn?.addEventListener("click", () => {
    clearAdminPasscode();
    setAdminUnlocked(false);
    setActiveTab("admin");
    setStatusBox(adminStatus, "Admin locked.", "ok");
  });

  adminLoginForm?.addEventListener("submit", async e => {
    e.preventDefault();
    setActiveTab("admin");
    const passcode = (adminPasscodeInput?.value || "").trim();
    const btn = adminLoginForm.querySelector('button[type="submit"]');
    if (!passcode) {
      setStatusBox(adminStatus, "Enter ADMIN_PASSCODE.", "error");
      return;
    }

    if (btn) btn.disabled = true;
    setStatusBox(adminStatus, "Verifying admin passcode...", "ok");
    try {
      await postToAppsScript({ action: "verify_admin", adminPasscode: passcode });
      saveAdminPasscode(passcode);
      if (adminPasscodeInput) adminPasscodeInput.value = "";
      setAdminUnlocked(true);
      setStatusBox(adminStatus, "Admin unlocked.", "ok");
    } catch (err) {
      clearAdminPasscode();
      setAdminUnlocked(false);
      setActiveTab("admin");
      setStatusBox(adminStatus, err.message || "Unauthorized", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  provisionClientForm?.addEventListener("submit", async e => {
    e.preventDefault();
    const adminPasscode = getSavedAdminPasscode();
    if (!adminPasscode) {
      setAdminUnlocked(false);
      setStatusBox(adminStatus, "Session expired. Re-enter ADMIN_PASSCODE.", "error");
      return;
    }

    const email = (document.getElementById("provEmail")?.value || "").trim().toLowerCase();
    const plan = document.getElementById("provPlan")?.value || "monthly_850";
    const status = document.getElementById("provStatus")?.value || "active";
    const accessKey = (document.getElementById("provKey")?.value || "").trim().toUpperCase();
    const rotateKey = Boolean(document.getElementById("provRotateKey")?.checked);

    setStatusBox(provisionStatus, "Provisioning client key...", "ok");
    try {
      const res = await postToAppsScript({
        action: "provision_client",
        adminPasscode,
        email,
        plan,
        status,
        accessKey,
        rotateKey
      });
      setStatusBox(provisionStatus, `Saved ${res.email} (${res.plan}, cap ${res.batchCap}/batch).`, "ok");
      if (provisionInviteText && provisionOutputBox) {
        provisionInviteText.value = res.inviteText || "";
        provisionOutputBox.hidden = false;
      }
    } catch (err) {
      setStatusBox(provisionStatus, err.message, "error");
    }
  });

  copyInviteBtn?.addEventListener("click", async () => {
    if (!provisionInviteText?.value) return;
    try {
      await navigator.clipboard.writeText(provisionInviteText.value);
      setStatusBox(provisionStatus, "Invite copied.", "ok");
    } catch {
      setStatusBox(provisionStatus, "Select and copy the invite text manually.", "error");
    }
  });

  // Supplier Directory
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
    const supIdEl = document.getElementById("supId");
    if (supIdEl) supIdEl.value = "";
    setStatusBox(supplierStatus, `Saved ${entry.vendor} (${entry.optInState}).`, "ok");
  });

  suppliersBody?.addEventListener("click", e => {
    const fillId = e.target.dataset?.fillSup;
    const delId = e.target.dataset?.delSup;
    if (fillId) applySupplierToClaim(suppliers.find(s => s.id === fillId));
    else if (delId) {
      suppliers = suppliers.filter(s => s.id !== delId);
      saveSuppliers(suppliers);
      renderSuppliers();
    }
  });

  claimSupplierSelect?.addEventListener("change", () => {
    applySupplierToClaim(suppliers.find(s => s.id === claimSupplierSelect.value));
  });

  renderSuppliers();

  // PDF Proxy scan
  async function runPdfScan() {
    const activeTier = window.vcaActiveSession?.plan || tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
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
    if (amounts.length) latestScanSummary = `PDF amounts=[${amounts.join(", ")}]`;
    if (pdfScanOutput) pdfScanOutput.textContent = JSON.stringify(results, null, 2);
    return results;
  }

  scanPdfBtn?.addEventListener("click", async () => {
    try { await runPdfScan(); }
    catch (err) { if (pdfScanOutput) pdfScanOutput.textContent = `PDF scan error: ${err.message}`; }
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
    if (amountEl && maxAmt) amountEl.value = maxAmt.toFixed(2);
    const line = `PDF (${first.file}) amounts: [${amounts.join(", ")}]`;
    if (notesEl) notesEl.value = notesEl.value ? `${notesEl.value}\n${line}` : line;
  });

  scanBtn?.addEventListener("click", async () => {
    const activeTier = window.vcaActiveSession?.plan || tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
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
      if (!pdfFiles.length && !csvFiles.length) throw new Error("Select a PDF, a CSV, or both first.");
      const csvRows = (report.csv || []).reduce((s, x) => s + (x.rowCount || 0), 0);
      const csvTotal = (report.csv || []).reduce((s, x) => s + (x.totalAmount || 0), 0);
      const amounts = (report.pdf || []).flatMap(r => r.signals?.amounts_found || []);
      latestScanSummary = `CSV rows=${csvRows}, CSV total=$${csvTotal.toFixed(2)}, PDF amounts=[${amounts.join(", ") || "none"}]`;
      if (scanOutput) scanOutput.textContent = JSON.stringify(report, null, 2);
    } catch (err) {
      if (scanOutput) scanOutput.textContent = `Scan error: ${err.message}`;
    }
  });

  // Claim / Onboarding submission
  form?.addEventListener("submit", async e => {
    e.preventDefault();
    try {
      const tier = window.vcaActiveSession?.plan || tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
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

      const supplierOptInConfirmed = Boolean(document.getElementById("claimOptInConfirmed")?.checked);
      const finalSaleAcknowledged = Boolean(document.getElementById("claimFinalSaleAck")?.checked);
      if (!finalSaleAcknowledged) throw new Error("Final-sale disclosure must be checked.");
      if (tier === VCA_CONFIG.TIERS.MANAGED_8500 && !supplierOptInConfirmed) {
        throw new Error("$8,500/yr Managed tier requires verified supplier opt-in & ESP attestation.");
      }

      const optInSourceInput = (document.getElementById("claimOptInSource")?.value || "").trim();
      const baseSummary = (document.getElementById("claimNotes")?.value || "").trim();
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
        clientEmail: (window.vcaActiveSession?.email || document.getElementById("clientEmail")?.value || "").trim(),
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
