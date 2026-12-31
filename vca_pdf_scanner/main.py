# vca_pdf_scanner/main.py
import io
import os
import re
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pypdf import PdfReader

ACCESS_KEY = os.environ.get("VCA_PDF_ACCESS_KEY", "")
ALLOWED_ORIGINS = [
    "https://vendorcreditai.online",
    "https://www.vendorcreditai.online",
]

app = FastAPI(title="vca-pdf-scanner")

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["POST", "OPTIONS"],
    allow_headers=["Content-Type", "X-Access-Key"],
)

AMOUNT_RE = re.compile(r"(?:USD|CAD|EUR|GBP|JMD|\$)\s?\d[\d,]*(?:\.\d{2})?", re.IGNORECASE)
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
REF_RE = re.compile(r"(?:INV|CLM|REF|PO)[-#:\s]*[A-Z0-9-]+", re.IGNORECASE)


@app.get("/health")
def health():
    return {"ok": True, "service": "vca-pdf-scanner"}


@app.post("/scan-pdf")
async def scan_pdf(
    file: UploadFile = File(...),
    x_access_key: str | None = Header(default=None),
):
    if ACCESS_KEY and x_access_key != ACCESS_KEY:
        raise HTTPException(status_code=401, detail="Unauthorized")

    if file.content_type not in ("application/pdf", "application/octet-stream"):
        raise HTTPException(status_code=400, detail="Only PDF files are accepted")

    raw = await file.read()
    if len(raw) > 15 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="PDF exceeds 15 MB limit")

    reader = PdfReader(io.BytesIO(raw))
    pages = [f"[Page {i + 1}]\n{page.extract_text() or ''}" for i, page in enumerate(reader.pages)]
    full_text = "\n".join(pages)

    return {
        "ok": True,
        "filename": file.filename,
        "page_count": len(reader.pages),
        "signals": {
            "amounts_found": AMOUNT_RE.findall(full_text)[:25],
            "emails_found": sorted(set(EMAIL_RE.findall(full_text)))[:25],
            "references_found": sorted(set(REF_RE.findall(full_text)))[:25],
        },
        "preview": full_text[:3000],
    }
