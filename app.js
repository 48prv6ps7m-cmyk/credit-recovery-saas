
    /* VendorCredit AI — Portal & Scanner Client (app.js) */
(function () {
  "use strict";

  const VCA_CONFIG = Object.freeze({
    API_URL:
      window.VCA_API_URL ||
      "https://script.google.com/macros/s/AKfycbwVr53PHsnFqpmntv2ykPdIlvveLfnkpk2ah0sfXphEciTaB2Fj9EARsLZqpgF6VRSIKg/exec",
    PDF_SCANNER_URL:
      window.VCA_PDF_SCANNER_URL ||
      "https://vca-pdf-proxy.eushanemckenzie17.workers.dev/scan-pdf",
    FLY_SCANNER_URL:
      window.VCA_FLY_SCANNER_URL ||
      "https://credit-recovery-saas.fly.dev/scan-pdf",
    PORTAL_URL: "https://vendorcreditai.online/portal.html",
    PDF_ACCESS_KEY: window.VCA_PDF_ACCESS_KEY || "",
    STORAGE_KEYS: {
      SESSION: "vca_session_v1",
      SUPPLIERS: "vca_suppliers_v1",
      CLAIMS_CACHE: "vca_claims_cache_v1",
      ADMIN_PASS: "vca_admin_pass_v1",
    },
  });

  const PLAN_META = Object.freeze({
    sprint_0: { label: "Audit Sprint", feeRate: 0.0, batchLimit: 250, isSprint: true },
    sprint_299: { label: "AP Recovery Sprint", feeRate: 0.0, batchLimit: 250, isSprint: true },
    monthly_850: { label: "Monthly Recovery", feeRate: 0.1, batchLimit: 500, isSprint: false },
    annual_8500: { label: "Annual Recovery", feeRate: 0.075, batchLimit: 500, isSprint: false },
    enterprise: { label: "Enterprise", feeRate: 0.075, batchLimit: 2000, isSprint: false },
  });

  const state = {
    session: loadJson(VCA_CONFIG.STORAGE_KEYS.SESSION, null),
    suppliers: loadJson(VCA_CONFIG.STORAGE_KEYS.SUPPLIERS, []),
    claims: loadJson(VCA_CONFIG.STORAGE_KEYS.CLAIMS_CACHE, []),
    adminPasscode: sessionStorage.getItem(VCA_CONFIG.STORAGE_KEYS.ADMIN_PASS) || "",
    findings: [],
    activeFilter: "all",
    latestPdfScanResults: [],
  };

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota errors
    }
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function setStatus(id, message, type) {
    const el = byId(id);
    if (!el) return;
    el.textContent = message;
    el.dataset.type = type || "ok";
    el.style.display = message ? "block" : "none";
  }

  function parseMoneyToken(val) {
    if (typeof val === "number") return Number.isFinite(val) ? val : null;
    if (typeof val !== "string") return null;
    const cleaned = val.replace(/[^0-9.-]/g, "");
    const num = Number.parseFloat(cleaned);
    return Number.isFinite(num) ? num : null;
  }

  function roundCents(num) {
    return Math.round((num + Number.EPSILON) * 100) / 100;
  }

  function formatMoney(amount, currency = "USD") {
    const safe = Number.isFinite(amount) ? amount : 0;
    return `${escapeHtml(currency)} ${safe.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }

  function getActiveBatchLimit() {
    const sessionLimit = Number(state.session?.batchCap);
    if (Number.isFinite(sessionLimit) && sessionLimit > 0) return sessionLimit;
    const planKey = state.session?.plan || "sprint_0";
    return (PLAN_META[planKey] || PLAN_META.sprint_0).batchLimit;
  }

  function checkBatchCap(count, label, statusId) {
    const limit = getActiveBatchLimit();
    if (count > limit) {
      setStatus(
        statusId,
        `${label} count (${count}) exceeds your per-upload batch limit (${limit}). Split into smaller batches or upgrade your plan.`,
        "error"
      );
      return false;
    }
    return true;
  }

  function parseCsvLine(line) {
    const result = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i += 1;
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

  function findHeaderIndex(headers, candidates) {
    const lower = headers.map((h) => String(h || "").toLowerCase().trim());
    for (const c of candidates) {
      const exact = lower.indexOf(c);
      if (exact !== -1) return exact;
    }
    for (const c of candidates) {
      const partial = lower.findIndex((h) => h.includes(c));
      if (partial !== -1) return partial;
    }
    return -1;
  }

  async function apiPost(payload) {
    const res = await fetch(VCA_CONFIG.API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true) {
      throw new Error((data && data.error) || `Request failed (${res.status})`);
    }
    return data;
  }

  /* ---------------- Tabs & Auth ---------------- */

  function switchTab(tabName) {
    document.querySelectorAll(".tab[data-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === tabName);
    });
    document.querySelectorAll("section[data-panel]").forEach((panel) => {
      panel.hidden = panel.dataset.panel !== tabName;
    });
    if (tabName === "admin" && state.adminPasscode) {
      verifyAndUnlockAdmin(state.adminPasscode);
    }
  }

  function syncPortalAuthUI() {
    const loginBox = byId("clientLoginBox");
    const workspace = byId("clientWorkspace");
    const session = state.session;

    if (session && session.email && session.accessKey) {
      if (loginBox) loginBox.hidden = true;
      if (workspace) workspace.hidden = false;

      const planKey = session.plan || "monthly_850";
      const planMeta = PLAN_META[planKey] || PLAN_META.monthly_850;
      const batchLimit = getActiveBatchLimit();
      const badge = byId("activeClientBadge");
      const capBadge = byId("invoiceCapBadge");
      const espBadge = byId("espCapBadge");
      const notice = byId("sprintScopeNotice");

      if (badge) badge.textContent = `${session.email} (${planKey})`;
      if (capBadge) capBadge.textContent = `Batch limit: ${batchLimit} · 6h TAT`;
      if (espBadge) {
        espBadge.textContent = planMeta.isSprint
          ? "Outreach: Upgrade Required"
          : "Outreach: Opt-In Verified";
      }
      if (notice) notice.hidden = !planMeta.isSprint;
    } else {
      if (loginBox) loginBox.hidden = false;
      if (workspace) workspace.hidden = true;
    }

    updateSummaryCards();
  }

  async function handleClientLogin(e) {
    e.preventDefault();
    const email = (byId("clientEmail")?.value || "").trim().toLowerCase();
    const accessKey = (byId("clientAccessKey")?.value || "").trim();
    if (!email || !accessKey) return;

    if (!VCA_CONFIG.API_URL) {
      setStatus("clientLoginStatus", "API_URL is not configured.", "error");
      return;
    }

    try {
      const data = await apiPost({
        action: "verify_client_key",
        email,
        access_key: accessKey,
      });
      state.session = {
        email: data.email || email,
        accessKey,
        plan: data.plan || "monthly_850",
        batchCap: Number(data.batch_cap) || 500,
      };
      saveJson(VCA_CONFIG.STORAGE_KEYS.SESSION, state.session);
      setStatus("clientLoginStatus", "", "ok");
      syncPortalAuthUI();
    } catch (err) {
      state.session = null;
      localStorage.removeItem(VCA_CONFIG.STORAGE_KEYS.SESSION);
      setStatus("clientLoginStatus", err.message || "Invalid email or access key.", "error");
    }
  }

  function handleClientSignOut() {
    state.session = null;
    localStorage.removeItem(VCA_CONFIG.STORAGE_KEYS.SESSION);
    syncPortalAuthUI();
  }

  function showAdminUnlocked() {
    const authBox = byId("adminAuthBox");
    const provSec = byId("adminProvisionSection");
    const queueSec = byId("adminQueueSection");
    if (authBox) authBox.hidden = true;
    if (provSec) provSec.hidden = false;
    if (queueSec) queueSec.hidden = false;
  }

  function handleAdminLock() {
    state.adminPasscode = "";
    sessionStorage.removeItem(VCA_CONFIG.STORAGE_KEYS.ADMIN_PASS);
    const authBox = byId("adminAuthBox");
    const provSec = byId("adminProvisionSection");
    const queueSec = byId("adminQueueSection");
    if (authBox) authBox.hidden = false;
    if (provSec) provSec.hidden = true;
    if (queueSec) queueSec.hidden = true;
    setStatus("adminStatus", "Queue locked.", "ok");
  }

  async function verifyAndUnlockAdmin(pass) {
    try {
      await apiPost({ action: "verify_admin", admin_passcode: pass });
      state.adminPasscode = pass;
      sessionStorage.setItem(VCA_CONFIG.STORAGE_KEYS.ADMIN_PASS, pass);
      showAdminUnlocked();
      setStatus("adminStatus", "Operations queue unlocked.", "ok");
      await refreshClaimsQueue();
    } catch (err) {
      handleAdminLock();
      setStatus("adminStatus", err.message || "Unauthorized.", "error");
    }
  }

  async function handleAdminLogin(e) {
    e.preventDefault();
    const pass = (byId("adminPasscode")?.value || "").trim();
    if (!pass) return;
    await verifyAndUnlockAdmin(pass);
  }

  /* ---------------- Summary & Chart ---------------- */

  function updateSummaryCards() {
    const planKey = state.session?.plan || "sprint_0";
    const meta = PLAN_META[planKey] || PLAN_META.sprint_0;
    const totalCredits = state.findings.reduce((sum, f) => sum + (Number(f.amount) || 0), 0);
    const fee = roundCents(totalCredits * meta.feeRate);
    const net = roundCents(totalCredits - fee);

    if (byId("kpiScanned")) byId("kpiScanned").textContent = String(state.findings.length);
    if (byId("kpiFindings")) byId("kpiFindings").textContent = String(state.findings.length);
    if (byId("kpiGross")) byId("kpiGross").textContent = formatMoney(totalCredits);
    if (byId("kpiFee")) {
      byId("kpiFee").textContent = `${formatMoney(fee)} (${(meta.feeRate * 100).toFixed(1)}%)`;
    }
    if (byId("kpiNet")) byId("kpiNet").textContent = formatMoney(net);

    renderBreakdownChart();
  }

  function renderBreakdownChart() {
    const svg = byId("breakdownChart");
    if (!svg) return;
    const totals = {
      "Duplicate Payment": 0,
      "Unapplied Credit": 0,
      "Unit Price Overcharge": 0,
    };
    for (const f of state.findings) {
      if (f.category in totals) totals[f.category] += Number(f.amount) || 0;
    }
    const maxVal = Math.max(1, ...Object.values(totals));
    const colors = {
      "Duplicate Payment": "#10b981",
      "Unapplied Credit": "#34d399",
      "Unit Price Overcharge": "#f59e0b",
    };
    const entries = Object.entries(totals);
    svg.innerHTML = entries
      .map(([label, val], idx) => {
        const y = 22 + idx * 46;
        const width = Math.round((val / maxVal) * 280);
        return `
          <text x="8" y="${y + 16}" fill="#cbd5e1" font-size="13">${escapeHtml(label)}</text>
          <rect x="190" y="${y}" width="${Math.max(2, width)}" height="24" rx="5" fill="${colors[label]}" />
          <text x="${198 + Math.max(2, width)}" y="${y + 16}" fill="#f8fafc" font-size="12">$${val.toFixed(2)}</text>
        `;
      })
      .join("");
  }

  /* ---------------- Suppliers ---------------- */

  function syncSupplierSelect() {
    const sel = byId("claimSupplierSelect");
    if (!sel) return;
    sel.innerHTML =
      '<option value="">-- Optional --</option>' +
      state.suppliers
        .map(
          (s, i) =>
            `<option value="${i}">${escapeHtml(s.vendor)} (${escapeHtml(s.email || "no email")})</option>`
        )
        .join("");
  }

  function renderSuppliers() {
    const body = byId("suppliersBody");
    if (!body) return;
    if (!state.suppliers.length) {
      body.innerHTML = '<tr><td colspan="6" class="muted">No saved suppliers yet.</td></tr>';
      syncSupplierSelect();
      return;
    }
    body.innerHTML = state.suppliers
      .map(
        (s, idx) => `
        <tr>
          <td><strong>${escapeHtml(s.vendor)}</strong></td>
          <td>${escapeHtml(s.email || "")}</td>
          <td>${escapeHtml(s.note || "")}</td>
          <td>${escapeHtml(s.alias || "")}</td>
          <td>${escapeHtml(s.optInState || "attested_opt_in")}</td>
          <td class="actions-cell">
            <button type="button" class="btn ghost sm" data-edit-sup="${idx}">Edit</button>
            <button type="button" class="btn ghost sm" data-del-sup="${idx}">Delete</button>
          </td>
        </tr>`
      )
      .join("");
    syncSupplierSelect();
  }

  function handleSaveSupplier(e) {
    e.preventDefault();
    const idRaw = byId("supId")?.value || "";
    const vendor = (byId("supVendor")?.value || "").trim();
    if (!vendor) return;

    const record = {
      vendor,
      email: (byId("supEmail")?.value || "").trim(),
      note: (byId("supNote")?.value || "").trim(),
      alias: (byId("supAlias")?.value || "").trim(),
      currency: (byId("supCurrency")?.value || "USD").trim().toUpperCase() || "USD",
      optInState: byId("supOptInState")?.value || "attested_opt_in",
    };

    if (idRaw !== "" && state.suppliers[Number(idRaw)]) {
      state.suppliers[Number(idRaw)] = record;
    } else {
      state.suppliers.push(record);
    }

    saveJson(VCA_CONFIG.STORAGE_KEYS.SUPPLIERS, state.suppliers);
    byId("supplierForm")?.reset();
    if (byId("supId")) byId("supId").value = "";
    if (byId("supCurrency")) byId("supCurrency").value = "USD";
    setStatus("supplierStatus", `Saved supplier "${vendor}".`, "ok");
    renderSuppliers();
  }

  /* ---------------- Scanner & Discrepancy Logic ---------------- */

  function pickDiscrepancyAmount(scanItem, options = {}) {
    const mode = options.mode || "line_overcharge";
    if (!scanItem || typeof scanItem !== "object") return null;

    const direct = [
      scanItem.discrepancy_amount,
      scanItem.claim_amount,
      scanItem.overcharge_amount,
      scanItem.discrepancy?.amount,
    ];
    for (const c of direct) {
      const p = parseMoneyToken(c);
      if (p !== null && p > 0) return roundCents(p);
    }

    const preview = typeof scanItem.preview === "string" ? scanItem.preview : "";
    const gaps = [];

    const rowRegex =
      /^.+?\s+(\d+(?:\.\d+)?)\s+\$?([0-9,]+\.\d{2})\s+\$?([0-9,]+\.\d{2})\s*$/gm;
    let lineOverchargeTotal = 0;
    let matchedLines = 0;
    let m;
    while ((m = rowRegex.exec(preview)) !== null) {
      const qty = Number.parseFloat(m[1]);
      const unit = parseMoneyToken(m[2]);
      const listed = parseMoneyToken(m[3]);
      if (Number.isFinite(qty) && unit !== null && listed !== null) {
        const diff = roundCents(Math.abs(listed - roundCents(qty * unit)));
        if (diff >= 0.01) {
          lineOverchargeTotal = roundCents(lineOverchargeTotal + diff);
          matchedLines += 1;
        }
      }
    }
    if (matchedLines > 0) gaps.push({ kind: "line_overcharge", amount: lineOverchargeTotal });

    const sub = preview.match(/Subtotal:\s*\$?([0-9,]+\.\d{2})/i);
    const tax = preview.match(/(?:GCT|Tax)[^:\n]*:\s*\$?([0-9,]+\.\d{2})/i);
    const tot = preview.match(/Total Due[^:\n]*:\s*\$?([0-9,]+\.\d{2})/i);
    if (sub && tax && tot) {
      const gap = roundCents(
        Math.abs(
          parseMoneyToken(tot[1]) -
            roundCents(parseMoneyToken(sub[1]) + parseMoneyToken(tax[1]))
        )
      );
      if (gap >= 0.01) gaps.push({ kind: "total_gap", amount: gap });
    }

    if (mode === "total_gap") {
      return (gaps.find((g) => g.kind === "total_gap") || gaps[0])?.amount ?? null;
    }
    if (mode === "max_gap") {
      return gaps.length ? Math.max(...gaps.map((g) => g.amount)) : null;
    }
    return (gaps.find((g) => g.kind === "line_overcharge") || gaps[0])?.amount ?? null;
  }

  function extractInvoiceMetadata(scanItem) {
    const preview = typeof scanItem?.preview === "string" ? scanItem.preview : "";
    const refs = Array.isArray(scanItem?.signals?.references_found)
      ? scanItem.signals.references_found
      : [];
    const emails = Array.isArray(scanItem?.signals?.emails_found)
      ? scanItem.signals.emails_found
      : [];
    const inv =
      preview.match(/Invoice\s*#:\s*([A-Z0-9-]+)/i)?.[1] ||
      refs.find((r) => /^INV-/i.test(r)) ||
      "";
    const po =
      preview.match(/PO Number:\s*([A-Z0-9-]+)/i)?.[1] ||
      refs.find((r) => /^PO-/i.test(r)) ||
      "";
    const vendor = preview.match(/\[Page 1\]\s*\n([^\n]+)/)?.[1]?.trim() || "";
    return {
      vendorName: vendor,
      billingEmail: emails[0] || "",
      reference: inv || po || scanItem?.filename || "",
      proofRef: po || "",
    };
  }

  function renderFindings() {
    const body = byId("findingsBody");
    if (!body) return;
    const rows = state.findings
      .map((f, realIdx) => ({ f, realIdx }))
      .filter(({ f }) => state.activeFilter === "all" || f.category === state.activeFilter);
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="5" class="muted">No findings for this filter yet.</td></tr>';
      return;
    }
    body.innerHTML = rows
      .map(
        ({ f, realIdx }) => `
        <tr>
          <td>${escapeHtml(f.vendor)}</td>
          <td>${escapeHtml(f.ref)}</td>
          <td>${escapeHtml(f.category)}</td>
          <td>${escapeHtml(formatMoney(f.amount, f.currency || "USD"))}</td>
          <td><button type="button" class="btn ghost sm" data-use-finding="${realIdx}">Use</button></td>
        </tr>`
      )
      .join("");
  }

  async function handleScanCsv() {
    const input = byId("csvInput");
    const files = input?.files ? Array.from(input.files) : [];
    if (!files.length) {
      setStatus("csvUploadStatus", "Select at least one CSV file first.", "error");
      return;
    }

    const parsedFiles = [];
    let totalRows = 0;
    for (const file of files) {
      const text = await file.text();
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length < 2) continue;
      const headers = parseCsvLine(lines[0]);
      const dataLines = lines.slice(1);
      totalRows += dataLines.length;
      parsedFiles.push({ file, headers, dataLines });
    }

    if (!checkBatchCap(totalRows, "CSV invoice rows", "csvUploadStatus")) return;

    const seenKeys = new Set();
    let added = 0;
    for (const { file, headers, dataLines } of parsedFiles) {
      const vendorIdx = findHeaderIndex(headers, ["vendor", "supplier", "merchant", "name"]);
      const refIdx = findHeaderIndex(headers, ["invoice", "inv", "ref", "document", "po"]);
      const amountIdx = findHeaderIndex(headers, ["amount", "total", "credit", "balance", "price"]);
      const typeIdx = findHeaderIndex(headers, ["type", "category", "issue", "status", "description", "notes"]);
      const currIdx = findHeaderIndex(headers, ["currency", "curr"]);

      if (amountIdx === -1) {
        setStatus("csvUploadStatus", `Could not find an Amount column in ${file.name}.`, "error");
        continue;
      }

      for (const line of dataLines) {
        const cols = parseCsvLine(line);
        const rawAmt = parseMoneyToken(cols[amountIdx]);
        if (rawAmt === null || rawAmt === 0) continue;

        const vendor = vendorIdx !== -1 ? cols[vendorIdx] || file.name : file.name;
        const ref = refIdx !== -1 ? cols[refIdx] || "CSV-ROW" : "CSV-ROW";
        const typeText = typeIdx !== -1 ? String(cols[typeIdx] || "").toLowerCase() : "";
        const currency = currIdx !== -1 ? (cols[currIdx] || "USD").toUpperCase() : "USD";
        const absAmt = roundCents(Math.abs(rawAmt));
        const dupKey = `${vendor.toLowerCase().trim()}|${ref.toLowerCase().trim()}|${absAmt.toFixed(2)}`;

        let category = null;
        if (seenKeys.has(dupKey)) {
          category = "Duplicate Payment";
        } else {
          seenKeys.add(dupKey);
          if (rawAmt < 0 || /\bcredit(\s+memo)?\b|\bcm\b/.test(typeText)) {
            category = "Unapplied Credit";
          } else if (/\bovercharge\b/.test(typeText)) {
            category = "Unit Price Overcharge";
          }
        }

        if (category) {
          state.findings.push({
            vendor,
            ref,
            proofRef: "",
            email: "",
            category,
            amount: absAmt,
            currency,
          });
          added += 1;
        }
      }
    }
    updateSummaryCards();
    renderFindings();
    setStatus(
      "csvUploadStatus",
      `Scanned ${totalRows} row(s), flagged ${added} discrepancy finding(s) (batch limit: ${getActiveBatchLimit()}).`,
      "ok"
    );
  }

    async function handleScanPdfs() {
    const input = byId("pdfInput");
    const files = input?.files ? Array.from(input.files) : [];
    const out = byId("pdfScanOutput");
    if (!files.length) {
      if (out) out.textContent = "Select at least one PDF invoice before scanning.";
      return;
    }

    const limit = getActiveBatchLimit();
    if (files.length > limit) {
      const msg = `Selected ${files.length} PDFs, which exceeds your per-upload batch limit (${limit}).`;
      if (out) out.textContent = msg;
      setStatus("claimStatus", msg, "error");
      return;
    }

    if (!state.session?.email || !state.session?.accessKey) {
      const msg = "Sign in with your client email and access key before scanning PDFs.";
      if (out) out.textContent = msg;
      setStatus("claimStatus", msg, "error");
      return;
    }

    if (out) out.textContent = "Scanning PDFs...";
    const results = [];

    for (const file of files) {
      const formData = new FormData();
      formData.append("file", file, file.name);
      const headers = {
        "X-Client-Email": state.session.email.trim(),
        "X-Client-Key": state.session.accessKey.trim(),
      };

      try {
        const res = await fetch(VCA_CONFIG.PDF_SCANNER_URL, {
          method: "POST",
          headers,
          body: formData,
        });
        const data = await res.json().catch(() => ({ ok: false, error: "Invalid JSON" }));
        const item = Array.isArray(data) ? data[0] : data;
        results.push(item || { ok: false, filename: file.name });
      } catch (err) {
        results.push({ ok: false, filename: file.name, error: err?.message || "Load failed" });
      }
    }

    state.latestPdfScanResults = results;
    if (out) out.textContent = JSON.stringify(results, null, 2);

    for (const item of results) {
      if (!item?.ok) continue;
      const meta = extractInvoiceMetadata(item);
      const amount = pickDiscrepancyAmount(item, { mode: "line_overcharge" }) ?? 0;
      state.findings.push({
        vendor: meta.vendorName || "Vendor",
        ref: meta.reference || item.filename || "PDF",
        proofRef: meta.proofRef || "",
        email: meta.billingEmail || "",
        category: "Unit Price Overcharge",
        amount,
        currency: "USD",
      });
    }
    updateSummaryCards();
    renderFindings();
  }

  function applyTotalsToClaim(findingObj = null) {
    let source = findingObj;
    if (!source) {
      const firstOk = state.latestPdfScanResults.find((r) => r && r.ok);
      if (firstOk) {
        const meta = extractInvoiceMetadata(firstOk);
        source = {
          vendor: meta.vendorName,
          email: meta.billingEmail,
          ref: meta.reference,
          proofRef: meta.proofRef,
          amount: pickDiscrepancyAmount(firstOk, { mode: "line_overcharge" }) ?? 0,
        };
      } else if (state.findings.length) {
        source = state.findings[state.findings.length - 1];
      }
    }

    if (!source) {
      setStatus("claimStatus", "Scan a PDF or CSV first so totals can be applied.", "error");
      return;
    }

    if (byId("claimVendor") && source.vendor) byId("claimVendor").value = source.vendor;
    if (byId("claimVendorEmail") && source.email) byId("claimVendorEmail").value = source.email;
    if (byId("claimRef") && source.ref) byId("claimRef").value = source.ref;
    if (byId("claimProofRef") && source.proofRef) byId("claimProofRef").value = source.proofRef;
    if (byId("claimAmount")) byId("claimAmount").value = Number(source.amount || 0).toFixed(2);
    if (byId("claimType") && source.category) byId("claimType").value = source.category;

    setStatus(
      "claimStatus",
      `Applied ${formatMoney(Number(source.amount || 0))} for ${source.ref || "scan"} (verify subtotal/tax gap before submitting).`,
      "ok"
    );
  }

  /* ---------------- Claims & Admin ---------------- */

  async function handleClaimSubmit(e) {
    e.preventDefault();
    const payload = {
      action: "submit_claim",
      client_email: state.session?.email || "",
      access_key: state.session?.accessKey || "",
      reply_to: (byId("claimAlias")?.value || "").trim(),
      vendor: (byId("claimVendor")?.value || "").trim(),
      vendor_email: (byId("claimVendorEmail")?.value || "").trim(),
      contact_note: (byId("claimVendorContactNote")?.value || "").trim(),
      reference: (byId("claimRef")?.value || "").trim(),
      proof_ref: (byId("claimProofRef")?.value || "").trim(),
      issue_type: byId("claimType")?.value || "Duplicate Payment",
      currency: (byId("claimCurrency")?.value || "USD").trim().toUpperCase() || "USD",
      amount: Number(byId("claimAmount")?.value || 0).toFixed(2),
      opt_in_confirmed: Boolean(byId("claimOptInConfirmed")?.checked),
      opt_in_source: (byId("claimOptInSource")?.value || "").trim(),
      notes: (byId("claimNotes")?.value || "").trim(),
    };

    if (!checkBatchCap(1, "Claim submission", "claimStatus")) return;
    if (!VCA_CONFIG.API_URL) {
      setStatus("claimStatus", "Configure API_URL in app.js before submitting claims.", "error");
      return;
    }

    try {
      const data = await apiPost(payload);
      setStatus("claimStatus", `Claim queued (${data.claim_id || payload.reference}).`, "ok");
    } catch (err) {
      setStatus("claimStatus", `Submit error: ${err.message || "Network error"}`, "error");
    }
  }

  async function refreshClaimsQueue() {
    const body = byId("adminClaimsBody");
    if (!body) return;
    if (!VCA_CONFIG.API_URL) {
      body.innerHTML = '<tr><td colspan="6" class="muted">Set API_URL in app.js to load live claims.</td></tr>';
      return;
    }
    try {
      const data = await apiPost({
        action: "list_claims",
        admin_passcode: state.adminPasscode,
      });
      const claims = (Array.isArray(data.claims) ? data.claims : [])
        .map((c) => ({
          claim_id: c.claim_id || c.Claim_ID || c.id || "",
          client_email: c.client_email || c.email || "",
          vendor: c.vendor || c.supplier_name || c.vendor_name || "",
          vendor_email: c.vendor_email || c.supplier_email || "",
          currency: c.currency || "USD",
          amount: c.amount ?? "0.00",
          status: c.status || c.workflow_status || "pending_review",
        }))
        .reverse();

      state.claims = claims;
      saveJson(VCA_CONFIG.STORAGE_KEYS.CLAIMS_CACHE, claims);

      if (!claims.length) {
        body.innerHTML = '<tr><td colspan="6" class="muted">No claims queued yet.</td></tr>';
        return;
      }
      body.innerHTML = claims
        .map(
          (c) => `
          <tr>
            <td>${escapeHtml(c.claim_id)}</td>
            <td>${escapeHtml(c.client_email)}</td>
            <td>${escapeHtml(c.vendor)}<br><span class="muted">${escapeHtml(c.vendor_email)}</span></td>
            <td>${escapeHtml(c.currency)} ${escapeHtml(c.amount)}</td>
            <td>${escapeHtml(c.status)}</td>
            <td class="actions-cell">
              <button type="button" class="btn sm" data-claim-decision="approved" data-claim-id="${escapeHtml(c.claim_id)}">Approve</button>
              <button type="button" class="btn ghost sm" data-claim-decision="rejected" data-claim-id="${escapeHtml(c.claim_id)}">Reject</button>
            </td>
          </tr>`
        )
        .join("");
    } catch (err) {
      body.innerHTML = `<tr><td colspan="6" class="muted">${escapeHtml(err.message || "Unable to load claims queue.")}</td></tr>`;
    }
  }

  async function handleClaimDecision(claimId, decision) {
    if (!VCA_CONFIG.API_URL || !claimId) return;
    try {
      const data = await apiPost({
        action: "update_claim_status",
        admin_passcode: state.adminPasscode,
        claim_id: claimId,
        status: decision,
      });
      setStatus("adminStatus", `Claim ${claimId} marked ${data.status || decision}.`, "ok");
      await refreshClaimsQueue();
    } catch (err) {
      setStatus("adminStatus", err.message || "Failed to update claim status.", "error");
    }
  }

  async function handleProvisionClient(e) {
    e.preventDefault();
    const email = (byId("provEmail")?.value || "").trim().toLowerCase();
    const plan = byId("provPlan")?.value || "monthly_850";
    const status = byId("provStatus")?.value || "active";
    const customKey = (byId("provKey")?.value || "").trim();
    const rotateKey = Boolean(byId("provRotateKey")?.checked);

    const generatedKey =
      customKey ||
      `VCA-${Math.random().toString(36).slice(2, 6).toUpperCase()}-${Math.random()
        .toString(36)
        .slice(2, 6)
        .toUpperCase()}`;

    if (!VCA_CONFIG.API_URL) {
      setStatus("provisionStatus", "API_URL is not configured.", "error");
      return;
    }

    try {
      await apiPost({
        action: "provision_client",
        admin_passcode: state.adminPasscode,
        email,
        plan,
        status,
        access_key: generatedKey,
        rotate_key: rotateKey,
      });
      const invite = [
        "VendorCredit AI Portal Invite",
        `Portal: ${VCA_CONFIG.PORTAL_URL}`,
        `Email: ${email}`,
        `Plan: ${plan} (${status})`,
        `Access Key: ${generatedKey}`,
      ].join("\n");

      const box = byId("provisionOutputBox");
      const txt = byId("provisionInviteText");
      if (box) box.hidden = false;
      if (txt) txt.value = invite;
      setStatus("provisionStatus", `Provisioned ${email}.`, "ok");
    } catch (err) {
      setStatus("provisionStatus", err.message || "Provisioning failed.", "error");
    }
  }

  /* ---------------- Event Binding ---------------- */

  function bindEvents() {
    document.querySelectorAll(".tab[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    byId("clientLoginForm")?.addEventListener("submit", handleClientLogin);
    byId("lockPortalBtn")?.addEventListener("click", handleClientSignOut);
    byId("adminLoginForm")?.addEventListener("submit", handleAdminLogin);
    byId("lockAdminBtn")?.addEventListener("click", handleAdminLock);
    byId("supplierForm")?.addEventListener("submit", handleSaveSupplier);
    byId("claimForm")?.addEventListener("submit", handleClaimSubmit);
    byId("provisionClientForm")?.addEventListener("submit", handleProvisionClient);

    byId("scanBtn")?.addEventListener("click", handleScanCsv);
    byId("scanPdfBtn")?.addEventListener("click", handleScanPdfs);
    byId("applyPdfToClaimBtn")?.addEventListener("click", () => applyTotalsToClaim());
    byId("refreshClaimsBtn")?.addEventListener("click", refreshClaimsQueue);

    byId("claimSupplierSelect")?.addEventListener("change", (e) => {
      const idx = Number(e.target.value);
      const s = state.suppliers[idx];
      if (!s) return;
      if (byId("claimVendor")) byId("claimVendor").value = s.vendor || "";
      if (byId("claimVendorEmail")) byId("claimVendorEmail").value = s.email || "";
      if (byId("claimVendorContactNote")) byId("claimVendorContactNote").value = s.note || "";
      if (byId("claimAlias")) byId("claimAlias").value = s.alias || "";
      if (byId("claimCurrency")) byId("claimCurrency").value = s.currency || "USD";
    });

    document.querySelectorAll(".chart-filter[data-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".chart-filter[data-filter]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.activeFilter = btn.dataset.filter || "all";
        renderFindings();
      });
    });

    document.addEventListener("click", (e) => {
      const editBtn = e.target?.closest?.("[data-edit-sup]");
      if (editBtn) {
        const s = state.suppliers[Number(editBtn.dataset.editSup)];
        if (s) {
          byId("supId").value = editBtn.dataset.editSup;
          byId("supVendor").value = s.vendor || "";
          byId("supEmail").value = s.email || "";
          byId("supNote").value = s.note || "";
          byId("supAlias").value = s.alias || "";
          byId("supCurrency").value = s.currency || "USD";
          byId("supOptInState").value = s.optInState || "attested_opt_in";
        }
        return;
      }

      const delBtn = e.target?.closest?.("[data-del-sup]");
      if (delBtn) {
        state.suppliers.splice(Number(delBtn.dataset.delSup), 1);
        saveJson(VCA_CONFIG.STORAGE_KEYS.SUPPLIERS, state.suppliers);
        renderSuppliers();
        return;
      }

      const useBtn = e.target?.closest?.("[data-use-finding]");
      if (useBtn) {
        const f = state.findings[Number(useBtn.dataset.useFinding)];
        if (f) applyTotalsToClaim(f);
        return;
      }

      const decBtn = e.target?.closest?.("[data-claim-decision]");
      if (decBtn) {
        handleClaimDecision(decBtn.dataset.claimId, decBtn.dataset.claimDecision);
      }
    });

    byId("copyInviteBtn")?.addEventListener("click", async () => {
      const txt = byId("provisionInviteText")?.value || "";
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        setStatus("provisionStatus", "Invite copied to clipboard.", "ok");
      } catch {
        setStatus("provisionStatus", "Select and copy the invite text manually.", "error");
      }
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    syncPortalAuthUI();
    renderSuppliers();
    renderFindings();
  });
})();
