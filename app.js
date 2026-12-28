



/**
 * VendorCredit AI — Client & Admin Portal Controller
 * Sound cent-based accounting, interactive SVG analytics, one-time Supplier Directory,
 * PaidClients key gating, Sprint caps, multi-file CSV normalization, and Admin HITL Queue.
 */

const API_URL = 'https://script.google.com/macros/s/AKfycbwW4dq6I8Y3Rt5uL_8X_ixNA6JOkZZxRKa4IhmmY-6gRVXZ6RXEpqEL7rYB-kGH9t_q2g/exec';
const STORAGE_KEY = 'vca_client_session_v1';
const ADMIN_STORAGE_KEY = 'vca_admin_passcode_v1';
const SPRINT_FINDINGS_CAP = 10;
const SPRINT_INVOICE_CAP = 250;
const MONTHLY_INVOICE_CAP = 500;

const state = {
  client: null, // { email, accessKey, plan }
  findings: [],
  activeFilter: 'all',
  scannedRowCount: 0,
  suppliers: [],
  claims: [],
  adminPasscode: ''
};

/* ---------------- Helpers & Sound Accounting ---------------- */

const $ = (id) => document.getElementById(id);

function setStatus(el, msg, type = 'info') {
  if (!el) return;
  el.textContent = msg;
  el.dataset.type = type;
  el.style.display = msg ? 'block' : 'none';
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function toCents(val) {
  const raw = String(val ?? '').trim();
  const isParenNegative = /^\(.*\)$/.test(raw);
  const cleaned = raw.replace(/[^0-9.-]/g, '');
  const n = Number(cleaned);
  if (!isFinite(n)) return 0;
  const signed = isParenNegative && n > 0 ? -n : n;
  return Math.round(signed * 100);
}

function formatMoneyFromCents(cents, currency = 'USD') {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.round(cents)) / 100;
  return `${sign}${currency} ${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function getFeeRate(plan) {
  const p = String(plan || '').toLowerCase();
  if (p === 'annual_8500') return 0.075;
  if (p === 'monthly_850') return 0.10;
  return 0;
}

function isSprintAuditOnly() {
  return String(state.client?.plan || '').toLowerCase() === 'sprint_299';
}

function supplierStorageKey() {
  return `vca_suppliers_${String(state.client?.email || 'guest').toLowerCase()}`;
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
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch (_) {
    throw new Error(`Unexpected non-JSON response (${res.status}).`);
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

/* ---------------- PaidClients Gate ---------------- */

function loadSavedSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.email && parsed?.accessKey ? parsed : null;
  } catch (_) { return null; }
}

function saveSession(session) { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session)); }
function clearSession() { sessionStorage.removeItem(STORAGE_KEY); state.client = null; }

function applyGateUi() {
  const loginBox = $('clientLoginBox');
  const workspace = $('clientWorkspace');
  const badge = $('activeClientBadge');
  const sprintNotice = $('sprintScopeNotice');
  const claimForm = $('claimForm');
  const capBadge = $('invoiceCapBadge');

  if (state.client) {
    if (loginBox) loginBox.hidden = true;
    if (workspace) workspace.hidden = false;
    const auditOnly = isSprintAuditOnly();
    const cap = auditOnly ? SPRINT_INVOICE_CAP : MONTHLY_INVOICE_CAP;
    if (badge) badge.textContent = `${state.client.email} • Plan: ${state.client.plan}`;
    if (capBadge) capBadge.textContent = `Invoice Cap: ${cap}/batch`;
    if (sprintNotice) sprintNotice.hidden = !auditOnly;
    if (claimForm) {
      claimForm.querySelectorAll('input, select, textarea, button[type="submit"]').forEach((el) => {
        el.disabled = auditOnly;
      });
    }
  } else {
    if (loginBox) loginBox.hidden = false;
    if (workspace) workspace.hidden = true;
    if (badge) badge.textContent = 'Locked';
    if (sprintNotice) sprintNotice.hidden = true;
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
  if (!silent) setStatus(statusEl, 'Verifying access key...', 'info');
  try {
    const data = await postApi({ action: 'verify_client', email: cleanEmail, accessKey: cleanKey });
    state.client = { email: data.email || cleanEmail, accessKey: cleanKey, plan: data.plan || 'monthly_850' };
    saveSession(state.client);
    applyGateUi();
    setStatus(statusEl, '', 'info');
    await loadSuppliers();
    renderAnalytics();
    return true;
  } catch (err) {
    clearSession();
    applyGateUi();
    if (!silent) setStatus(statusEl, err.message, 'error');
    return false;
  }
}

/* ---------------- Supplier Directory (One-Time Add/Edit) ---------------- */

function loadLocalSuppliers() {
  try {
    const raw = localStorage.getItem(supplierStorageKey());
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) { return []; }
}

function saveLocalSuppliers(list) {
  try { localStorage.setItem(supplierStorageKey(), JSON.stringify(list)); } catch (_) {}
}

async function loadSuppliers() {
  state.suppliers = loadLocalSuppliers();
  if (state.client && API_URL && !API_URL.startsWith('REPLACE_WITH_')) {
    try {
      const data = await postApi({ action: 'list_suppliers', email: state.client.email, accessKey: state.client.accessKey });
      if (Array.isArray(data.suppliers) && data.suppliers.length) {
        state.suppliers = data.suppliers.map((s) => ({
          supplierId: s.SupplierID || '',
          vendorName: s.VendorName || '',
          billingEmail: s.BillingEmail || '',
          contactNote: s.ContactNote || '',
          defaultAlias: s.DefaultAlias || '',
          defaultCurrency: s.DefaultCurrency || 'USD'
        }));
        saveLocalSuppliers(state.suppliers);
      }
    } catch (_) { /* Fallback to local cache */ }
  }
  renderSuppliers();
}

function renderSuppliers() {
  const tbody = $('suppliersBody');
  const select = $('claimSupplierSelect');
  if (select) {
    select.innerHTML = '<option value="">-- Optional: auto-fill from saved supplier --</option>' +
      state.suppliers.map((s, i) => `<option value="${i}">${escapeHtml(s.vendorName)} (${escapeHtml(s.billingEmail || s.contactNote || 'no email')})</option>`).join('');
  }
  if (!tbody) return;
  if (!state.suppliers.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">No saved suppliers yet. Add one above to reuse across claims.</td></tr>';
    return;
  }
  tbody.innerHTML = state.suppliers.map((s, i) => `
    <tr>
      <td><strong>${escapeHtml(s.vendorName)}</strong></td>
      <td>${escapeHtml(s.billingEmail || '-')}</td>
      <td>${escapeHtml(s.contactNote || '-')}</td>
      <td>${escapeHtml(s.defaultAlias || '-')} (${escapeHtml(s.defaultCurrency || 'USD')})</td>
      <td class="actions-cell">
        <button type="button" class="btn sm ghost sup-edit" data-idx="${i}">Edit</button>
        <button type="button" class="btn sm sup-use" data-idx="${i}">Use in Claim</button>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('.sup-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const s = state.suppliers[Number(btn.dataset.idx)];
      if (!s) return;
      $('supId').value = s.supplierId || '';
      $('supVendor').value = s.vendorName || '';
      $('supEmail').value = s.billingEmail || '';
      $('supNote').value = s.contactNote || '';
      $('supAlias').value = s.defaultAlias || '';
      $('supCurrency').value = s.defaultCurrency || 'USD';
      $('supVendor').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  tbody.querySelectorAll('.sup-use').forEach((btn) => {
    btn.addEventListener('click', () => {
      applySupplierToClaim(state.suppliers[Number(btn.dataset.idx)]);
    });
  });
}

function applySupplierToClaim(s) {
  if (!s) return;
  $('claimVendor').value = s.vendorName || '';
  $('claimVendorEmail').value = s.billingEmail || '';
  $('claimVendorContactNote').value = s.contactNote || '';
  if (s.defaultAlias) $('claimAlias').value = s.defaultAlias;
  if (s.defaultCurrency) $('claimCurrency').value = s.defaultCurrency;
  $('claimVendor').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/* ---------------- Local CSV Audit, Normalization & Sound Math ---------------- */

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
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

function normalizeCsvRows(text, fallbackPrefix) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];

  const rawHeaders = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  const findCol = (candidates, fallback) => {
    const idx = rawHeaders.findIndex((h) => candidates.some((c) => h.includes(c)));
    return idx >= 0 ? idx : fallback;
  };

  const looksLikeHeader = rawHeaders.some((h) =>
    ['vendor', 'supplier', 'payee', 'inv', 'ref', 'doc', 'amount', 'total', 'amt', 'balance'].some((k) => h.includes(k))
  );

  const idxVendor = findCol(['vendor', 'supplier', 'payee', 'name'], 0);
  const idxRef = findCol(['invoice', 'inv', 'ref', 'doc', 'num', 'bill'], 1);
  const idxAmt = findCol(['amount', 'total', 'amt', 'balance', 'debit', 'credit'], 2);

  const startRow = looksLikeHeader ? 1 : 0;
  const rows = [];

  for (let i = startRow; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (!cols.some(Boolean)) continue;

    const vendor = (cols[idxVendor] || '').trim() || 'Unknown Vendor';
    const ref = (cols[idxRef] || '').trim() || `${fallbackPrefix}-R${i + 1}`;
    const cents = toCents(cols[idxAmt] ?? '0');

    rows.push({ vendor, ref, cents });
  }

  return rows;
}

