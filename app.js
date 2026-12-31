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

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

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

function buildFindingsFromCsv(parsedFiles) {
  const findings = [];
  const seenRefs = new Map();

  parsedFiles.forEach(fileObj => {
    const headers = fileObj.headers || [];
    const vendorKey = headers.find(h => /vendor|supplier|name/i.test(h));
    const refKey = headers.find(h => /ref|invoice|inv|doc|memo|po/i.test(h));
    const amtKey = headers.find(h => /amount|total|balance|claim/i.test(h));

    (fileObj.rows || []).forEach((row, idx) => {
      const vendor = (vendorKey ? row[vendorKey] : "") || fileObj.file || "Vendor";
      const ref = (refKey ? row[refKey] : "") || `ROW-${idx + 1}`;
      const amount = amtKey ? (parseFloat(String(row[amtKey]).replace(/[^0-9.-]/g, "")) || 0) : 0;
      const key = `${vendor.toLowerCase()}|${ref.toLowerCase()}`;

      let type = "Unit Price Overcharge";
      if (amount < 0 || /credit|cm/i.test(ref)) type = "Unapplied Credit";
      else if (seenRefs.has(key)) type = "Duplicate Payment";

      seenRefs.set(key, true);
      if (amount !== 0 || type === "Duplicate Payment") {
        findings.push({
          id: `f_${fileObj.file}_${idx}`,
          vendor,
          ref,
          type,
          amount: Math.abs(amount)
        });
      }
    });
  });

  return findings;
}

