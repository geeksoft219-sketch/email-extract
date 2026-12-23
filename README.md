# Email Extractor - React + Node (Demo)

Why a Node server? Browsers block React from reading other websites (CORS), so the
React page asks a small Node/Express server to fetch the sites and find the emails.

## Setup
1. Install Node.js (LTS) from https://nodejs.org
2. In this folder:
       npm install
       npm run dev
3. Open http://localhost:5173

## Use
Paste URLs / domains (one per line) -> Extract Emails -> Download Excel (.xlsx).

## Features
1. Websites box with a live "x/50 Unique websites entered" counter
2. Email priority: drag the chips to reorder (or focus a chip and press Alt + Left/Right).
   Higher = preferred. "@domain" means the email is on the website's own domain.
   "info@" style chips match the start of the address; @gmail/@hotmail/@yahoo match free mail.
3. Extraction mode: Single Email ID (best one per website) or Multiple Email ID (all, best first)
- Extract Emails / Stop / Reset / Report Error (set REPORT_EMAIL at the top of src/App.jsx)
- Changing priority or mode re-sorts the results instantly, and the Excel file uses the same order.
- The scanner checks up to 8 pages per site, prioritizes contact/about pages, and discovers relevant links from pages it scans. It reads fetched HTML, so emails rendered only by client-side JavaScript may not be found.

## Files
- src/App.jsx          React page (full UI)
- src/priority.js      priority ranking + single/multiple mode logic
- src/main.jsx, src/index.css, index.html, vite.config.js
- server/index.js      Express API: /api/scan and /api/export (Excel)
- server/scanner.js    crawler + email finder

## Run as one server (optional)
    npm run build
    npm start        -> http://localhost:5000

Use responsibly: collect only publicly listed business emails and follow anti-spam/privacy laws.
