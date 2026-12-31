

// app.js — Full VendorCredit AI frontend controller
const VCA_CONFIG = Object.freeze({
  API_URL: "https://script.google.com/macros/s/AKfycbwuLg_UxqkcOBLmrJHXrpgnp_ySoL0iJASWDMwF-FjgF8zySuhMpyaTRVUQzmzI-6vlUw/exec",
  PDF_SCANNER_URL: "https://credit-recovery-saas.fly.dev/", // FastAPI host or Cloudflare Worker proxy
  PDF_ACCESS_KEY: "REPLACE_WITH_ROTATED_ACCESS_KEY",
  NOTION_TERMS_URL: "https://www.notion.so/REPLACE_WITH_YOUR_NOTION_TERMS_SLUG",
  DOMAIN: "vendorcreditai.online",
  TIERS: {
    STANDARD: "standard",
    MANAGED_8500: "managed_8500"
  }
});

function parseCsvText(csvText) {
  const lines = csvText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return { headers: [], rows: [], totalAmount: 0 };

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
    headers: { "X-Access-Key": VCA_CONFIG.PDF_ACCESS_KEY },
    body: formData
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.detail || data.error || `PDF scanner error (${res.status})`);
  }
  return data;
}

function buildClientForwardableDraft(payload) {
  return [
    `To: ${payload.supplierEmail || "[supplier-email]"}`,
    `Subject: Claims Package — ${payload.clientName} (Ref: ${payload.claimRef})`,
    ``,
    `Hello ${payload.supplierName} Accounts Receivable / Claims Team,`,
    ``,
    `${payload.clientName} is sharing a formal claims verification package (Reference: ${payload.claimRef}).`,
    `Summary: ${payload.claimSummary || "Attached invoice & supporting documentation."}`,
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

document.addEventListener("DOMContentLoaded", () => {
  const tierSelect = document.getElementById("tierSelect");
  const managedOptInBox = document.getElementById("managedOptInBox");
  const scanBtn = document.getElementById("scanBtn");
  const loadSampleBtn = document.getElementById("loadSampleBtn");
  const scanOutput = document.getElementById("scanOutput");
  const form = document.getElementById("onboardingForm");
  const submitOutput = document.getElementById("submitOutput");
  const draftOutput = document.getElementById("draftOutput");

  let latestScanSummary = "";

  const syncTierUi = () => {
    managedOptInBox.style.display = tierSelect.value === VCA_CONFIG.TIERS.MANAGED_8500 ? "block" : "none";
  };
  tierSelect.addEventListener("change", syncTierUi);
  syncTierUi();

  loadSampleBtn.addEventListener("click", () => {
    document.getElementById("claimRef").value = "CLM-2026-104";
    document.getElementById("clientName").value = "BlueRidge Distribution";
    document.getElementById("clientEmail").value = "ap@blueridge.example";
    document.getElementById("supplierName").value = "Pacific Pallet & Crate";
    document.getElementById("supplierEmail").value = "billing@pacificpallet.example";
    document.getElementById("claimSummary").value = "Duplicate freight charge on INV-8841 ($1,450.00) + damaged pallet credit ($620.00).";
  });

  scanBtn.addEventListener("click", async () => {
    const pdfFile = document.getElementById("pdfInput").files[0];
    const csvFile = document.getElementById("csvInput").files[0];
    const report = {};

    try {
      scanOutput.textContent = "Scanning...";
      if (csvFile) {
        const csvText = await csvFile.text();
        report.csv = parseCsvText(csvText);
      }
      if (pdfFile) {
        report.pdf = await scanPdfInvoice(pdfFile);
      }
      if (!pdfFile && !csvFile) {
        throw new Error("Select a PDF, a CSV, or both first.");
      }

      const amounts = report.pdf?.signals?.amounts_found?.join(", ") || "none";
      const csvTotal = report.csv ? `$${report.csv.totalAmount}` : "n/a";
      latestScanSummary = `CSV rows=${report.csv?.rowCount ?? 0}, CSV total=${csvTotal}, PDF amounts=[${amounts}]`;

      const summaryEl = document.getElementById("claimSummary");
      if (!summaryEl.value.trim()) summaryEl.value = latestScanSummary;

      scanOutput.textContent = JSON.stringify(report, null, 2);
    } catch (err) {
      scanOutput.textContent = `Scan error: ${err.message}`;
    }
  });

  form.addEventListener("submit", async e => {
    e.preventDefault();
    try {
      const tier = tierSelect.value;
      const supplierOptInConfirmed = document.getElementById("supplierOptInConfirmed").checked;
      const finalSaleAck = document.getElementById("finalSaleAck").checked;

      if (!finalSaleAck) throw new Error("Final-sale disclosure must be checked.");
      if (tier === VCA_CONFIG.TIERS.MANAGED_8500 && !supplierOptInConfirmed) {
        throw new Error("$8,500/yr Managed tier requires verified supplier opt-in attestation.");
      }

      const payload = {
        action: "log_onboarding",
        tier,
        claimRef: document.getElementById("claimRef").value.trim(),
        clientName: document.getElementById("clientName").value.trim(),
        clientEmail: document.getElementById("clientEmail").value.trim(),
        supplierName: document.getElementById("supplierName").value.trim(),
        supplierEmail: document.getElementById("supplierEmail").value.trim(),
        claimSummary: document.getElementById("claimSummary").value.trim(),
        scanSummary: latestScanSummary,
        supplierOptInConfirmed,
        optInSource: tier === VCA_CONFIG.TIERS.MANAGED_8500 ? "portal_attestation_v1" : "client_self_send",
        finalSaleAcknowledged: finalSaleAck
      };

      draftOutput.textContent = buildClientForwardableDraft(payload);
      submitOutput.textContent = "Submitting to Apps Script...";
      const result = await postToAppsScript(payload);
      submitOutput.textContent = JSON.stringify(result, null, 2);
    } catch (err) {
      submitOutput.textContent = `Error: ${err.message}`;
    }
  });
});