async function scanPdfInvoice(file) {
  const formData = new FormData();
  formData.append("file", file);

  const headers = {};
  const sessionKey = window.vcaActiveSession?.accessKey || sessionStorage.getItem("vca_pdf_access_key") || "";
  if (sessionKey) headers["X-Access-Key"] = sessionKey;

  const res = await fetch(`${VCA_CONFIG.PDF_SCANNER_URL}/scan-pdf`, {
    method: "POST",
    headers,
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
  sessionStorage.removeItem("vca_pdf_access_key");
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
  const csvInput = document.getElementById("csvInput");
  const csvUploadStatus = document.getElementById("csvUploadStatus");
  const findingsBody = document.getElementById("findingsBody");
  const breakdownChart = document.getElementById("breakdownChart");
  const form = document.getElementById("onboardingForm") || document.getElementById("claimForm");
  const submitOutput = document.getElementById("submitOutput");
  const claimStatus = document.getElementById("claimStatus");
  const draftOutput = document.getElementById("draftOutput");

  let latestScanSummary = "";
  let latestScannedCount = 0;
  let latestPdfResults = [];
  let findings = [];
  let activeFindingFilter = "all";
  let suppliers = loadSuppliers();

  // Portal tab switching
  const tabButtons = document.querySelectorAll(".tab[data-tab]");
  const panels = document.querySelectorAll("section[data-panel]");
  function setActiveTab(target) {
    tabButtons.forEach(b => b.classList.toggle("active", b.dataset.tab === target));
    panels.forEach(p => { p.hidden = p.dataset.panel !== target; });
  }
  tabButtons.forEach(btn => btn.addEventListener("click", () => setActiveTab(btn.dataset.tab)));

  // KPI & breakdown chart
  function renderSummaryAndChart() {
    const tier = window.vcaActiveSession?.plan || tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
    const limit = getPlanLimit(tier);
    const gross = findings.reduce((s, f) => s + (Number(f.amount) || 0), 0);
    const fee = gross * limit.feeRate;
    const net = gross - fee;

    const kpiScanned = document.getElementById("kpiScanned");
    const kpiFindings = document.getElementById("kpiFindings");
    const kpiGross = document.getElementById("kpiGross");
    const kpiFee = document.getElementById("kpiFee");
    const kpiNet = document.getElementById("kpiNet");

    if (kpiScanned) kpiScanned.textContent = String(latestScannedCount);
    if (kpiFindings) kpiFindings.textContent = String(findings.length);
    if (kpiGross) kpiGross.textContent = `USD ${gross.toFixed(2)}`;
    if (kpiFee) kpiFee.textContent = `USD ${fee.toFixed(2)} (${(limit.feeRate * 100).toFixed(1)}%)`;
    if (kpiNet) kpiNet.textContent = `USD ${net.toFixed(2)}`;

    if (!breakdownChart) return;
    const categories = [
      { label: "Duplicates", type: "Duplicate Payment", color: "#10b981" },
      { label: "Credits", type: "Unapplied Credit", color: "#34d399" },
      { label: "Overcharges", type: "Unit Price Overcharge", color: "#f59e0b" }
    ];
    const totals = categories.map(c => ({
      ...c,
      total: findings.filter(f => f.type === c.type).reduce((s, f) => s + (Number(f.amount) || 0), 0)
    }));
    const maxVal = Math.max(1, ...totals.map(t => t.total));

    breakdownChart.innerHTML = totals.map((t, i) => {
      const y = 20 + i * 44;
      const width = Math.round((t.total / maxVal) * 300);
      return `
        <text x="10" y="${y + 16}" fill="#cbd5e1" font-size="12">${escapeHtml(t.label)}</text>
        <rect x="115" y="${y}" width="${Math.max(4, width)}" height="24" rx="5" fill="${t.color}" />
        <text x="${125 + Math.max(4, width)}" y="${y + 16}" fill="#94a3b8" font-size="12">$${t.total.toFixed(0)}</text>
      `;
    }).join("");
  }

  function renderFindings() {
    if (!findingsBody) return;
    const rows = activeFindingFilter === "all"
      ? findings
      : findings.filter(f => f.type === activeFindingFilter);

    findingsBody.innerHTML = rows.length
      ? rows.map((f, i) => `
          <tr>
            <td><strong>${escapeHtml(f.vendor)}</strong></td>
            <td>${escapeHtml(f.ref)}</td>
            <td><span class="pill">${escapeHtml(f.type)}</span></td>
            <td>$${(Number(f.amount) || 0).toFixed(2)}</td>
            <td><button type="button" class="btn ghost sm" data-use-finding="${i}">Load Claim</button></td>
          </tr>
        `).join("")
      : `<tr><td colspan="5" class="muted">No findings for this filter yet.</td></tr>`;

    renderSummaryAndChart();
  }

  document.querySelectorAll(".chart-filter").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".chart-filter").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      activeFindingFilter = btn.dataset.filter || "all";
      renderFindings();
    });
  });

  findingsBody?.addEventListener("click", e => {
    const idx = Number(e.target.dataset?.useFinding);
    const rows = activeFindingFilter === "all"
      ? findings
      : findings.filter(f => f.type === activeFindingFilter);
    const item = rows[idx];
    if (!item) return;
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    setVal("claimVendor", item.vendor);
    setVal("claimRef", item.ref);
    setVal("claimType", item.type);
    setVal("claimAmount", (Number(item.amount) || 0).toFixed(2));
  });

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
      invoiceCapBadge.textContent = `Batch limit: ${cap} · ${limit.tatHours}h TAT`;
    }
    renderSummaryAndChart();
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
        accessKey: data.pdfAccessKey || accessKey,
        verifiedAt: new Date().toISOString()
      };
      if (data.pdfAccessKey) sessionStorage.setItem("vca_pdf_access_key", data.pdfAccessKey);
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

  // Admin HITL Queue auth, provisioning & claims table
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
  const refreshClaimsBtn = document.getElementById("refreshClaimsBtn");
  const adminClaimsBody = document.getElementById("adminClaimsBody");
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

  async function loadAdminClaims() {
    const adminPasscode = getSavedAdminPasscode();
    if (!adminPasscode || !adminClaimsBody) return;
    try {
      const data = await postToAppsScript({ action: "list_claims", adminPasscode });
      const claims = Array.isArray(data.claims) ? data.claims : [];
      adminClaimsBody.innerHTML = claims.length
        ? claims.map(c => `
            <tr>
              <td><code>${escapeHtml(c.id || c.claimRef || "-")}</code></td>
              <td>${escapeHtml(c.clientEmail || "-")}</td>
              <td><strong>${escapeHtml(c.supplierName || "-")}</strong><br><span class="muted">${escapeHtml(c.supplierEmail || "")}</span></td>
              <td>$${(Number(c.amount) || 0).toFixed(2)}</td>
              <td><span class="pill">${escapeHtml(c.status || "pending_review")}</span></td>
              <td class="actions-cell">
                <button type="button" class="btn sm" data-claim-action="approved" data-claim-id="${escapeHtml(c.id || "")}">Approve</button>
                <button type="button" class="btn ghost sm" data-claim-action="rejected" data-claim-id="${escapeHtml(c.id || "")}">Reject</button>
              </td>
            </tr>
          `).join("")
        : `<tr><td colspan="6" class="muted">No claims queued yet.</td></tr>`;
    } catch (err) {
      adminClaimsBody.innerHTML = `<tr><td colspan="6" class="muted">${escapeHtml(err.message)}</td></tr>`;
    }
  }

  setAdminUnlocked(Boolean(getSavedAdminPasscode()));
  if (getSavedAdminPasscode()) loadAdminClaims();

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
      await loadAdminClaims();
    } catch (err) {
      clearAdminPasscode();
      setAdminUnlocked(false);
      setActiveTab("admin");
      setStatusBox(adminStatus, err.message || "Unauthorized", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  refreshClaimsBtn?.addEventListener("click", loadAdminClaims);

  adminClaimsBody?.addEventListener("click", async e => {
    const btn = e.target.closest("button[data-claim-action]");
    if (!btn) return;
    const claimId = btn.dataset.claimId;
    const decision = btn.dataset.claimAction;
    const adminPasscode = getSavedAdminPasscode();
    if (!claimId || !adminPasscode) return;

    try {
      await postToAppsScript({ action: "update_claim_status", adminPasscode, claimId, status: decision });
      setStatusBox(adminStatus, `Claim ${claimId} marked ${decision}.`, "ok");
      await loadAdminClaims();
    } catch (err) {
      setStatusBox(adminStatus, err.message, "error");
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
          <td><strong>${escapeHtml(s.vendor)}</strong></td>
          <td>${escapeHtml(s.email || "-")}</td>
          <td>${escapeHtml(s.note || "-")}</td>
          <td>${escapeHtml(s.alias || "-")}</td>
          <td><span class="pill">${escapeHtml(s.optInState || "attested_opt_in")}</span></td>
          <td class="actions-cell">
            <button type="button" class="btn ghost sm" data-fill-sup="${escapeHtml(s.id)}">Use</button>
            <button type="button" class="btn ghost sm" data-del-sup="${escapeHtml(s.id)}">Remove</button>
          </td>
        </tr>
      `).join("");
    }
    if (claimSupplierSelect) {
      const current = claimSupplierSelect.value;
      claimSupplierSelect.innerHTML = `<option value="">-- Optional --</option>` +
        suppliers.map(s => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.vendor)} (${escapeHtml(s.optInState || "attested_opt_in")})</option>`).join("");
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
  renderFindings();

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
    renderSummaryAndChart();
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
    const amounts = (first.signals?.amounts_found || []).map(a => parseFloat(String(a).replace(/[^0-9.-]/g, "")) || 0);
    const maxAmt = amounts.length ? Math.max(...amounts) : null;
    const amountEl = document.getElementById("claimAmount");
    const notesEl = document.getElementById("claimNotes");
    if (amountEl && maxAmt) amountEl.value = maxAmt.toFixed(2);
    const line = `PDF (${first.file}) amounts: [${(first.signals?.amounts_found || []).join(", ")}]`;
    if (notesEl) notesEl.value = notesEl.value ? `${notesEl.value}\n${line}` : line;
  });

  async function parseSelectedCsvs() {
    const csvFiles = Array.from(csvInput?.files || []);
    if (!csvFiles.length) return [];
    const parsed = [];
    for (const f of csvFiles) parsed.push({ file: f.name, ...parseCsvText(await f.text()) });
    return parsed;
  }

  csvInput?.addEventListener("change", async () => {
    try {
      const parsed = await parseSelectedCsvs();
      const csvRows = parsed.reduce((s, x) => s + (x.rowCount || 0), 0);
      findings = buildFindingsFromCsv(parsed);
      latestScannedCount = Math.max(latestScannedCount, csvRows);
      renderFindings();
      setStatusBox(csvUploadStatus, `Loaded ${csvRows} CSV rows (${findings.length} findings).`, "ok");
    } catch (err) {
      setStatusBox(csvUploadStatus, err.message, "error");
    }
  });

  scanBtn?.addEventListener("click", async () => {
    const activeTier = window.vcaActiveSession?.plan || tierSelect?.value || VCA_CONFIG.TIERS.STANDARD;
    const pdfFiles = Array.from(document.getElementById("pdfInput")?.files || []);
    const csvFiles = Array.from(csvInput?.files || []);
    const report = {};
    try {
      if (scanOutput) { scanOutput.hidden = false; scanOutput.textContent = "Scanning..."; }
      if (csvFiles.length) {
        const parsed = await parseSelectedCsvs();
        const csvRows = parsed.reduce((s, x) => s + (x.rowCount || 0), 0);
        enforceBatchCap(activeTier, csvRows);
        findings = buildFindingsFromCsv(parsed);
        latestScannedCount = csvRows;
        renderFindings();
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
      renderSummaryAndChart();
    } catch (err) {
      if (scanOutput) { scanOutput.hidden = false; scanOutput.textContent = `Scan error: ${err.message}`; }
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
      const claimAlias = (document.getElementById("claimAlias")?.value || "").trim();
      const claimRef = (document.getElementById("claimRef")?.value || "").trim();
      const claimProofRef = (document.getElementById("claimProofRef")?.value || "").trim();
      const claimType = document.getElementById("claimType")?.value || "Duplicate Payment";
      const claimCurrency = (document.getElementById("claimCurrency")?.value || "USD").trim().toUpperCase();
      const claimAmount = Number(document.getElementById("claimAmount")?.value || 0);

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
        claimRef,
        proofRef: claimProofRef,
        issueType: claimType,
        currency: claimCurrency,
        amount: claimAmount,
        replyToEmail: claimAlias,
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

      if (draftOutput) { draftOutput.hidden = false; draftOutput.textContent = buildClientForwardableDraft(payload); }
      if (submitOutput) { submitOutput.hidden = false; submitOutput.textContent = "Submitting to Apps Script..."; }
      setStatusBox(claimStatus, "Submitting claim to OnboardingLog...", "ok");

      const result = await postToAppsScript(payload);
      if (submitOutput) submitOutput.textContent = JSON.stringify(result, null, 2);
      setStatusBox(claimStatus, `Claim logged (${planLimit.tatHours}h TAT SLA).`, "ok");
    } catch (err) {
      if (submitOutput) { submitOutput.hidden = false; submitOutput.textContent = `Error: ${err.message}`; }
      setStatusBox(claimStatus, err.message, "error");
    }
  });
});
