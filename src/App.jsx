import { useMemo, useRef, useState } from 'react';
import { DEFAULT_PRIORITY, applyPriority, chipKind } from './priority.js';

const MAX_SITES = 50;
// Change this to your own address: "Report Error" opens an email to it
const REPORT_EMAIL = 'support@example.com';

function normalize(raw) {
  let s = raw.trim();
  if (!s || s.startsWith('#')) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    return u.hostname.includes('.') ? u.href : null;
  } catch {
    return null;
  }
}

/* ---------- Drag-to-reorder priority chips ---------- */
function PriorityChips({ items, onChange, disabled }) {
  const dragFrom = useRef(null);
  const [over, setOver] = useState(null);

  const move = (from, to) => {
    if (from == null || to < 0 || to >= items.length || from === to) return;
    const next = [...items];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChange(next);
  };

  return (
    <div className="chips">
      {items.map((chip, i) => (
        <span
          key={chip}
          tabIndex={0}
          draggable={!disabled}
          className={`chip ${chipKind(chip)} ${over === i ? 'over' : ''}`}
          title="Drag to reorder (or Alt + ← / →)"
          onDragStart={(e) => {
            dragFrom.current = i;
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', chip);
          }}
          onDragOver={(e) => { e.preventDefault(); setOver(i); }}
          onDragLeave={() => setOver(null)}
          onDrop={(e) => {
            e.preventDefault();
            move(dragFrom.current, i);
            dragFrom.current = null;
            setOver(null);
          }}
          onDragEnd={() => { dragFrom.current = null; setOver(null); }}
          onKeyDown={(e) => {
            if (!e.altKey || disabled) return;
            if (e.key === 'ArrowLeft') { e.preventDefault(); move(i, i - 1); }
            if (e.key === 'ArrowRight') { e.preventDefault(); move(i, i + 1); }
          }}
        >
          {chip}
        </span>
      ))}
    </div>
  );
}

const PersonIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="8" r="4" /><path d="M4 21c0-4 4-6 8-6s8 2 8 6" />
  </svg>
);
const PeopleIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="9" cy="8" r="3.5" /><path d="M2 20c0-3.5 3.5-5.5 7-5.5s7 2 7 5.5" />
    <path d="M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5c2.5.6 4 2.2 4 5.5" />
  </svg>
);

