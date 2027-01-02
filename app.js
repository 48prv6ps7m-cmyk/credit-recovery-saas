/* VendorCredit AI — Portal & Scanner Client (app.js) */
(function () {
  "use strict";

  const VCA_CONFIG = Object.freeze({
    API_URL:
      window.VCA_API_URL ||
      "https://script.google.com/macros/s/AKfycbwbnGmEj_3VDBdPt6PdA1cSPOsip055NmQxZ6sAEfwWPHQXjHvA0CJXOPuQiieD9YfR/exec",
    PDF_SCANNER_URL:
      window.VCA_PDF_SCANNER_URL ||
      "https://vca-pdf-proxy.eushanemckenzie17.workers.dev/scan-pdf",
    PORTAL_URL: "https://vendorcreditai.online/portal.html",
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
    activeTab: "client",
    findings: [],
    scannedCount: 0,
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
    el.textContent = message || "";
    el.style.display = message ? "block" : "none";
    if (type) {
      el.setAttribute("data-type", type);
    } else {
      el.removeAttribute("data-type");
    }
  }

  function formatMoney(amount, currency = "USD") {
    const num = Number(amount || 0);
    const code = String(currency || "USD").toUpperCase();
    if (!Number.isFinite(num)) return `${code} 0.00`;
    return `${code} ${num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function getPlanInfo(planKey) {
    return PLAN_META[planKey] || PLAN_META.monthly_850;
  }

  function getActiveBatchLimit() {
    if (state.session?.batchCap && Number(state.session.batchCap) > 0) {
      return Number(state.session.batchCap);
    }
    return getPlanInfo(state.session?.plan).batchLimit;
  }

  async function callApi(payload) {
    const res = await fetch(VCA_CONFIG.API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Invalid response from server (HTTP ${res.status}).`);
    }
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `Request failed (HTTP ${res.status}).`);
    }
    return data;
  }

  /* ---------------- Navigation & Auth UI ---------------- */

  function switchTab(tabName) {
    const target = tabName === "admin" ? "admin" : "client";
    state.activeTab = target;

    document.querySelectorAll(".tab[data-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === target);
    });
    document.querySelectorAll("section[data-panel]").forEach((panel) => {
      panel.hidden = panel.dataset.panel !== target;
    });

    syncPortalAuthUI();
  }

  function syncPortalAuthUI() {
    const loggedIn = Boolean(state.session?.email && state.session?.accessKey);
    if (byId("clientLoginBox")) byId("clientLoginBox").hidden = loggedIn;
    if (byId("clientWorkspace")) byId("clientWorkspace").hidden = !loggedIn;

    if (loggedIn) {
      const planInfo = getPlanInfo(state.session.plan);
      const batchLimit = getActiveBatchLimit();
      if (byId("activeClientBadge")) {
        byId("activeClientBadge").textContent = `${state.session.email} · ${planInfo.label}`;
      }
      if (byId("invoiceCapBadge")) {
        byId("invoiceCapBadge").textContent = `Batch limit: ${batchLimit}`;
      }
      if (byId("sprintScopeNotice")) {
        byId("sprintScopeNotice").hidden = !planInfo.isSprint;
      }
      if (byId("claimAlias") && !byId("claimAlias").value) {
        byId("claimAlias").value = state.session.email;
      }
    }

    const adminUnlocked = Boolean(state.adminPasscode);
    if (byId("adminAuthBox")) byId("adminAuthBox").hidden = adminUnlocked;
    if (byId("adminProvisionSection")) byId("adminProvisionSection").hidden = !adminUnlocked;
    if (byId("adminQueueSection")) byId("adminQueueSection").hidden = !adminUnlocked;
  }

  async function handleClientLogin(e) {
    e.preventDefault();
    const email = (byId("clientEmail")?.value || "").trim().toLowerCase();
    const accessKey = (byId("clientAccessKey")?.value || "").trim();
    if (!email || !accessKey) {
      setStatus("clientLoginStatus", "Enter both your email and access key.", "error");
      return;
    }

    setStatus("clientLoginStatus", "Verifying credentials...", "");
    try {
      const data = await callApi({
        action: "verify_client_key",
        email,
        access_key: accessKey,
      });

      state.session = {
        email,
        accessKey,
        plan: data.plan || "monthly_850",
        status: data.status || "active",
        batchCap: Number(data.batch_cap || 0) || undefined,
      };
      saveJson(VCA_CONFIG.STORAGE_KEYS.SESSION, state.session);
      setStatus("clientLoginStatus", "Signed in.", "ok");
      syncPortalAuthUI();
      updateSummaryCards();
    } catch (err) {
      setStatus("clientLoginStatus", err.message || "Sign-in failed.", "error");
    }
  }

  function handleClientSignOut() {
    state.session = null;
    localStorage.removeItem(VCA_CONFIG.STORAGE_KEYS.SESSION);
    syncPortalAuthUI();
  }

  /* ---------------- Suppliers ---------------- */

  function renderSuppliers() {
    const tbody = byId("suppliersBody");
    const select = byId("claimSupplierSelect");

    if (tbody) {
      if (!state.suppliers.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="muted">No saved suppliers yet.</td></tr>`;
      } else {
        tbody.innerHTML = state.suppliers
          .map(
            (s, idx) => `
          <tr>
            <td><strong>${escapeHtml(s.vendor || "Vendor")}</strong></td>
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
      }
    }

    if (select) {
      const options = [`<option value="">-- Optional --</option>`];
      state.suppliers.forEach((s, idx) => {
        options.push(`<option value="${idx}">${escapeHtml(s.vendor || s.email || `Supplier ${idx + 1}`)}</option>`);
      });
      select.innerHTML = options.join("");
    }
  }

  function handleSaveSupplier(e) {
    e.preventDefault();
    const idxRaw = byId("supId")?.value;
    const entry = {
      vendor: (byId("supVendor")?.value || "").trim(),
      email: (byId("supEmail")?.value || "").trim(),
      note: (byId("supNote")?.value || "").trim(),
      alias: (byId("supAlias")?.value || "").trim(),
      currency: (byId("supCurrency")?.value || "USD").trim() || "USD",
      optInState: byId("supOptInState")?.value || "attested_opt_in",
    };
    if (!entry.vendor) {
      setStatus("supplierStatus", "Vendor name is required.", "error");
      return;
    }

    if (idxRaw !== "" && idxRaw !== undefined && state.suppliers[Number(idxRaw)]) {
      state.suppliers[Number(idxRaw)] = entry;
    } else {
      state.suppliers.push(entry);
    }

    saveJson(VCA_CONFIG.STORAGE_KEYS.SUPPLIERS, state.suppliers);
    e.target.reset();
    if (byId("supId")) byId("supId").value = "";
    renderSuppliers();
    setStatus("supplierStatus", "Supplier saved.", "ok");
  }

  /* ---------------- CSV & PDF Scanning ---------------- */

  function parseCsvRows(text) {
    const rows = [];
    let row = [];
    let cell = "";
    let inQuotes = false;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      const next = text[i + 1];
      if (inQuotes) {
        if (ch === '"' && next === '"') {
          cell += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cell += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(cell);
        cell = "";
      } else if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && next === "\n") i += 1;
        row.push(cell);
        if (row.some((c) => String(c).trim() !== "")) rows.push(row);
        row = [];
        cell = "";
      } else {
        cell += ch;
      }
    }
    if (cell.length || row.length) {
      row.push(cell);
      if (row.some((c) => String(c).trim() !== "")) rows.push(row);
    }
    return rows;
  }

  function handleScanCsv() {
    const files = byId("csvInput")?.files ? Array.from(byId("csvInput").files) : [];
    const out = byId("scanOutput");
    if (!files.length) {
      setStatus("csvUploadStatus", "Select at least one CSV file first.", "error");
      return;
    }

    let added = 0;
    let remaining = files.length;

    files.forEach((file) => {
      const reader = new FileReader();
      reader.onload = () => {
        const rows = parseCsvRows(String(reader.result || ""));
        if (rows.length > 1) {
          state.scannedCount += rows.length - 1;
          const headers = rows[0].map((h) => String(h || "").trim().toLowerCase());
          const idxVendor = headers.findIndex((h) => h.includes("vendor") || h.includes("supplier"));
          const idxRef = headers.findIndex((h) => h.includes("invoice") || h.includes("ref"));
          const idxAmt = headers.findIndex((h) => h.includes("overcharge") || h.includes("discrepancy") || h.includes("amount"));
          const idxEmail = headers.findIndex((h) => h.includes("email"));

          for (let i = 1; i < rows.length; i += 1) {
            const r = rows[i];
            const amt = Number(String(r[idxAmt] ?? "0").replace(/[^0-9.-]/g, "")) || 0;
            if (amt <= 0) continue;
            state.findings.push({
              vendor: String(r[idxVendor] ?? "Vendor").trim(),
              ref: String(r[idxRef] ?? `CSV-${i}`).trim(),
              proofRef: "",
              email: String(r[idxEmail] ?? "").trim(),
              category: "Unit Price Overcharge",
              amount: amt,
              currency: "USD",
            });
            added += 1;
          }
        }
        remaining -= 1;
        if (remaining === 0) {
          if (out) {
            out.hidden = false;
            out.textContent = `Scanned ${files.length} CSV file(s); added ${added} finding(s).`;
          }
          setStatus("csvUploadStatus", `Added ${added} finding(s) from CSV.`, "ok");
          updateSummaryCards();
          renderFindings();
        }
      };
      reader.readAsText(file);
    });
  }

  function extractInvoiceMetadata(item) {
    const meta = item?.metadata || item?.invoice || {};
    return {
      vendorName: meta.vendor_name || meta.vendor || item?.vendor || "",
      reference: meta.invoice_number || meta.reference || item?.invoice_number || "",
      proofRef: meta.po_number || meta.proof_ref || "",
      billingEmail: meta.vendor_email || meta.email || "",
    };
  }

    function pickDiscrepancyAmount(item, opts = {}) {
    const candidates = [
      item?.estimated_overcharge,
      item?.discrepancy_amount,
      item?.overcharge_total,
      item?.totals?.overcharge,
      opts.fallback,
    ];
    for (const c of candidates) {
      const n = Number(c);
      if (Number.isFinite(n) && n > 0) return n;
    }

    const preview = String(item?.preview || "");
    if (!preview) return 0;

    // 1) Line-item math error: e.g., "3 x $40.00 = $150.00 (actual product is $120.00)"
    const lineMath = preview.match(
      /(\d+(?:\.\d+)?)\s*[x×*]\s*\$?([\d,]+(?:\.\d{2})?)\s*=\s*\$?([\d,]+(?:\.\d{2})?)[^()\n]*\(\s*actual[^)]*?\$?([\d,]+(?:\.\d{2})?)\s*\)/i
    );
    if (lineMath) {
      const printedLine = Number(lineMath[3].replace(/,/g, ""));
      const actualLine = Number(lineMath[4].replace(/,/g, ""));
      if (Number.isFinite(printedLine) && Number.isFinite(actualLine)) {
        const diff = Math.abs(printedLine - actualLine);
        if (diff > 0) return Number(diff.toFixed(2));
      }
    }

    // 2) Subtotal mismatch fallback: "Listed subtotal is $1,375.00 ... displayed line totals is $1,475.00"
    const subMatch = preview.match(
      /subtotal[^$\n]*\$?([\d,]+(?:\.\d{2})?)[\s\S]{0,120}?line totals is\s*\$?([\d,]+(?:\.\d{2})?)/i
    );
    if (subMatch) {
      const listed = Number(subMatch[1].replace(/,/g, ""));
      const displayed = Number(subMatch[2].replace(/,/g, ""));
      if (Number.isFinite(listed) && Number.isFinite(displayed)) {
        const diff = Math.abs(displayed - listed);
        if (diff > 0) return Number(diff.toFixed(2));
      }
    }

    return 0;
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
      state.scannedCount += 1;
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

  /* ---------------- Findings & Claim Submission ---------------- */

  function updateSummaryCards() {
    const gross = state.findings.reduce((sum, f) => sum + (Number(f.amount) || 0), 0);
    const planInfo = getPlanInfo(state.session?.plan);
    const fee = planInfo.isSprint ? 0 : gross * planInfo.feeRate;
    const net = Math.max(0, gross - fee);

    if (byId("kpiScanned")) byId("kpiScanned").textContent = String(state.scannedCount);
    if (byId("kpiFindings")) byId("kpiFindings").textContent = String(state.findings.length);
    if (byId("kpiGross")) byId("kpiGross").textContent = formatMoney(gross);
    if (byId("kpiFee")) {
      byId("kpiFee").textContent = `${formatMoney(fee)} (${(planInfo.feeRate * 100).toFixed(1)}%)`;
    }
    if (byId("kpiNet")) byId("kpiNet").textContent = formatMoney(net);
  }

  function renderFindings() {
    const tbody = byId("findingsBody");
    if (!tbody) return;
    const filtered =
      state.activeFilter === "all"
        ? state.findings
        : state.findings.filter((f) => f.category === state.activeFilter);

    if (!filtered.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="muted">No findings match this filter.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map(
        (f, idx) => `
      <tr>
        <td>${escapeHtml(f.vendor)}</td>
        <td>${escapeHtml(f.ref)}</td>
        <td>${escapeHtml(f.category)}</td>
        <td>${escapeHtml(formatMoney(f.amount, f.currency))}</td>
        <td><button type="button" class="btn ghost sm" data-use-finding="${idx}">Use</button></td>
      </tr>`
      )
      .join("");
  }

  function applyTotalsToClaim(finding) {
    if (finding) {
      if (byId("claimVendor")) byId("claimVendor").value = finding.vendor || "";
      if (byId("claimVendorEmail")) byId("claimVendorEmail").value = finding.email || "";
      if (byId("claimRef")) byId("claimRef").value = finding.ref || "";
      if (byId("claimProofRef")) byId("claimProofRef").value = finding.proofRef || "";
      if (byId("claimAmount")) byId("claimAmount").value = String(finding.amount || "");
      if (byId("claimCurrency")) byId("claimCurrency").value = finding.currency || "USD";
      return;
    }
    const total = state.findings.reduce((sum, f) => sum + (Number(f.amount) || 0), 0);
    if (byId("claimAmount") && total > 0) byId("claimAmount").value = total.toFixed(2);
  }

  async function handleClaimSubmit(e) {
    e.preventDefault();
    if (!state.session?.email || !state.session?.accessKey) {
      setStatus("claimStatus", "Sign in first before submitting a claim.", "error");
      return;
    }

    const optIn = Boolean(byId("claimOptInConfirmed")?.checked);
    const ack = Boolean(byId("claimFinalSaleAck")?.checked);
    if (!optIn || !ack) {
      setStatus("claimStatus", "Confirm both supplier opt-in and terms acknowledgment.", "error");
      return;
    }

    const payload = {
      action: "submit_claim",
      email: state.session.email,
      access_key: state.session.accessKey,
      plan: state.session.plan || "monthly_850",
      vendor: (byId("claimVendor")?.value || "").trim(),
      vendor_email: (byId("claimVendorEmail")?.value || "").trim(),
      vendor_contact_note: (byId("claimVendorContactNote")?.value || "").trim(),
      vendor_alias: (byId("claimAlias")?.value || "").trim(),
      invoice_ref: (byId("claimRef")?.value || "").trim(),
      proof_ref: (byId("claimProofRef")?.value || "").trim(),
      issue_type: byId("claimType")?.value || "Unit Price Overcharge",
      amount: Number(byId("claimAmount")?.value || 0),
      currency: (byId("claimCurrency")?.value || "USD").trim() || "USD",
      opt_in_source: (byId("claimOptInSource")?.value || "").trim(),
      notes: (byId("claimNotes")?.value || "").trim(),
      auth_doc_version: "v1.0",
      opt_in_confirmed: true,
    };

    setStatus("claimStatus", "Submitting claim...", "");
    try {
      const data = await callApi(payload);
      setStatus("claimStatus", `Submitted claim ${data.claim_id || "OK"}.`, "ok");
      const out = byId("submitOutput");
      if (out) {
        out.hidden = false;
        out.textContent = JSON.stringify(data, null, 2);
      }
      e.target.reset();
      syncPortalAuthUI();
    } catch (err) {
      setStatus("claimStatus", err.message || "Claim submission failed.", "error");
    }
  }

  /* ---------------- Admin Queue & Provisioning ---------------- */

  async function handleAdminLogin(e) {
    e.preventDefault();
    const pass = (byId("adminPasscode")?.value || "").trim();
    if (!pass) {
      setStatus("adminStatus", "Enter the admin passcode.", "error");
      return;
    }
    state.adminPasscode = pass;
    sessionStorage.setItem(VCA_CONFIG.STORAGE_KEYS.ADMIN_PASS, pass);
    syncPortalAuthUI();
    await refreshClaimsQueue();
  }

  function handleAdminLock() {
    state.adminPasscode = "";
    sessionStorage.removeItem(VCA_CONFIG.STORAGE_KEYS.ADMIN_PASS);
    syncPortalAuthUI();
  }

  async function refreshClaimsQueue() {
    if (!state.adminPasscode) return;
    setStatus("adminStatus", "Loading claims queue...", "");
    try {
      const data = await callApi({
        action: "list_claims",
        admin_passcode: state.adminPasscode,
      });
      state.claims = Array.isArray(data.claims) ? data.claims : [];
      saveJson(VCA_CONFIG.STORAGE_KEYS.CLAIMS_CACHE, state.claims);
      renderClaimsQueue();
      setStatus("adminStatus", `Loaded ${state.claims.length} claim(s).`, "ok");
    } catch (err) {
      setStatus("adminStatus", err.message || "Failed to load queue.", "error");
    }
  }

  function renderClaimsQueue() {
    const tbody = byId("adminClaimsBody");
    if (!tbody) return;
    if (!state.claims.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="muted">No claims in queue.</td></tr>`;
      return;
    }
    tbody.innerHTML = state.claims
      .map(
        (c) => `
      <tr>
        <td>${escapeHtml(c.claim_id || "")}</td>
        <td>${escapeHtml(c.client_email || "")}</td>
        <td>${escapeHtml(c.vendor || "")}</td>
        <td>${escapeHtml(formatMoney(c.amount, c.currency))}</td>
        <td>${escapeHtml(c.status || "pending")}</td>
        <td class="actions-cell">
          <button type="button" class="btn sm" data-claim-id="${escapeHtml(c.claim_id)}" data-claim-decision="approved">Approve</button>
          <button type="button" class="btn ghost sm" data-claim-id="${escapeHtml(c.claim_id)}" data-claim-decision="rejected">Reject</button>
        </td>
      </tr>`
      )
      .join("");
  }

  async function handleClaimDecision(claimId, decision) {
    if (!state.adminPasscode || !claimId) return;
    setStatus("adminStatus", `Updating ${claimId}...`, "");
    try {
      await callApi({
        action: "update_claim_status",
        admin_passcode: state.adminPasscode,
        claim_id: claimId,
        status: decision,
      });
      await refreshClaimsQueue();
    } catch (err) {
      setStatus("adminStatus", err.message || "Failed to update claim.", "error");
    }
  }

  async function handleProvisionClient(e) {
    e.preventDefault();
    if (!state.adminPasscode) {
      setStatus("provisionStatus", "Unlock the Admin queue first.", "error");
      return;
    }

    const email = (byId("provEmail")?.value || "").trim().toLowerCase();
    const plan = byId("provPlan")?.value || "monthly_850";
    const status = byId("provStatus")?.value || "active";
    const customKey = (byId("provKey")?.value || "").trim();
    const rotate = Boolean(byId("provRotateKey")?.checked);

    if (!email) {
      setStatus("provisionStatus", "Client email is required.", "error");
      return;
    }

    setStatus("provisionStatus", "Provisioning client...", "");
    try {
      const data = await callApi({
        action: "provision_client",
        admin_passcode: state.adminPasscode,
        email,
        plan,
        status,
        custom_key: customKey,
        rotate,
      });

      const generatedKey = data.access_key || customKey || "";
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
    switchTab("client");
    updateSummaryCards();
    renderSuppliers();
    renderFindings();
    renderClaimsQueue();
  });
})();
