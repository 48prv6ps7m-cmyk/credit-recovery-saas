const SCRIPT_URL = "https://script.google.com/macros/s/AKfycby7j6b2ma4FZsrb8kdKt4IBRxheZTjrgET39WRL_-MItvfqht8KjFzmRTBSWXnvFlkbgw/exec";
const REQUEST_TIMEOUT_MS = 20000;

const tabClient = document.getElementById("tabClient");
const tabAdmin = document.getElementById("tabAdmin");
const clientView = document.getElementById("clientView");
const adminView = document.getElementById("adminView");

const errorPrompt = document.getElementById("errorPrompt");
const errorTitle = document.getElementById("errorTitle");
const errorMeta = document.getElementById("errorMeta");
const errorMessage = document.getElementById("errorMessage");
const errorRaw = document.getElementById("errorRaw");
const copyDiagBtn = document.getElementById("copyDiagBtn");
const dismissErrorBtn = document.getElementById("dismissErrorBtn");

const claimForm = document.getElementById("claimForm");
const clientStatus = document.getElementById("clientStatus");

const adminLoginBox = document.getElementById("adminLoginBox");
const adminPanel = document.getElementById("adminPanel");
const adminLoginForm = document.getElementById("adminLoginForm");
const adminLoginStatus = document.getElementById("adminLoginStatus");
const adminStatus = document.getElementById("adminStatus");
const claimsTableBody = document.getElementById("claimsTableBody");
const refreshClaimsBtn = document.getElementById("refreshClaimsBtn");
const adminLogoutBtn = document.getElementById("adminLogoutBtn");

let lastDiagnostics = null;

function getToken() { return sessionStorage.getItem("vc_admin_token") || ""; }
function setToken(t) { t ? sessionStorage.setItem("vc_admin_token", t) : sessionStorage.removeItem("vc_admin_token"); }

function clearError() {
  errorPrompt.classList.add("hidden");
  errorRaw.classList.add("hidden");
  lastDiagnostics = null;
}

function showErrorPrompt(diag) {
  lastDiagnostics = diag;
  errorPrompt.classList.remove("hidden");
  errorTitle.textContent = `${diag.code || "ERROR"} (${diag.stage || "client"})`;
  errorMeta.textContent = [
    diag.action ? `action: ${diag.action}` : "",
    diag.httpStatus ? `HTTP: ${diag.httpStatus}` : "",
    diag.webhookStatus ? `Make HTTP: ${diag.webhookStatus}` : "",
    diag.reqId ? `reqId: ${diag.reqId}` : ""
  ].filter(Boolean).join(" • ");
  errorMessage.textContent = diag.error || "Something went wrong.";
  errorRaw.textContent = JSON.stringify(diag, null, 2);
  errorRaw.classList.remove("hidden");
}

copyDiagBtn.addEventListener("click", async () => {
  if (!lastDiagnostics) return;
  try {
    await navigator.clipboard.writeText(JSON.stringify(lastDiagnostics, null, 2));
    copyDiagBtn.textContent = "Copied";
    setTimeout(() => (copyDiagBtn.textContent = "Copy Log"), 1500);
  } catch (_) {
    copyDiagBtn.textContent = "Select below";
  }
});
dismissErrorBtn.addEventListener("click", clearError);

function setStatus(el, msg, isError = false) {
  el.textContent = msg;
  el.className = "status " + (isError ? "err" : "ok");
}

async function apiPost(payload) {
  if (!SCRIPT_URL || SCRIPT_URL.includes("YOUR_APPS_SCRIPT_EXEC_URL_HERE")) {
    return { ok: false, stage: "config", code: "MISSING_SCRIPT_URL", action: payload.action, error: "Set SCRIPT_URL in app.js before testing." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let res;
  let rawText = "";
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
      error: isTimeout
        ? `Request timed out after ${REQUEST_TIMEOUT_MS / 1000}s.`
        : "Browser could not reach Apps Script (check URL, deployment access, or offline status).",
      detail: String(err && err.message ? err.message : err)
    };
  }
  clearTimeout(timer);

  try {
    const data = JSON.parse(rawText);
    if (!data.action) data.action = payload.action;
    if (!res.ok && data.ok !== false) {
      return { ok: false, stage: "http", code: `HTTP_${res.status}`, action: payload.action, httpStatus: res.status, error: rawText.slice(0, 240) };
    }
    return data;
  } catch (_) {
    const looksLikeHtml = /<!doctype html>|<html/i.test(rawText);
    return {
      ok: false,
      stage: "apps_script_deploy",
      code: looksLikeHtml ? "HTML_NOT_JSON" : "NON_JSON_RESPONSE",
      action: payload.action,
      httpStatus: res.status,
      error: looksLikeHtml
        ? "Apps Script returned HTML (often a Google login/permission wall—check Web App 'Who has access' is Anyone)."
        : "Apps Script returned a non-JSON response.",
      rawPreview: rawText.slice(0, 300)
    };
  }
}

tabClient.addEventListener("click", () => {
  tabClient.classList.add("active"); tabAdmin.classList.remove("active");
  clientView.classList.remove("hidden"); adminView.classList.add("hidden");
});

