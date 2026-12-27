const SCRIPT_URL = "https://script.google.com/macros/s/AKfycbz4MLTNlq-4-ZrGD7WUoHU7aJ1Zti0bAHeOCDQAd4JTo2LrXxy5qyip55JAUO4hZMEOrg/exec";
const REQUEST_TIMEOUT_MS = 20000;

let lastDiagnostics = null;

function getToken() { return sessionStorage.getItem("vc_admin_token") || ""; }
function setToken(t) { t ? sessionStorage.setItem("vc_admin_token", t) : sessionStorage.removeItem("vc_admin_token"); }

function showErrorPrompt(diag) {
  lastDiagnostics = diag;
  const banner = document.getElementById("errorPrompt");
  if (!banner) return;
  banner.classList.remove("hidden");
  document.getElementById("errorTitle").textContent = `${diag.code || "ERROR"} (${diag.stage || "client"})`;
  document.getElementById("errorMeta").textContent = [
    diag.action ? `action: ${diag.action}` : "",
    diag.httpStatus ? `HTTP: ${diag.httpStatus}` : "",
    diag.webhookStatus ? `Make HTTP: ${diag.webhookStatus}` : "",
    diag.reqId ? `reqId: ${diag.reqId}` : ""
  ].filter(Boolean).join(" • ");
  document.getElementById("errorMessage").textContent = diag.error || "Something went wrong.";
  const raw = document.getElementById("errorRaw");
  raw.textContent = JSON.stringify(diag, null, 2);
  raw.classList.remove("hidden");
}

function clearError() {
  const banner = document.getElementById("errorPrompt");
  if (banner) banner.classList.add("hidden");
  lastDiagnostics = null;
}

document.getElementById("dismissErrorBtn")?.addEventListener("click", clearError);
document.getElementById("copyDiagBtn")?.addEventListener("click", async () => {
  if (!lastDiagnostics) return;
  const btn = document.getElementById("copyDiagBtn");
  try {
    await navigator.clipboard.writeText(JSON.stringify(lastDiagnostics, null, 2));
    btn.textContent = "Copied!";
    setTimeout(() => (btn.textContent = "Copy Log"), 1500);
  } catch (_) {
    btn.textContent = "Select below";
  }
});

function setInlineStatus(id, msg, isErr = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg;
  el.className = "status-msg" + (isErr ? " status-err" : "");
}