function scanNormalizedRows(rows) {
  const cap = isSprintAuditOnly() ? SPRINT_INVOICE_CAP : MONTHLY_INVOICE_CAP;
  const cappedRows = rows.slice(0, cap);
  state.scannedRowCount = cappedRows.length;

  const seen = new Map();
  const findings = [];

  for (const r of cappedRows) {
    const absCents = Math.abs(r.cents);
    const key = `${r.vendor.toLowerCase()}|${absCents}`;

    if (r.cents < 0) {
      findings.push({ vendor: r.vendor, ref: r.ref, issueType: 'Unapplied Credit', amountCents: absCents });
    } else if (seen.has(key)) {
      findings.push({ vendor: r.vendor, ref: r.ref, issueType: 'Duplicate Payment', amountCents: absCents });
    } else {
      seen.set(key, r.ref);
    }
  }

  return isSprintAuditOnly() ? findings.slice(0, SPRINT_FINDINGS_CAP) : findings;
}

function renderAnalytics() {
  const totalCents = state.findings.reduce((sum, f) => sum + toCents(f.amountCents), 0);
  const rate = getFeeRate(state.client?.plan);
  const feeCents = Math.round(totalCents * rate);
  const netCents = totalCents - feeCents;

  if ($('kpiScanned')) $('kpiScanned').textContent = String(state.scannedRowCount);
  if ($('kpiFindings')) $('kpiFindings').textContent = String(state.findings.length);
  if ($('kpiGross')) $('kpiGross').textContent = formatMoneyFromCents(totalCents);
  if ($('kpiFee')) $('kpiFee').textContent = `${formatMoneyFromCents(feeCents)} (${(rate * 100).toFixed(1)}%)`;
  if ($('kpiNet')) $('kpiNet').textContent = formatMoneyFromCents(netCents);

  const buckets = [
    { key: 'Duplicate Payment', label: 'Duplicates', cents: 0 },
    { key: 'Unapplied Credit', label: 'Credits', cents: 0 },
    { key: 'Unit Price Overcharge', label: 'Overcharges', cents: 0 }
  ];
  state.findings.forEach((f) => {
    const b = buckets.find((x) => x.key === f.issueType);
    if (b) b.cents += toCents(f.amountCents);
  });

  const maxCents = Math.max(1, ...buckets.map((b) => b.cents));
  const chart = $('breakdownChart');
  if (chart) {
    chart.innerHTML = buckets.map((b, i) => {
      const barH = Math.round((b.cents / maxCents) * 110);
      const y = 130 - barH;
      const x = 40 + i * 150;
      return `
        <g>
          <rect x="${x}" y="${y}" width="84" height="${barH}" rx="6" fill="#10b981"></rect>
          <text x="${x + 42}" y="${Math.max(14, y - 6)}" text-anchor="middle" fill="#6ee7b7" font-size="11">${formatMoneyFromCents(b.cents)}</text>
          <text x="${x + 42}" y="150" text-anchor="middle" fill="#cbd5e1" font-size="12">${b.label}</text>
        </g>
      `;
    }).join('');
  }
}

