FROM python:3.12-slim

WORKDIR /app

COPY vca_pdf_scanner/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY vca_pdf_scanner/main.py .

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
