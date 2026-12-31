/* VendorCredit AI — Portal & Scanner Client (app.js) */
(function () {
  "use strict";

  const VCA_CONFIG = Object.freeze({
    // Replace with your live Google Apps Script Web App /exec URL if not set on window
    API_URL:
      window.VCA_API_URL ||
      "https://script.google.com/macros/s/REPLACE_WITH_DEPLOYED_WEB_APP_ID/exec",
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
    },
  });

  const PLAN_META = Object.freeze({
    sprint_0: { label: "Audit Sprint", feeRate: 0.0, batchLimit: 250, isSprint: true },
    monthly_850: { label: "Monthly Recovery", feeRate: 0.1, batchLimit: 500, isSprint: false },
    annual_8500: { label: "Annual Recovery", feeRate: 0.075, batchLimit: 2000, isSprint: false },
    enterprise: { label: "Enterprise", feeRate: 0.075, batchLimit: 10000, isSprint: false },
  });

  const state = {
    session: loadJson(VCA_CONFIG.STORAGE_KEYS.SESSION, null),
    suppliers: loadJson(VCA_CONFIG.STORAGE_KEYS.SUPPLIERS, []),
    claims: loadJson(VCA_CONFIG.STORAGE_KEYS.CLAIMS_CACHE, []),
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
      // Ignore storage quota errors in private browsing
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

  function firstEl(selectors) {
    for (const sel of selectors) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch {
        // Ignore invalid selector in older browsers
      }
    }
    return null;
  }

  function findButtonByText(labelText) {
    const target = labelText.trim().toLowerCase();
    const buttons = Array.from(document.querySelectorAll("button, [role='button']"));
    return buttons.find((btn) => (btn.textContent || "").trim().toLowerCase() === target) || null;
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

  function isConfiguredApiUrl(url) {
    return Boolean(url && /^https?:\/\//i.test(url) && !url.includes("REPLACE_WITH_DEPLOYED_WEB_APP_ID"));
  }

  /**
   * Picks the discrepancy amount to apply to a claim from a PDF scanner result.
   * Prefers explicit backend amounts, then reconciles line math & subtotal/tax totals.
   */
  function pickDiscrepancyAmount(scanItem, options = {}) {
    const mode = options.mode || "line_overcharge";
    if (!scanItem || typeof scanItem !== "object") return null;

    const directCandidates = [
      scanItem.discrepancy_amount,
      scanItem.claim_amount,
      scanItem.overcharge_amount,
      scanItem.discrepancy?.amount,
    ];
    for (const candidate of directCandidates) {
      const parsed = parseMoneyToken(candidate);
      if (parsed !== null && parsed > 0) return roundCents(parsed);
    }

    const preview = typeof scanItem.preview === "string" ? scanItem.preview : "";
    const gaps = [];

    // 1. Line-item math check: "<desc> <qty> $<unit> $<lineTotal>"
    const rowRegex = /^.+?\s+(\d+(?:\.\d+)?)\s+\$?([0-9,]+\.\d{2})\s+\$?([0-9,]+\.\d{2})\s*$/gm;
    let lineOverchargeTotal = 0;
    let matchedLines = 0;
    let match;

    while ((match = rowRegex.exec(preview)) !== null) {
      const qty = Number.parseFloat(match[1]);
      const unit = parseMoneyToken(match[2]);
      const listedLineTotal = parseMoneyToken(match[3]);
      if (Number.isFinite(qty) && unit !== null && listedLineTotal !== null) {
        const expected = roundCents(qty * unit);
        const diff = roundCents(Math.abs(listedLineTotal - expected));
        if (diff >= 0.01) {
          lineOverchargeTotal = roundCents(lineOverchargeTotal + diff);
          matchedLines += 1;
        }
      }
    }
    if (matchedLines > 0) {
      gaps.push({ kind: "line_overcharge", amount: lineOverchargeTotal });
    }

    // 2. Subtotal + tax vs. Total Due mismatch
    const subtotalMatch = preview.match(/Subtotal:\s*\$?([0-9,]+\.\d{2})/i);
    const taxMatch = preview.match(/(?:GCT|Tax)[^:\n]*:\s*\$?([0-9,]+\.\d{2})/i);
    const totalMatch = preview.match(/Total Due[^:\n]*:\s*\$?([0-9,]+\.\d{2})/i);

    const subtotal = subtotalMatch ? parseMoneyToken(subtotalMatch[1]) : null;
    const tax = taxMatch ? parseMoneyToken(taxMatch[1]) : null;
    const totalDue = totalMatch ? parseMoneyToken(totalMatch[1]) : null;

    if (subtotal !== null && tax !== null && totalDue !== null) {
      const expectedTotal = roundCents(subtotal + tax);
      const totalGap = roundCents(Math.abs(totalDue - expectedTotal));
      if (totalGap >= 0.01) {
        gaps.push({ kind: "total_gap", amount: totalGap });
      }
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

    const invMatch = preview.match(/Invoice\s*#:\s*([A-Z0-9-]+)/i);
    const poMatch = preview.match(/PO Number:\s*([A-Z0-9-]+)/i);
    const vendorLine = preview.match(/\[Page 1\]\s*\n([^\n]+)/);

    const invoiceNumber = invMatch?.[1] || refs.find((r) => /^INV-/i.test(r)) || "";
    const poNumber = poMatch?.[1] || refs.find((r) => /^PO-/i.test(r)) || "";

    return {
      vendorName: vendorLine?.[1]?.trim() || "",
      billingEmail: emails[0] || "",
      reference: [invoiceNumber, poNumber].filter(Boolean).join(" / "),
    };
  }

  function syncPlanNotice() {
    const planKey = state.session?.plan || "sprint_0";
    const meta = PLAN_META[planKey] || PLAN_META.sprint_0;
    const notice = firstEl(["#sprintScopeNotice", "[data-sprint-notice]", ".sprint-plan-banner"]);
    if (notice) {
      notice.hidden = !meta.isSprint;
      notice.style.display = meta.isSprint ? "" : "none";
    }
  }

  function updateSummaryCards() {
    const planKey = state.session?.plan || "sprint_0";
    const meta = PLAN_META[planKey] || PLAN_META.sprint_0;
    const totalCredits = state.findings.reduce((sum, f) => sum + (Number(f.amount) || 0), 0);
    const fee = roundCents(totalCredits * meta.feeRate);
    const net = roundCents(totalCredits - fee);

    const setText = (selectors, text) => {
      const el = firstEl(selectors);
      if (el) el.textContent = text;
    };

    setText(["#invoicesScannedCount", "[data-invoices-scanned]"], String(state.findings.length));
    setText(["#findingsCount", "[data-findings-count]"], String(state.findings.length));
    setText(["#estimatedCredits", "[data-estimated-credits]"], formatMoney(totalCredits));
    setText(
      ["#estimatedFee", "[data-estimated-fee]"],
      `${formatMoney(fee)} (${(meta.feeRate * 100).toFixed(1)}%)`
    );
    setText(["#estimatedNet", "[data-estimated-net]"], formatMoney(net));
  }

  function renderFindings() {
    const tbody = firstEl(["#findingsTableBody", "#scannerFindingsBody", "[data-findings-body]"]);
    if (!tbody) return;

    const filtered =
      state.activeFilter === "all"
        ? state.findings
        : state.findings.filter((f) => f.category === state.activeFilter);

    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="5">No findings for this filter yet.</td></tr>';
      return;
    }

    tbody.innerHTML = filtered
      .map(
        (f) => `
        <tr>
          <td>${escapeHtml(f.vendor)}</td>
          <td>${escapeHtml(f.ref)}</td>
          <td>${escapeHtml(f.category)}</td>
          <td>${escapeHtml(formatMoney(f.amount, f.currency || "USD"))}</td>
          <td><button type="button" data-apply-finding="${escapeHtml(f.id)}">Use</button></td>
        </tr>`
      )
      .join("");
  }

  function renderSuppliers() {
    const container = firstEl(["#supplierList", "#suppliersTableBody", "[data-suppliers-list]"]);
    if (!container) return;
    if (!state.suppliers.length) {
      container.innerHTML = "<p>No saved suppliers yet.</p>";
      return;
    }
    container.innerHTML = state.suppliers
      .map(
        (s) =>
          `<div class="supplier-row"><strong>${escapeHtml(s.name)}</strong> — ${escapeHtml(
            s.email
          )} (${escapeHtml(s.currency || "USD")})</div>`
      )
      .join("");
  }

  function setPdfOutput(text) {
    const out = firstEl(["#pdfScanOutput", "[data-pdf-scan-output]"]);
    if (out) out.textContent = text;
  }

  function setClaimStatus(text) {
    const statusEl = firstEl(["#claimApplyStatus", "#claimStatus", "[data-claim-status]"]);
    if (statusEl) {
      statusEl.textContent = text;
      return;
    }
    setPdfOutput(text);
  }

  function parseResultsFromDomOutput() {
    const out = firstEl(["#pdfScanOutput", "[data-pdf-scan-output]"]);
    const raw = (out?.textContent || "").trim();
    if (!raw || !raw.startsWith("[") && !raw.startsWith("{")) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [];
    }
  }

  async function handleScanPdfs() {
    const input = firstEl(["#pdfFilesInput", "input[type='file'][accept*='pdf']"]);
    const files = input?.files ? Array.from(input.files) : [];
    if (!files.length) {
      setPdfOutput("Select at least one PDF invoice before scanning.");
      return;
    }

    setPdfOutput("Scanning PDFs...");
    const results = [];

    for (const file of files) {
      const formData = new FormData();
      formData.append("file", file, file.name);

      const headers = {};
      if (VCA_CONFIG.PDF_ACCESS_KEY) {
        headers["X-Access-Key"] = VCA_CONFIG.PDF_ACCESS_KEY;
      }

      try {
        let res = await fetch(VCA_CONFIG.PDF_SCANNER_URL, {
          method: "POST",
          headers,
          body: formData,
        });

        if (res.status >= 502 && VCA_CONFIG.FLY_SCANNER_URL) {
          res = await fetch(VCA_CONFIG.FLY_SCANNER_URL, {
            method: "POST",
            headers,
            body: formData,
          });
        }

        const data = await res.json().catch(() => ({ ok: false, error: "Invalid JSON" }));
        const item = Array.isArray(data) ? data[0] : data;
        results.push(item || { ok: false, filename: file.name });
      } catch (err) {
        results.push({
          ok: false,
          filename: file.name,
          error: err?.message || "Load failed",
        });
      }
    }

    state.latestPdfScanResults = results;
    setPdfOutput(JSON.stringify(results, null, 2));

    for (const item of results) {
      if (!item?.ok) continue;
      const meta = extractInvoiceMetadata(item);
      const ref = meta.reference || item.filename || "PDF";
      const amount = pickDiscrepancyAmount(item, { mode: "line_overcharge" }) ?? 0;
      const existingIdx = state.findings.findIndex((f) => f.ref === ref && f.category === "overcharges");
      const finding = {
        id: `${item.filename || "pdf"}-${ref}`,
        vendor: meta.vendorName || "Vendor",
        ref,
        category: "overcharges",
        amount,
        currency: "USD",
        email: meta.billingEmail,
      };
      if (existingIdx >= 0) {
        state.findings[existingIdx] = finding;
      } else {
        state.findings.push(finding);
      }
    }

    updateSummaryCards();
    renderFindings();
  }

  function applyTotalsToClaim(preferredFinding = null) {
    if (!state.latestPdfScanResults.length) {
      state.latestPdfScanResults = parseResultsFromDomOutput();
    }

    const firstOk =
      preferredFinding ||
      state.latestPdfScanResults.find((item) => item && item.ok) ||
      state.findings[0];

    if (!firstOk) {
      setClaimStatus("Run Scan PDFs first so totals are available to apply.");
      return;
    }

    const isFinding = "ref" in firstOk && "amount" in firstOk;
    const amount = isFinding
      ? Number(firstOk.amount) || 0
      : pickDiscrepancyAmount(firstOk, { mode: "line_overcharge" }) ?? 0;
    const meta = isFinding
      ? {
          vendorName: firstOk.vendor || "",
          billingEmail: firstOk.email || "",
          reference: firstOk.ref || "",
        }
      : extractInvoiceMetadata(firstOk);

    const amountInput = firstEl([
      "#claimAmount",
      "#claimDiscrepancyAmount",
      "#claimTotal",
      "input[name='claim_amount']",
      "input[name='amount']",
    ]);
    const refInput = firstEl([
      "#claimReference",
      "#claimRef",
      "#invoiceReference",
      "input[name='reference']",
      "input[name='ref']",
    ]);
    const vendorInput = firstEl([
      "#claimVendor",
      "#claimVendorName",
      "#vendorName",
      "input[name='vendor_name']",
    ]);
    const emailInput = firstEl([
      "#claimEmail",
      "#claimBillingEmail",
      "#billingEmail",
      "input[name='billing_email']",
    ]);

    const setValue = (el, val) => {
      if (!el || !val) return false;
      el.value = val;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    };

    const appliedAmount = setValue(amountInput, amount.toFixed(2));
    setValue(refInput, meta.reference);
    setValue(vendorInput, meta.vendorName);
    setValue(emailInput, meta.billingEmail);

    const msg = appliedAmount
      ? `Applied ${formatMoney(amount)} for ${meta.reference || "scan"} (verify subtotal/tax gap before submitting).`
      : `Calculated ${formatMoney(amount)} for ${meta.reference || "scan"}, but no claim amount input was found in Section 4.`;
    setClaimStatus(msg);
  }

  function handleSaveSupplier(event) {
    event?.preventDefault?.();
    const name = firstEl(["#supplierName", "input[name='vendor_name']"])?.value?.trim();
    const email = firstEl(["#supplierEmail", "input[name='billing_email']"])?.value?.trim();
    const currency = firstEl(["#supplierCurrency", "input[name='currency']"])?.value?.trim() || "USD";
    if (!name || !email) return;

    state.suppliers.push({ name, email, currency });
    saveJson(VCA_CONFIG.STORAGE_KEYS.SUPPLIERS, state.suppliers);
    renderSuppliers();
  }

  async function refreshClaimsQueue() {
    const body = firstEl(["#claimsQueueBody", "[data-claims-body]"]);
    if (!isConfiguredApiUrl(VCA_CONFIG.API_URL)) {
      if (body) body.innerHTML = "<tr><td colspan='4'>API_URL not configured.</td></tr>";
      return;
    }
    try {
      const url = new URL(VCA_CONFIG.API_URL);
      url.searchParams.set("action", "list_claims");
      const res = await fetch(url.toString());
      const data = await res.json();
      state.claims = Array.isArray(data?.claims) ? data.claims : [];
      saveJson(VCA_CONFIG.STORAGE_KEYS.CLAIMS_CACHE, state.claims);
      if (body) {
        body.innerHTML = state.claims.length
          ? state.claims
              .map(
                (c) =>
                  `<tr><td>${escapeHtml(c.vendor || "")}</td><td>${escapeHtml(
                    c.reference || ""
                  )}</td><td>${escapeHtml(c.amount || "")}</td><td>${escapeHtml(
                    c.status || "pending"
                  )}</td></tr>`
              )
              .join("")
          : "<tr><td colspan='4'>No claims queued yet.</td></tr>";
      }
    } catch {
      if (body) body.innerHTML = "<tr><td colspan='4'>Unable to load claims queue.</td></tr>";
    }
  }

  function bindEvents() {
    document.querySelectorAll("[data-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeFilter = btn.getAttribute("data-filter") || "all";
        renderFindings();
      });
    });

    const scanPdfBtn = firstEl(["#scanPdfsBtn", "[data-scan-pdfs]"]) || findButtonByText("Scan PDFs");
    scanPdfBtn?.addEventListener("click", handleScanPdfs);

    const applyBtn =
      firstEl(["#applyTotalsToClaimBtn", "#applyTotalsBtn", "[data-apply-totals]"]) ||
      findButtonByText("Apply Totals to Claim");
    applyBtn?.addEventListener("click", () => applyTotalsToClaim());

    document.addEventListener("click", (event) => {
      const target = event.target?.closest?.("[data-apply-finding]");
      if (!target) return;
      const id = target.getAttribute("data-apply-finding");
      const finding = state.findings.find((f) => f.id === id);
      if (finding) applyTotalsToClaim(finding);
    });

    const saveSupplierBtn =
      firstEl(["#saveSupplierBtn", "[data-save-supplier]"]) || findButtonByText("Save Supplier");
    saveSupplierBtn?.addEventListener("click", handleSaveSupplier);

    const refreshClaimsBtn =
      firstEl(["#refreshClaimsBtn", "[data-refresh-claims]"]) || findButtonByText("Refresh");
    refreshClaimsBtn?.addEventListener("click", refreshClaimsQueue);
  }

  document.addEventListener("DOMContentLoaded", () => {
    syncPlanNotice();
    updateSummaryCards();
    renderFindings();
    renderSuppliers();
    bindEvents();
  });
})();