function renderFindings() {
  const tbody = $('findingsBody');
  if (!tbody) return;
  const list = state.activeFilter === 'all'
    ? state.findings
    : state.findings.filter((f) => f.issueType === state.activeFilter);

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">No discrepancies in this view. Upload CSV file(s) or switch filters.</td></tr>';
    renderAnalytics();
    return;
  }

  const auditOnly = isSprintAuditOnly();
  tbody.innerHTML = list.map((f) => {
    const idx = state.findings.indexOf(f);
    return `
      <tr>
        <td>${escapeHtml(f.vendor)}</td>
        <td>${escapeHtml(f.ref)}</td>
        <td><span class="pill">${escapeHtml(f.issueType)}</span></td>
        <td>${escapeHtml(formatMoneyFromCents(f.amountCents))}</td>
        <td>${auditOnly ? '<span class="muted">Upgrade to queue</span>' : `<button type="button" class="btn sm use-finding" data-idx="${idx}">Load into Claim</button>`}</td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('.use-finding').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = state.findings[Number(btn.dataset.idx)];
      if (!f) return;
      $('claimVendor').value = f.vendor;
      const savedSup = state.suppliers.find((s) => s.vendorName.toLowerCase() === f.vendor.toLowerCase());
      if (savedSup) applySupplierToClaim(savedSup);
      $('claimRef').value = f.ref;
      $('claimType').value = f.issueType;
      $('claimAmount').value = (toCents(f.amountCents) / 100).toFixed(2);
      $('claimVendor').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  renderAnalytics();
}

/* ---------------- Claim Submission ---------------- */

async function handleClaimSubmit(e) {
  e.preventDefault();
  const statusEl = $('claimStatus');
  if (!state.client) { applyGateUi(); return; }
  if (isSprintAuditOnly()) {
    setStatus(statusEl, 'AP Recovery Sprint is audit-only. Upgrade to submit claims.', 'error');
    return;
  }

  const vendor = $('claimVendor').value.trim();
  const vendorEmail = $('claimVendorEmail').value.trim().toLowerCase();
  const vendorContactNote = $('claimVendorContactNote').value.trim();
  const clientAlias = $('claimAlias').value.trim();
  const currency = ($('claimCurrency').value.trim().toUpperCase().slice(0, 3)) || 'USD';
  const amountCents = toCents($('claimAmount').value);

  if (!vendorEmail && !vendorContactNote) {
    setStatus(statusEl, 'Provide a supplier billing email or a portal/phone contact note.', 'error');
    return;
  }

  const payload = {
    action: 'submit_claim',
    clientEmail: state.client.email,
    accessKey: state.client.accessKey,
    clientAlias,
    vendor,
    vendorEmail,
    vendorContactNote,
    invoiceRef: $('claimRef').value.trim(),
    proofRef: $('claimProofRef').value.trim(),
    issueType: $('claimType').value,
    currency,
    amount: amountCents / 100,
    notes: $('claimNotes').value.trim()
  };

  setStatus(statusEl, 'Submitting claim...', 'info');
  try {
    const data = await postApi(payload);
    setStatus(statusEl, `Claim ${data.claimId} queued for HITL review.`, 'ok');

    const existingIdx = state.suppliers.findIndex((s) => s.vendorName.toLowerCase() === vendor.toLowerCase());
    const supRecord = {
      supplierId: existingIdx >= 0 ? state.suppliers[existingIdx].supplierId : ('SUP-' + Date.now().toString().slice(-6)),
      vendorName: vendor,
      billingEmail: vendorEmail,
      contactNote: vendorContactNote,
      defaultAlias: clientAlias,
      defaultCurrency: currency
    };
    if (existingIdx >= 0) state.suppliers[existingIdx] = supRecord;
    else state.suppliers.push(supRecord);
    saveLocalSuppliers(state.suppliers);
    renderSuppliers();

    $('claimForm').reset();
    $('claimCurrency').value = 'USD';
    if (state.adminPasscode) loadAdminClaims();
  } catch (err) {
    setStatus(statusEl, err.message, 'error');
  }
}

/* ---------------- Admin Queue & Provisioning ---------------- */

function setAdminUnlocked(unlocked) {
  const authBox = $('adminAuthBox');
  const provSection = $('adminProvisionSection');
  const queueSection = $('adminQueueSection');
  if (authBox) authBox.hidden = unlocked;
  if (provSection) provSection.hidden = !unlocked;
  if (queueSection) queueSection.hidden = !unlocked;
}

function renderAdminClaims() {
  const tbody = $('adminClaimsBody');
  if (!tbody) return;
  if (!state.claims.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">No claims loaded.</td></tr>';
    return;
  }
  tbody.innerHTML = state.claims.map((c) => `
    <tr>
      <td><strong>${escapeHtml(c.ClaimID)}</strong><br><small class="muted">${escapeHtml(c.ClientPlan || '')}</small></td>
      <td>${escapeHtml(c.ClientEmail)}<br><small class="muted">CC: ${escapeHtml(c.ClientAlias || '-')}</small></td>
      <td>
        ${escapeHtml(c.Vendor)} (${escapeHtml(c.InvoiceRef)})<br>
        <small class="muted">AR: ${escapeHtml(c.VendorEmail || '-')}</small>
        ${c.VendorContactNote ? `<br><small class="muted">Note: ${escapeHtml(c.VendorContactNote)}</small>` : ''}
      </td>
      <td>
        ${escapeHtml(formatMoneyFromCents(toCents(c.Amount), c.Currency || 'USD'))}<br>
        <small class="muted">Fee: ${escapeHtml(formatMoneyFromCents(toCents(c.EstimatedFee), c.Currency || 'USD'))}</small>
      </td>
      <td><span class="pill">${escapeHtml(c.Status)}</span></td>
      <td class="actions-cell">
        <button type="button" class="btn sm status-btn" data-id="${escapeHtml(c.ClaimID)}" data-status="approved_for_outreach">Approve</button>
        <button type="button" class="btn sm ghost status-btn" data-id="${escapeHtml(c.ClaimID)}" data-status="outreach_sent">Sent</button>
        <button type="button" class="btn sm ghost status-btn" data-id="${escapeHtml(c.ClaimID)}" data-status="credit_posted">Credited</button>
        <button type="button" class="btn sm ghost status-btn" data-id="${escapeHtml(c.ClaimID)}" data-status="fee_invoiced">Invoiced</button>
        <button type="button" class="btn sm ghost status-btn" data-id="${escapeHtml(c.ClaimID)}" data-status="rejected">Reject</button>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('.status-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await postApi({ action: 'update_claim_status', adminPasscode: state.adminPasscode, claimId: btn.dataset.id, status: btn.dataset.status });
        loadAdminClaims();
      } catch (err) { setStatus($('adminStatus'), err.message, 'error'); }
    });
  });
}

