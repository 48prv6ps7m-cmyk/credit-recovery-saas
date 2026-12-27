
/**
 * VendorCredit AI — Client & Admin Portal Controller
 * Handles local CSV discrepancy scanning, PaidClients key verification,
 * payment-locked claim submission, and Admin HITL Queue actions.
 */

const API_URL = 'https://script.google.com/macros/s/AKfycbz4MLTNlq-4-ZrGD7WUoHU7aJ1Zti0bAHeOCDQAd4JTo2LrXxy5qyip55JAUO4hZMEOrg/exec';
const STORAGE_KEY = 'vca_client_session_v1';
const ADMIN_STORAGE_KEY = 'vca_admin_passcode_v1';

const state = {
  client: null, // { email, accessKey, plan }
  findings: [],
  claims: [],
  adminPasscode: ''
};

/* ---------------- DOM Helpers ---------------- */

function $(id) {
  return document.getElementById(id);
}

function setStatus(el, msg, type = 'info') {
  if (!el) return;
  el.textContent = msg;
  el.dataset.type = type;
  el.style.display = msg ? 'block' : 'none';
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[m]));
}

async function postApi(payload) {
  if (!API_URL || API_URL.startsWith('REPLACE_WITH_')) {
    throw new Error('Set your Google Apps Script Web App URL in app.js first.');
  }
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/* ---------------- PaidClients Session & Gate ---------------- */

function loadSavedSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.email && parsed.accessKey) return parsed;
  } catch (_) {}
  return null;
}

function saveSession(session) {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

function clearSession() {
  sessionStorage.removeItem(STORAGE_KEY);
  state.client = null;
}

function applyGateUi() {
  const loginBox = $('clientLoginBox');
  const workspace = $('clientWorkspace');
  const badge = $('activeClientBadge');

  if (state.client) {
    if (loginBox) loginBox.hidden = true;
    if (workspace) workspace.hidden = false;
    if (badge) {
      badge.textContent = `${state.client.email} • Plan: ${state.client.plan || 'active'}`;
    }
  } else {
    if (loginBox) loginBox.hidden = false;
    if (workspace) workspace.hidden = true;
    if (badge) badge.textContent = 'Locked';
  }
}

async function verifyAndUnlock(email, accessKey, silent = false) {
  const statusEl = $('clientLoginStatus');
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanKey = String(accessKey || '').trim();

  if (!cleanEmail || !cleanKey) {
    setStatus(statusEl, 'Enter both your paid email and access key.', 'error');
    return false;
  }

  if (!silent) setStatus(statusEl, 'Verifying access key against PaidClients...', 'info');

  try {
    const data = await postApi({
      action: 'verify_client',
      email: cleanEmail,
      accessKey: cleanKey
    });

    state.client = {
      email: data.email || cleanEmail,
      accessKey: cleanKey,
      plan: data.plan || 'active'
    };
    saveSession(state.client);
    applyGateUi();
    setStatus(statusEl, '', 'info');
    return true;
  } catch (err) {
    clearSession();
    applyGateUi();
    if (!silent) {
      setStatus(statusEl, err.message || 'Access denied. Confirm your Wise payment has been activated.', 'error');
    }
    return false;
  }
}

/* ---------------- Local CSV Discrepancy Scanner ---------------- */

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function scanLedgerCsv(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idxVendor = headers.findIndex((h) => h.includes('vendor') || h.includes('supplier'));
  const idxRef = headers.findIndex((h) => h.includes('inv') || h.includes('ref') || h.includes('doc'));
  const idxAmt = headers.findIndex((h) => h.includes('amount') || h.includes('total') || h.includes('amt'));

  const seen = new Map();
  const findings = [];

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const vendor = cols[idxVendor >= 0 ? idxVendor : 0] || 'Unknown Vendor';
    const ref = cols[idxRef >= 0 ? idxRef : 1] || `ROW-${i + 1}`;
    const rawAmt = String(cols[idxAmt >= 0 ? idxAmt : 2] || '0').replace(/[^0-9.-]/g, '');
    const amount = Number(rawAmt) || 0;

    const key = `${vendor.toLowerCase()}|${Math.abs(amount).toFixed(2)}`;
    if (amount < 0) {
      findings.push({ vendor, ref, issueType: 'Unapplied Credit', amount: Math.abs(amount) });
    } else if (seen.has(key)) {
      findings.push({ vendor, ref, issueType: 'Duplicate Payment', amount });
    } else {
      seen.set(key, ref);
    }
  }
  return findings;
}

function renderFindings() {
  const tbody = $('findingsBody');
  if (!tbody) return;
  if (!state.findings.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">No discrepancies scanned yet. Upload a CSV or add a claim manually.</td></tr>';
    return;
  }
  tbody.innerHTML = state.findings.map((f, idx) => `
    <tr>
      <td>${escapeHtml(f.vendor)}</td>
      <td>${escapeHtml(f.ref)}</td>
      <td><span class="pill">${escapeHtml(f.issueType)}</span></td>
      <td>$${Number(f.amount).toFixed(2)}</td>
      <td><button type="button" class="btn sm use-finding" data-idx="${idx}">Load into Claim</button></td>
    </tr>
  `).join('');

  tbody.querySelectorAll('.use-finding').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = state.findings[Number(btn.dataset.idx)];
      if (!f) return;
      $('claimVendor').value = f.vendor;
      $('claimRef').value = f.ref;
      $('claimType').value = f.issueType;
      $('claimAmount').value = f.amount;
      $('claimVendor').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });
}

