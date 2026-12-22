import express from 'express';
import ExcelJS from 'exceljs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeUrl, scanSite } from './scanner.js';

const app = express();
const PORT = process.env.PORT || 5000;
app.use(express.json({ limit: '5mb' }));

// Scan all websites in one request. The server runs many in parallel (a browser only allows ~6
// requests at once) and sends each result back as soon as it is ready, one JSON object per line.
const SITE_CONCURRENCY = Number(process.env.SITE_CONCURRENCY) || 20;
const MAX_SITES = 50;

async function scanOne(raw) {
  const url = normalizeUrl(raw);
  if (!url) return { url: String(raw), status: 'Invalid URL', pages: 0, emails: [] };
  try {
    return await scanSite(url);
  } catch (err) {
    return { url, status: 'Error: ' + (err?.name || 'unknown'), pages: 0, emails: [] };
  }
}

app.post('/api/scan-batch', async (req, res) => {
  const urls = Array.isArray(req.body?.urls) ? req.body.urls.slice(0, MAX_SITES) : [];
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no', // stop nginx from holding back the live results
  });
  let next = 0;
  let closed = false;
  res.on('close', () => (closed = true)); // Stop / Reset: don't start more sites
  const worker = async () => {
    while (next < urls.length && !closed) {
      const index = next++;
      const result = await scanOne(urls[index]);
      if (!closed) res.write(JSON.stringify({ index, result }) + '\n');
    }
  };
  await Promise.all(Array.from({ length: SITE_CONCURRENCY }, worker));
  res.end();
});

const cleanSite = (u) => String(u).replace(/^https?:\/\//i, '').replace(/\/+$/, '');

// Build the Excel file from the results the page already has
app.post('/api/export', async (req, res) => {
  const results = Array.isArray(req.body?.results) ? req.body.results : [];
  const wb = new ExcelJS.Workbook();

  const emails = wb.addWorksheet('Emails');
  emails.columns = [
    { header: 'Website', key: 'website', width: 38 },
    { header: 'Email', key: 'email', width: 36 },
    //{ header: 'Found On Page', key: 'page', width: 60 },
  ];
  for (const r of results) {
    // No email (site did not open / nothing found): keep the website with a blank cell to fill manually
    const list = r.emails?.length ? r.emails : [{ email: '' }];
    for (const e of list) {
      emails.addRow({ website: cleanSite(r.url), email: String(e.email), /*page: (e.pages || []).join('\n')*/ });
    }
  }

  /*const summary = wb.addWorksheet('Summary');
  summary.columns = [
    { header: 'Website', key: 'website', width: 38 },
    { header: 'Status', key: 'status', width: 28 },
    { header: 'Pages Scanned', key: 'pages', width: 16 },
    { header: 'Emails Found', key: 'count', width: 14 },
  ];
  for (const r of results) {
    summary.addRow({ website: cleanSite(r.url), status: String(r.status), pages: Number(r.pages) || 0, count: (r.emails || []).length });
  }*/

  for (const ws of [emails, /*summary */]) {
    const head = ws.getRow(1);
    head.font = { name: 'Arial', bold: true, color: { argb: 'FFFFFFFF' } };
    head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
    ws.eachRow((row, n) => {
      row.alignment = { vertical: 'top', wrapText: true };
      if (n > 1) row.font = { name: 'Arial', size: 10 };
    });
  }

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="emails.xlsx"');
  await wb.xlsx.write(res);
  res.end();
});

// After "npm run build" the same server also serves the React app
const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.listen(PORT, () => console.log(`API running on http://localhost:${PORT}`));