export default function App() {
  const [text, setText] = useState('');
  const [priority, setPriority] = useState(DEFAULT_PRIORITY);
  const [mode, setMode] = useState('multiple'); // 'single' | 'multiple'
  const [rawResults, setRawResults] = useState([]);
  const [running, setRunning] = useState(false);
  const [total, setTotal] = useState(0);
  const [current, setCurrent] = useState('');
  const [error, setError] = useState('');
  const [showReport, setShowReport] = useState(false);
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState(false);
  const abortRef = useRef(null); // lets Stop / Reset cancel the running scan

  const parsed = useMemo(
    () => [...new Set(text.split(/[\r\n,]+/).map(normalize).filter(Boolean))],
    [text]
  );

  // Priority + mode are applied on the page, so changing them re-sorts results instantly
  const results = useMemo(() => applyPriority(rawResults, priority, mode), [rawResults, priority, mode]);
  const rows = useMemo(
    () => results.flatMap((r) => r.emails.map((e) => ({ website: r.url, ...e }))),
    [results]
  );

  async function start() {
    setError('');
    const urls = parsed.slice(0, MAX_SITES);
    if (!urls.length) {
      setError('Please enter at least one valid website URL or domain.');
      return;
    }
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setRawResults([]);
    setTotal(urls.length);
    setRunning(true);

    // One request scans ALL websites in parallel on the server; each result streams back as soon as it is ready.
    // Results are stored by position so the tables always stay in the same order as the websites entered.
    const slots = new Array(urls.length).fill(null);
    const publish = () => setRawResults(slots.filter(Boolean));
    let aborted = false;

    try {
      const res = await fetch('/api/scan-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) throw new Error('Bad response');

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop(); // the last piece may be an unfinished line
        let changed = false;
        for (const line of lines) {
          if (!line.trim()) continue;
          const { i, ...result } = JSON.parse(line);
          if (i >= 0 && i < slots.length) slots[i] = result;
          setCurrent(result.url);
          changed = true;
        }
        if (changed) publish();
      }
    } catch (err) {
      aborted = err?.name === 'AbortError';
    }

    if (abortRef.current !== ctrl) return; // Reset (or a newer run) already took over
    if (!aborted) {
      // connection dropped or server returned less than expected: never leave a website without a row
      urls.forEach((u, i) => { if (!slots[i]) slots[i] = { url: u, status: 'No response from server', pages: 0, emails: [] }; });
      publish();
    }
    setCurrent('');
    setRunning(false);
  }

  function reset() {
    abortRef.current?.abort();
    abortRef.current = null;
    setText('');
    setPriority(DEFAULT_PRIORITY);
    setMode('multiple');
    setRawResults([]);
    setTotal(0);
    setCurrent('');
    setError('');
    setRunning(false);
  }

  async function download() {
    const res = await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ results }),
    });
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'emails.xlsx';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const reportText = [
    'Email Extractor - error report',
    '',
    `What went wrong: ${note || '(not described)'}`,
    '',
    `Extraction mode: ${mode === 'single' ? 'Single Email ID' : 'Multiple Email ID'}`,
    `Priority: ${priority.join(', ')}`,
    `Websites entered (${parsed.length}):`,
    ...parsed.map((u) => `  ${u}`),
    '',
    'Results:',
    ...rawResults.map((r) => `  ${r.url} -> ${r.status} (${r.pages} pages, ${r.emails.length} emails)`),
    '',
    `Browser: ${navigator.userAgent}`,
  ].join('\n');

  async function copyReport() {
    try {
      await navigator.clipboard.writeText(reportText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* clipboard blocked */ }
  }

  function emailReport() {
    const url = `mailto:${REPORT_EMAIL}?subject=${encodeURIComponent('Email Extractor error report')}&body=${encodeURIComponent(reportText)}`;
    window.location.href = url;
  }

  const percent = total ? Math.round((rawResults.length / total) * 100) : 0;

  return (
    <div className="wrap">
      <h1>Website Email Extractor</h1>
      <p className="sub">Add website URLs or domains, get publicly listed emails in an Excel sheet.</p>

      <div className="panel">
        <div className="cols">
          {/* 1 - Websites */}
          <section>
            <h2><span className="step y">1</span> Websites<span className="req">*</span></h2>
            <p className="hint">One domain or URL per line</p>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={running}
              placeholder={'example.com\nanother-site.com\nhttps://third-site.io/contact'}
            />
            <div className="count-row">
              <span className={`pill ${parsed.length > MAX_SITES ? 'over' : ''}`}>
                {parsed.length}/{MAX_SITES} Unique websites entered
              </span>
            </div>
            {parsed.length > MAX_SITES && (
              <p className="err small">Only the first {MAX_SITES} websites will be scanned.</p>
            )}
          </section>

          <div className="right">
            {/* 2 - Email priority */}
            <section>
              <h2><span className="step y">2</span> Email priority<span className="req">*</span></h2>
              <p className="hint">Drag to reorder — higher is preferred</p>
              <div className="chip-box">
                <PriorityChips items={priority} onChange={setPriority} disabled={running} />
              </div>
            </section>

            {/* 3 - Extraction mode */}
            <section>
              <h2><span className="step y">3</span> Extraction mode</h2>
              <p className="hint">How many addresses to keep per website</p>
              <div className="seg">
                <button
                  type="button"
                  className={mode === 'single' ? 'active' : ''}
                  onClick={() => setMode('single')}
                >
                  <PersonIcon /> Single Email ID
                </button>
                <button
                  type="button"
                  className={mode === 'multiple' ? 'active' : ''}
                  onClick={() => setMode('multiple')}
                >
                  <PeopleIcon /> Multiple Email ID
                </button>
              </div>
            </section>
          </div>
        </div>

        {error && <p className="err">{error}</p>}

        <div className="actions">
          <button className="btn-main" onClick={start} disabled={running}>
            {running ? `Scanning… ${rawResults.length}/${total}` : 'Extract Emails'}
          </button>
          {running && <button className="btn-ghost" onClick={() => abortRef.current?.abort()}>Stop</button>}
          <button className="btn-ghost" onClick={reset}>Reset</button>
          <button className="btn-ghost" onClick={() => setShowReport(true)}>Report Error</button>
        </div>
      </div>

      {running && (
        <div className="card">
          <strong>Scanning… {rawResults.length} / {total} websites done</strong>
          <div className="bar"><div style={{ width: percent + '%' }} /></div>
          <span className="hint">Last finished: {current || '—'}</span>
        </div>
      )}

      {results.length > 0 && (
        <div className="card">
          <div className="card-head">
            <h3>Summary</h3>
            {!running && (
              <button className="btn-green" onClick={download}>Download Excel (.xlsx)</button>
            )}
          </div>
          <div className="scroll">
            <table>
              <thead><tr><th>Website</th><th>Status</th>{/*<th>Pages</th>*/}<th>Emails kept</th></tr></thead>
              <tbody>
                {results.map((r, i) => (
                  <tr key={i}>
                    <td>{r.url}</td>
                    <td><span className={`badage ${r.status === 'OK' ? 'ok' : 'bad'}`}>{r.status}</span></td>
                    {/*<td>{r.pages}</td>*/}
                    <td>{r.emails.length}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {rows.length > 0 && (
        <div className="card">
          <h3>Emails found ({rows.length})</h3>
          <div className="scroll">
            <table>
              <thead><tr><th>Website</th><th>Email</th><th>Matched priority</th>{/*<th>Found on page</th>*/}</tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td>{r.website}</td>
                    <td><strong>{r.email}</strong></td>
                    <td className="hint">{r.matched.length ? r.matched.join(', ') : '—'}</td>
                    {/*<td>{r.pages.map((p) => <div key={p}>{p}</div>)}</td>*/}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showReport && (
        <div className="overlay" onClick={() => setShowReport(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>Report an error</h3>
            <p className="hint">Describe the problem. Your settings, websites and results are added automatically.</p>
            <textarea
              className="note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. No emails found for example.com, but I can see one on its contact page"
            />
            <pre className="report">{reportText}</pre>
            <div className="actions">
              <button className="btn-main small" onClick={emailReport}>Email report</button>
              <button className="btn-ghost" onClick={copyReport}>{copied ? 'Copied!' : 'Copy report'}</button>
              <button className="btn-ghost" onClick={() => setShowReport(false)}>Close</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