/* ---------------- Claim Submission (Payment-Locked) ---------------- */

async function handleClaimSubmit(e) {
  e.preventDefault();
  const statusEl = $('claimStatus');

  if (!state.client || !state.client.email || !state.client.accessKey) {
    applyGateUi();
    setStatus(statusEl, 'Unlock the portal with your PaidClients email and access key first.', 'error');
    return;
  }

  const payload = {
    action: 'submit_claim',
    clientEmail: state.client.email,
    accessKey: state.client.accessKey,
    clientAlias: $('claimAlias').value.trim(),
    vendor: $('claimVendor').value.trim(),
    invoiceRef: $('claimRef').value.trim(),
    issueType: $('claimType').value.trim(),
    amount: Number($('claimAmount').value || 0),
    notes: $('claimNotes').value.trim()
  };

  setStatus(statusEl, 'Submitting verified claim...', 'info');
  try {
    const data = await postApi(payload);
    setStatus(statusEl, `Claim ${data.claimId} queued for HITL review.`, 'ok');
    $('claimForm').reset();
    if (state.adminPasscode) loadAdminClaims();
  } catch (err) {
    if (String(err.message).toLowerCase().includes('access') || String(err.message).toLowerCase().includes('inactive')) {
      clearSession();
      applyGateUi();
    }
    setStatus(statusEl, err.message, 'error');
  }
}

/* ---------------- Admin HITL Queue ---------------- */

function renderAdminClaims() {
  const tbody = $('adminClaimsBody');
  if (!tbody) return;
  if (!state.claims.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">No claims loaded.</td></tr>';
    return;
  }
  tbody.innerHTML = state.claims.map((c) => `
    <tr>
      <td><strong>${escapeHtml(c.ClaimID)}</strong></td>
      <td>${escapeHtml(c.ClientEmail)}<br><small class="muted">CC/Reply-To: ${escapeHtml(c.ClientAlias || '-')}</small></td>
      <td>${escapeHtml(c.Vendor)} (${escapeHtml(c.InvoiceRef)})</td>
      <td>$${Number(c.Amount || 0).toFixed(2)}</td>
      <td><span class="pill">${escapeHtml(c.Status)}</span></td>
      <td class="actions-cell">
        <button type="button" class="btn sm status-btn" data-id="${escapeHtml(c.ClaimID)}" data-status="approved_for_outreach">Approve</button>
        <button type="button" class="btn sm ghost status-btn" data-id="${escapeHtml(c.ClaimID)}" data-status="rejected">Reject</button>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('.status-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await postApi({
          action: 'update_claim_status',
          adminPasscode: state.adminPasscode,
          claimId: btn.dataset.id,
          status: btn.dataset.status
        });
        loadAdminClaims();
      } catch (err) {
        setStatus($('adminStatus'), err.message, 'error');
      }
    });
  });
}

async function loadAdminClaims() {
  const statusEl = $('adminStatus');
  setStatus(statusEl, 'Loading claims queue...', 'info');
  try {
    const data = await postApi({
      action: 'list_claims',
      adminPasscode: state.adminPasscode
    });
    state.claims = data.claims || [];
    renderAdminClaims();
    setStatus(statusEl, `Loaded ${state.claims.length} claim(s).`, 'ok');
  } catch (err) {
    setStatus(statusEl, err.message, 'error');
  }
}

/* ---------------- Tabs & Init ---------------- */

function initTabs() {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('[data-panel]').forEach((p) => {
        p.hidden = p.dataset.panel !== target;
      });
    });
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  initTabs();

  // Support URL query prefill (?email=...&key=...)
  const params = new URLSearchParams(window.location.search);
  const qEmail = params.get('email');
  const qKey = params.get('key');
  if (qEmail && $('clientEmail')) $('clientEmail').value = qEmail;
  if (qKey && $('clientAccessKey')) $('clientAccessKey').value = qKey;

  const saved = loadSavedSession();
  if (saved) {
    await verifyAndUnlock(saved.email, saved.accessKey, true);
  } else if (qEmail && qKey) {
    await verifyAndUnlock(qEmail, qKey, false);
  } else {
    applyGateUi();
  }

  $('clientLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await verifyAndUnlock($('clientEmail').value, $('clientAccessKey').value, false);
  });

  $('lockPortalBtn')?.addEventListener('click', () => {
    clearSession();
    applyGateUi();
    setStatus($('clientLoginStatus'), 'Portal locked.', 'info');
  });

  $('csvInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    state.findings = scanLedgerCsv(text);
    renderFindings();
  });

  $('claimForm')?.addEventListener('submit', handleClaimSubmit);

  const savedPass = sessionStorage.getItem(ADMIN_STORAGE_KEY);
  if (savedPass && $('adminPasscode')) $('adminPasscode').value = savedPass;

  $('adminLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    state.adminPasscode = $('adminPasscode').value.trim();
    sessionStorage.setItem(ADMIN_STORAGE_KEY, state.adminPasscode);
    $('adminQueueSection').hidden = false;
    await loadAdminClaims();
  });

  $('refreshClaimsBtn')?.addEventListener('click', loadAdminClaims);
  renderFindings();
});
