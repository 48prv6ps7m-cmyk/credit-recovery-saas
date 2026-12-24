const MAKE_DRAFT_WEBHOOK = "https://hook.us2.make.com/qoqojdmiciq8762u5xok9336a43d2gmb";
const MAKE_APPROVE_WEBHOOK = "https://hook.us2.make.com/mnhr4cigd12npcjyo78x52vzzi82w6qw";

// Optional UI-only gate: SHA-256 hex of your chosen admin passphrase (not real server auth)
const ADMIN_PASS_SHA256 = "";

const PDF_LIB_URL = ["https://cdnjs.cloudflare.com", "ajax", "libs", "pdf.js", "3.11.174", "pdf.min.js"].join("/");
const PDF_WORKER_URL = ["https://cdnjs.cloudflare.com", "ajax", "libs", "pdf.js", "3.11.174", "pdf.worker.min.js"].join("/");

const pdfScript = document.createElement("script");
pdfScript.src = PDF_LIB_URL;
pdfScript.onload = () => {
  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL;
  }
};
document.head.appendChild(pdfScript);

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function switchTab(tabId, btn) {
  document.getElementById("clientTab")?.classList.add("hidden");
  document.getElementById("adminTab")?.classList.add("hidden");
  document.getElementById(tabId)?.classList.remove("hidden");

  document.querySelectorAll(".tab-btn").forEach((b) => {
    b.classList.remove("active");
    b.setAttribute("aria-selected", "false");
  });
  if (btn) {
    btn.classList.add("active");
    btn.setAttribute("aria-selected", "true");
  }
}

function saveClientProfile() {
  const company = document.getElementById("clientCompany")?.value || "";
  const alias = document.getElementById("clientAlias")?.value || "";
  localStorage.setItem("vc_company", company);
  localStorage.setItem("vc_alias", alias);

  const status = document.getElementById("profileStatus");
  if (status) {
    status.innerText = "Workspace saved!";
  } else {
    alert("Workspace saved!");
  }
}

function updateKeyStatus(msg) {
  const status = document.getElementById("keyStatus");
  if (status) {
    status.innerText = msg;
  }
}

function clearStoredMakeKey() {
  localStorage.removeItem("vc_make_key");
  updateKeyStatus("Cleared — you'll be prompted on next approve.");
}

window.addEventListener("DOMContentLoaded", () => {
  const companyInput = document.getElementById("clientCompany");
  const aliasInput = document.getElementById("clientAlias");
  if (companyInput) companyInput.value = localStorage.getItem("vc_company") || "";
  if (aliasInput) aliasInput.value = localStorage.getItem("vc_alias") || "";
  updateKeyStatus(localStorage.getItem("vc_make_key") ? "Key saved in this browser" : "No key saved");
  renderQueue();

  const auditInput = document.getElementById("auditFiles");
  if (auditInput) {
    auditInput.addEventListener("change", async function (e) {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      let findings = [];
      for (const file of files) {
        if (file.name.toLowerCase().endsWith(".csv")) {
          findings = findings.concat(auditCSV(await file.text()));
        } else if (file.name.toLowerCase().endsWith(".pdf")) {
          findings = findings.concat(await auditPDF(file));
        }
      }
      displayFindings(findings);
    });
  }
});

function parseCSVLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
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

function auditCSV(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return [];
  const headers = parseCSVLine(lines[0]).map((h) => h.replace(/^"|"$/g, "").toLowerCase());
  const seen = new Set();
  const found = [];

  lines.slice(1).forEach((line) => {
    const cols = parseCSVLine(line).map((c) => c.replace(/^"|"$/g, ""));
    const row = {};
    headers.forEach((h, i) => (row[h] = cols[i] || ""));

    const vendor = (row.vendor || row.supplier || "Unknown Supplier").trim();
    const inv = (row.invoice || row["invoice #"] || row.ref || "N/A").trim();
    const amt = parseFloat(String(row.amount || row.total || "0").replace(/[^0-9.-]+/g, ""));
    const status = String(row.type || row.status || "").toLowerCase();

    if (Number.isNaN(amt) || amt === 0) return;
    const key = vendor.toLowerCase() + "_" + inv.toLowerCase();

    if (amt < 0 || status.includes("credit")) {
      found.push({ vendor, inv, reason: "Unapplied Credit Memo", amount: Math.abs(amt) });
    } else if (inv !== "N/A" && seen.has(key)) {
      found.push({ vendor, inv, reason: "Duplicate Invoice Payment", amount: amt });
    } else if (status.includes("overcharge") || status.includes("duplicate")) {
      found.push({ vendor, inv, reason: "Billing Overcharge", amount: amt });
    }
    if (inv !== "N/A") seen.add(key);
  });
  return found;
}