async function loadAdminClaims() {
  setStatus($('adminStatus'), 'Loading claims...', 'info');
  try {
    const data = await postApi({ action: 'list_claims', adminPasscode: state.adminPasscode });
    state.claims = data.claims || [];
    setAdminUnlocked(true);
    renderAdminClaims();
    setStatus($('adminStatus'), `Unlocked • Loaded ${state.claims.length} claim(s).`, 'ok');
  } catch (err) {
    setAdminUnlocked(false);
    setStatus($('adminStatus'), err.message, 'error');
  }
}

/* ---------------- Init ---------------- */

function initTabs() {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.tab;
      document.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== t; });
    });
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  initTabs();

  const params = new URLSearchParams(window.location.search);
  const qEmail = params.get('email');
  const qKey = params.get('key');
  if (qEmail || qKey) window.history.replaceState({}, document.title, window.location.pathname);
  if (qEmail && $('clientEmail')) $('clientEmail').value = qEmail;
  if (qKey && $('clientAccessKey')) $('clientAccessKey').value = qKey;

  const saved = loadSavedSession();
  if (saved) await verifyAndUnlock(saved.email, saved.accessKey, true);
  else if (qEmail && qKey) await verifyAndUnlock(qEmail, qKey, false);
  else applyGateUi();

  $('clientLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await verifyAndUnlock($('clientEmail').value, $('clientAccessKey').value, false);
  });

  $('lockPortalBtn')?.addEventListener('click', () => { clearSession(); applyGateUi(); });

  $('supplierForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = $('supplierStatus');
    const record = {
      supplierId: $('supId').value.trim() || ('SUP-' + Date.now().toString().slice(-6)),
      vendorName: $('supVendor').value.trim(),
      billingEmail: $('supEmail').value.trim().toLowerCase(),
      contactNote: $('supNote').value.trim(),
      defaultAlias: $('supAlias').value.trim(),
      defaultCurrency: ($('supCurrency').value.trim().toUpperCase().slice(0, 3)) || 'USD'
    };
    const idx = state.suppliers.findIndex((s) => s.supplierId === record.supplierId || s.vendorName.toLowerCase() === record.vendorName.toLowerCase());
    if (idx >= 0) state.suppliers[idx] = record; else state.suppliers.push(record);
    saveLocalSuppliers(state.suppliers);
    renderSuppliers();
    $('supplierForm').reset();
    $('supId').value = '';
    $('supCurrency').value = 'USD';
    setStatus(statusEl, 'Supplier saved locally.', 'info');

    if (state.client && API_URL && !API_URL.startsWith('REPLACE_WITH_')) {
      try {
        await postApi({ action: 'upsert_supplier', email: state.client.email, accessKey: state.client.accessKey, ...record });
        setStatus(statusEl, 'Supplier saved and synced.', 'ok');
      } catch (err) { setStatus(statusEl, `Saved locally; sync note: ${err.message}`, 'error'); }
    }
  });

  $('claimSupplierSelect')?.addEventListener('change', (e) => {
    const idx = Number(e.target.value);
    if (!Number.isNaN(idx) && state.suppliers[idx]) applySupplierToClaim(state.suppliers[idx]);
  });

  document.querySelectorAll('.chart-filter').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.chart-filter').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.activeFilter = btn.dataset.filter;
      renderFindings();
    });
  });

  $('csvInput')?.addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    const statusEl = $('csvUploadStatus');
    if (!files.length) return;

    const cap = isSprintAuditOnly() ? SPRINT_INVOICE_CAP : MONTHLY_INVOICE_CAP;
    const normalized = [];

    for (let f = 0; f < files.length; f++) {
      const text = await files[f].text();
      const rows = normalizeCsvRows(text, `F${f + 1}`);
      normalized.push(...rows);
    }

    if (!normalized.length) {
      state.findings = [];
      state.scannedRowCount = 0;
      renderFindings();
      setStatus(statusEl, 'No valid invoice rows found in the selected CSV file(s).', 'error');
      return;
    }

    const totalBeforeCap = normalized.length;
    state.findings = scanNormalizedRows(normalized);
    renderFindings();

    const msg = totalBeforeCap > cap
      ? `Normalized ${files.length} file(s) (${totalBeforeCap} rows); scanned first ${cap} rows per plan cap.`
      : `Normalized ${files.length} file(s); scanned ${state.scannedRowCount} row(s) locally.`;
    setStatus(statusEl, msg, 'ok');
  });

  $('claimForm')?.addEventListener('submit', handleClaimSubmit);

  const savedPass = sessionStorage.getItem(ADMIN_STORAGE_KEY);
  if (savedPass && $('adminPasscode')) {
    $('adminPasscode').value = savedPass;
    state.adminPasscode = savedPass;
    await loadAdminClaims();
  }

  $('adminLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    state.adminPasscode = $('adminPasscode').value.trim();
    sessionStorage.setItem(ADMIN_STORAGE_KEY, state.adminPasscode);
    await loadAdminClaims();
  });

  $('lockAdminBtn')?.addEventListener('click', () => {
    state.adminPasscode = '';
    sessionStorage.removeItem(ADMIN_STORAGE_KEY);
    if ($('adminPasscode')) $('adminPasscode').value = '';
    if ($('provisionOutputBox')) $('provisionOutputBox').hidden = true;
    setAdminUnlocked(false);
    setStatus($('adminStatus'), 'Admin session locked.', 'info');
  });

  $('refreshClaimsBtn')?.addEventListener('click', loadAdminClaims);

  $('provisionClientForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = $('provisionStatus');
    const passcode = state.adminPasscode || $('adminPasscode')?.value.trim();
    if (!passcode) return setStatus(statusEl, 'Enter your Admin Passcode first.', 'error');
    state.adminPasscode = passcode;

    try {
      const data = await postApi({
        action: 'add_paid_client',
        adminPasscode: passcode,
        email: $('provEmail').value.trim().toLowerCase(),
        plan: $('provPlan').value,
        status: $('provStatus').value,
        accessKey: $('provKey').value.trim(),
        rotateKey: Boolean($('provRotateKey')?.checked)
      });
      const portalUrl = new URL('portal.html', window.location.href);
      portalUrl.searchParams.set('email', data.email);
      portalUrl.searchParams.set('key', data.accessKey);
      $('provisionInviteText').value = [
        'Your VendorCredit AI portal access is active.',
        `Portal Link: ${portalUrl.toString()}`,
        `Email: ${data.email}`,
        `Access Key: ${data.accessKey}`,
        `Plan: ${data.plan}`
      ].join('\n');
      $('provisionOutputBox').hidden = false;
      setStatus(statusEl, data.updated ? `Updated ${data.email}.` : `Added ${data.email}.`, 'ok');
      $('provKey').value = '';
      if ($('provRotateKey')) $('provRotateKey').checked = false;
    } catch (err) { setStatus(statusEl, err.message, 'error'); }
  });

  $('copyInviteBtn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('provisionInviteText').value || '');
      setStatus($('provisionStatus'), 'Invite copied.', 'ok');
    } catch (_) { setStatus($('provisionStatus'), 'Copy manually from the box.', 'info'); }
  });

  renderSuppliers();
  renderFindings();
});