tabAdmin.addEventListener("click", () => {
  tabAdmin.classList.add("active"); tabClient.classList.remove("active");
  adminView.classList.remove("hidden"); clientView.classList.add("hidden");
  syncAdminView();
});

function syncAdminView() {
  if (getToken()) { adminLoginBox.classList.add("hidden"); adminPanel.classList.remove("hidden"); loadClaims(); }
  else { adminLoginBox.classList.remove("hidden"); adminPanel.classList.add("hidden"); }
}

claimForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearError();
  const fd = new FormData(claimForm);
  const amount = Number(fd.get("amount"));
  const email = String(fd.get("vendorEmail") || "").trim();

  if (!String(fd.get("company") || "").trim() || !String(fd.get("vendor") || "").trim() || !String(fd.get("invoice") || "").trim()) {
    return showErrorPrompt({ stage: "validation", code: "MISSING_FIELDS", action: "add_claim", error: "Fill in Company, Vendor, and Invoice #." });
  }
  if (!email.includes("@")) {
    return showErrorPrompt({ stage: "validation", code: "INVALID_EMAIL", action: "add_claim", error: "Enter a valid Vendor AP Email address." });
  }
  if (!(amount > 0)) {
    return showErrorPrompt({ stage: "validation", code: "INVALID_AMOUNT", action: "add_claim", error: "Amount must be greater than 0." });
  }

  setStatus(clientStatus, "Submitting claim...");
  const data = await apiPost({
    action: "add_claim",
    company: fd.get("company"),
    vendor: fd.get("vendor"),
    vendorEmail: email,
    invoice: fd.get("invoice"),
    currency: fd.get("currency"),
    amount,
    reason: fd.get("reason")
  });

  if (data.ok) {
    setStatus(clientStatus, data.warning ? `${data.claimId} saved (${data.warning})` : `Claim submitted (${data.claimId}).`);
    claimForm.reset();
  } else {
    setStatus(clientStatus, data.error || "Submission failed.", true);
    showErrorPrompt(data);
  }
});

adminLoginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearError();
  setStatus(adminLoginStatus, "Signing in...");
  const passcode = document.getElementById("adminPasscode").value;
  const data = await apiPost({ action: "admin_login", passcode });
  if (data.ok && data.token) {
    setToken(data.token);
    document.getElementById("adminPasscode").value = "";
    adminLoginStatus.textContent = "";
    syncAdminView();
  } else {
    setStatus(adminLoginStatus, data.error || "Sign-in failed.", true);
    showErrorPrompt(data);
  }
});

adminLogoutBtn.addEventListener("click", () => { setToken(""); clearError(); syncAdminView(); });
refreshClaimsBtn.addEventListener("click", loadClaims);

async function loadClaims() {
  clearError();
  setStatus(adminStatus, "Loading claims...");
  const data = await apiPost({ action: "list_claims", token: getToken() });
  if (!data.ok) {
    if (data.code === "TOKEN_EXPIRED" || data.code === "INVALID_SIGNATURE" || data.code === "MISSING_TOKEN") setToken("");
    setStatus(adminStatus, data.error || "Failed to load claims.", true);
    showErrorPrompt(data);
    if (!getToken()) syncAdminView();
    return;
  }
  renderClaims(data.claims || []);
  adminStatus.textContent = "";
}

function renderClaims(claims) {
  claimsTableBody.innerHTML = "";
  if (!claims.length) {
    claimsTableBody.innerHTML = '<tr><td colspan="6">No claims found.</td></tr>';
    return;
  }
  claims.forEach((c) => {
    const tr = document.createElement("tr");
    const status = String(c.status || "pending").toLowerCase();
    tr.innerHTML = `
      <td>${escapeHtml(c.id)}</td>
      <td><strong>${escapeHtml(c.company)}</strong><br><small>${escapeHtml(c.vendor)}</small></td>
      <td>${escapeHtml(c.invoice)}</td>
      <td>${escapeHtml(c.currency)} ${Number(c.amount || 0).toFixed(2)}</td>
      <td><span class="badge ${status}">${escapeHtml(status)}</span></td>
      <td>
        ${status === "pending" ? `
          <button class="btn primary sm" data-approve="${escapeHtml(c.id)}">Approve &amp; Send</button>
          <button class="btn danger sm" data-reject="${escapeHtml(c.id)}">Reject</button>
        ` : "—"}
      </td>
    `;
    claimsTableBody.appendChild(tr);
  });
  claimsTableBody.querySelectorAll("[data-approve]").forEach((b) => b.addEventListener("click", () => actOnClaim("approve_claim", b.dataset.approve)));
  claimsTableBody.querySelectorAll("[data-reject]").forEach((b) => b.addEventListener("click", () => actOnClaim("reject_claim", b.dataset.reject)));
}

async function actOnClaim(action, id) {
  clearError();
  setStatus(adminStatus, `${action === "approve_claim" ? "Approving" : "Rejecting"} ${id}...`);
  const data = await apiPost({ action, id, token: getToken() });
  if (data.ok) {
    setStatus(adminStatus, `Claim ${id} marked ${data.status}.`);
    loadClaims();
  } else {
    setStatus(adminStatus, data.error || "Action failed.", true);
    showErrorPrompt(data);
  }
}

function escapeHtml(str) {
  return String(str || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