async function apiPost(payload) {
  if (!SCRIPT_URL || SCRIPT_URL.includes("YOUR_APPS_SCRIPT_EXEC_URL_HERE")) {
    return { ok: false, stage: "config", code: "MISSING_SCRIPT_URL", action: payload.action, error: "Paste your Apps Script /exec URL into SCRIPT_URL in app.js." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res, rawText = "";

  try {
    res = await fetch(SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    rawText = await res.text();
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = err && err.name === "AbortError";
    return {
      ok: false,
      stage: "network",
      code: isTimeout ? "REQUEST_TIMEOUT" : "FETCH_FAILED",
      action: payload.action,
      httpStatus: 0,
      error: isTimeout ? `Timed out after ${REQUEST_TIMEOUT_MS / 1000}s.` : "Could not reach Apps Script. Check URL and deployment access."
    };
  }
  clearTimeout(timer);

  try {
    const data = JSON.parse(rawText);
    if (!data.action) data.action = payload.action;
    return data;
  } catch (_) {
    const isHtml = /<!doctype html>|<html/i.test(rawText);
    return {
      ok: false,
      stage: "apps_script_deploy",
      code: isHtml ? "HTML_NOT_JSON" : "NON_JSON_RESPONSE",
      action: payload.action,
      httpStatus: res.status,
      error: isHtml ? "Apps Script returned HTML instead of JSON. Set Web App access to 'Anyone'." : "Non-JSON response from Apps Script.",
      rawPreview: rawText.slice(0, 250)
    };
  }
}

/* ---------- Client Profile ---------- */
function saveClientProfile() {
  const company = document.getElementById("clientCompany").value.trim();
  const alias = document.getElementById("clientAlias").value.trim();
  if (!company) return setInlineStatus("profileStatus", "Enter your company name.", true);
  localStorage.setItem("vc_client_company", company);
  localStorage.setItem("vc_client_alias", alias);
  setInlineStatus("profileStatus", "Saved locally.");
}

// Restore saved profile on load
window.addEventListener("DOMContentLoaded", () => {
  const c = localStorage.getItem("vc_client_company");
  const a = localStorage.getItem("vc_client_alias");
  if (c) document.getElementById("clientCompany").value = c;
  if (a) document.getElementById("clientAlias").value = a;
});

/* ---------- Admin Auth & Queue ---------- */
function syncAdminUI() {
  const lock = document.getElementById("adminLock");
  const dash = document.getElementById("adminDashboard");
  if (getToken()) {
    lock.classList.add("hidden");
    dash.classList.remove("hidden");
    loadAdminClaims();
  } else {
    lock.classList.remove("hidden");
    dash.classList.add("hidden");
  }
}

async function unlockAdmin() {
  clearError();
  const passcode = document.getElementById("adminPassInput").value;
  if (!passcode) return setInlineStatus("adminStatus", "Enter password.", true);
  setInlineStatus("adminStatus", "Verifying...");

  const data = await apiPost({ action: "admin_login", passcode });
  if (data.ok && data.token) {
    setToken(data.token);
    document.getElementById("adminPassInput").value = "";
    setInlineStatus("adminStatus", "");
    syncAdminUI();
  } else {
    setInlineStatus("adminStatus", data.error || "Sign-in failed.", true);
    showErrorPrompt(data);
  }
}

function logoutAdmin() {
  setToken("");
  clearError();
  syncAdminUI();
}

async function triggerMakeDraft() {
  clearError();
  const payload = {
    action: "add_claim",
    company: document.getElementById("mCompany").value.trim(),
    vendor: document.getElementById("mVendor").value.trim(),
    vendorEmail: document.getElementById("mVendorEmail").value.trim(),
    invoice: document.getElementById("mInvoice").value.trim(),
    currency: "USD",
    amount: Number(document.getElementById("mAmount").value || 0),
    reason: document.getElementById("mReason").value.trim()
  };

  if (!payload.company || !payload.vendor || !payload.invoice || !(payload.amount > 0)) {
    return showErrorPrompt({ stage: "validation", code: "MISSING_FIELDS", action: "add_claim", error: "Company, Supplier, Invoice #, and positive Amount are required." });
  }

  setInlineStatus("manualStatus", "Sending to Apps Script & Make...");
  const data = await apiPost(payload);
  if (data.ok) {
    setInlineStatus("manualStatus", `Queued (${data.claimId})`);
    ["mVendor", "mVendorEmail", "mInvoice", "mAmount", "mReason"].forEach(id => (document.getElementById(id).value = ""));
    loadAdminClaims();
  } else {
    setInlineStatus("manualStatus", data.error || "Failed.", true);
    showErrorPrompt(data);
  }
}

async function loadAdminClaims() {
  setInlineStatus("keyStatus", "Refreshing...");
  const data = await apiPost({ action: "list_claims", token: getToken() });
  if (!data.ok) {
    if (["TOKEN_EXPIRED", "INVALID_SIGNATURE", "MISSING_TOKEN"].includes(data.code)) setToken("");
    setInlineStatus("keyStatus", data.error || "Load failed.", true);
    showErrorPrompt(data);
    if (!getToken()) syncAdminUI();
    return;
  }
  setInlineStatus("keyStatus", `${(data.claims || []).length} claims loaded.`);
  renderQueue(data.claims || []);
}

function renderQueue(claims) {
  const box = document.getElementById("localQueueList");
  if (!claims.length) {
    box.innerHTML = "<p style='color:#94a3b8;'>No claims found in Google Sheets yet.</p>";
    return;
  }

  const rows = claims.map(c => {
    const st = String(c.status || "pending").toLowerCase();
    return `
      <tr>
        <td><strong>${esc(c.company)}</strong><br><small style="color:#94a3b8;">${esc(c.vendor)}</small></td>
        <td>${esc(c.invoice)}</td>
        <td>${esc(c.currency)} ${Number(c.amount || 0).toFixed(2)}</td>
        <td><span class="badge ${st}">${esc(st)}</span></td>
        <td>
          ${st === "pending" ? `
            <button type="button" class="btn btn-sm" onclick="actOnClaim('approve_claim','${esc(c.id)}')">Approve &amp; Send</button>
            <button type="button" class="btn btn-sm btn-danger" onclick="actOnClaim('reject_claim','${esc(c.id)}')">Reject</button>
          ` : "—"}
        </td>
      </tr>
    `;
  }).join("");

  box.innerHTML = `
    <table>
      <thead><tr><th>Company / Vendor</th><th>Invoice</th><th>Amount</th><th>Status</th><th>Action</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

async function actOnClaim(action, id) {
  clearError();
  setInlineStatus("keyStatus", `${action === "approve_claim" ? "Approving" : "Rejecting"} ${id}...`);
  const data = await apiPost({ action, id, token: getToken() });
  if (data.ok) {
    setInlineStatus("keyStatus", `Claim ${id} marked ${data.status}.`);
    loadAdminClaims();
  } else {
    setInlineStatus("keyStatus", data.error || "Action failed.", true);
    showErrorPrompt(data);
  }
}

function esc(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