async function auditPDF(file) {
  if (!window.pdfjsLib) {
    alert("PDF engine still loading, please select the PDF again in 2 seconds.");
    return [];
  }
  const buf = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;
  let fullText = "";
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    fullText += content.items.map((it) => it.str).join(" ") + "\n";
  }

  const found = [];
  const invMatch = fullText.match(/(?:Invoice|Credit\s*Memo|Ref)[#:\s]*([A-Z0-9-]{4,15})/i);
  const inv = invMatch ? invMatch[1] : file.name.replace(/\.pdf$/i, "");
  const amounts = [...fullText.matchAll(/\$\s?([0-9,]+\.[0-9]{2})/g)].map((m) => parseFloat(m[1].replace(/,/g, "")));

  if (/credit\s*memo|credit\s*balance|overpayment/i.test(fullText) && amounts.length) {
    found.push({
      vendor: file.name.split("_")[0] || "PDF Supplier",
      inv,
      reason: "PDF Credit Memo / Overpayment",
      amount: Math.max(...amounts),
    });
  }
  return found;
}

function displayFindings(findings) {
  const body = document.getElementById("auditResultsBody");
  if (!body) return;
  body.innerHTML = "";
  let total = 0;

  if (!findings.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 5;
    td.innerText = "No duplicate invoices or unapplied credits detected in these files.";
    tr.appendChild(td);
    body.appendChild(tr);
  }

  findings.forEach((f) => {
    total += f.amount;
    const tr = document.createElement("tr");
    [f.vendor, f.inv, f.reason, "$" + f.amount.toFixed(2)].forEach((val) => {
      const td = document.createElement("td");
      td.innerText = val;
      tr.appendChild(td);
    });
    const tdAct = document.createElement("td");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-sm";
    btn.innerText = "Queue Claim";
    btn.onclick = () => queueClaimToMake(f);
    tdAct.appendChild(btn);
    tr.appendChild(tdAct);
    body.appendChild(tr);
  });

  const totalEl = document.getElementById("totalRecoverable");
  if (totalEl) {
    totalEl.innerText =
      "$" + total.toLocaleString("en-US", { minimumFractionDigits: 2 }) + " Recoverable Found (" + findings.length + " items)";
  }
  document.getElementById("scanSummary")?.classList.remove("hidden");
}

async function queueClaimToMake(f) {
  const company = f.company || document.getElementById("clientCompany")?.value || "Client Company";
  const alias = localStorage.getItem("vc_alias") || document.getElementById("clientAlias")?.value || "";
  const taskId = String(Math.floor(100 + Math.random() * 900));
  const vendorEmail =
    f.vendor_email ||
    prompt("Enter " + (f.vendor || "supplier") + "'s Accounts Receivable email:", "ar@supplier.com") ||
    "";

  const payload = {
    task_id: taskId,
    company,
    recovery_alias: alias,
    vendor: f.vendor || "Unknown Supplier",
    vendor_email: vendorEmail.trim(),
    invoice: f.inv || "N/A",
    amount: Number(f.amount || 0).toFixed(2),
    reason: f.reason || "Billing Discrepancy",
  };

  const q = JSON.parse(localStorage.getItem("vc_queue") || "[]");
  q.push({ ...payload, status: "PENDING" });
  localStorage.setItem("vc_queue", JSON.stringify(q));
  renderQueue();

  if (MAKE_DRAFT_WEBHOOK.startsWith("http")) {
    try {
      await fetch(MAKE_DRAFT_WEBHOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      console.error("Make draft webhook failed:", err);
    }
  }
  alert("Claim #" + taskId + " queued & sent to Make AI Agent for HITL approval!");
}

async function unlockAdmin() {
  const pass = document.getElementById("adminPassInput")?.value || "";
  if (ADMIN_PASS_SHA256) {
    const digest = await sha256Hex(pass);
    if (digest !== ADMIN_PASS_SHA256) {
      return alert("Wrong password");
    }
  } else if (!pass) {
    return alert("Enter an admin passphrase");
  }
  document.getElementById("adminLock")?.classList.add("hidden");
  document.getElementById("adminDashboard")?.classList.remove("hidden");
  updateKeyStatus(localStorage.getItem("vc_make_key") ? "Key saved in this browser" : "No key saved");
  renderQueue();
}

async function triggerMakeDraft() {
  await queueClaimToMake({
    company: document.getElementById("mCompany")?.value || "",
    vendor: document.getElementById("mVendor")?.value || "",
    vendor_email: document.getElementById("mVendorEmail")?.value || "",
    inv: document.getElementById("mInvoice")?.value || "",
    amount: parseFloat(document.getElementById("mAmount")?.value || "0"),
    reason: document.getElementById("mReason")?.value || "",
  });
}

function renderQueue() {
  const list = document.getElementById("localQueueList");
  if (!list) return;
  const q = JSON.parse(localStorage.getItem("vc_queue") || "[]");
  if (!q.length) {
    list.innerText = "No claims queued in this browser session yet.";
    return;
  }
  list.innerHTML = "";

  q.forEach((item, idx) => {
    const div = document.createElement("div");
    div.style.cssText = "border-top:1px solid #1e293b; padding:12px 0; display:flex; justify-content:space-between; align-items:center; gap:10px;";
    const info = document.createElement("div");
    info.innerText =
      "HITL #" + item.task_id + ": " + item.company + " -> " + item.vendor + " ($" + item.amount + " | " + item.reason + ") [" + item.status + "]";
    div.appendChild(info);

    if (item.status === "PENDING") {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn btn-sm";
      b.innerText = "Approve & Send";
      b.onclick = async () => {
        let mkKey = localStorage.getItem("vc_make_key");
        if (!mkKey) {
          mkKey = prompt("Enter your secret Make Webhook API Key (saved only in this browser):");
          if (!mkKey) return;
          mkKey = mkKey.trim();
          localStorage.setItem("vc_make_key", mkKey);
          updateKeyStatus("Key saved in this browser");
        }
        if (MAKE_APPROVE_WEBHOOK.startsWith("http")) {
          const res = await fetch(MAKE_APPROVE_WEBHOOK, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-make-apikey": mkKey,
            },
            body: JSON.stringify({ task_id: item.task_id, ...item }),
          });
          if (!res.ok) {
            localStorage.removeItem("vc_make_key");
            updateKeyStatus("Rejected — key cleared");
            return alert("Rejected by Make — key cleared, re-enter it and retry.");
          }
        }
        q[idx].status = "SENT";
        localStorage.setItem("vc_queue", JSON.stringify(q));
        renderQueue();
        alert("HITL #" + item.task_id + " approved & sent via Make!");
      };
      div.appendChild(b);
    }
    list.appendChild(div);
  });
}
