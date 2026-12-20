/**
 * site/serve.ts: local static preview and Verification Desk HTTP server.
 *
 * Serves a built static site from `siteDir` with strict path-traversal
 * protection, directory index fallback, and clean MIME headers. When `desk`
 * is supplied, mounts the local Verification Desk at `/_desk` bound to
 * 127.0.0.1 by default so verdicts write directly to the deployment's YAML
 * files through `applyDeskVerdict` and `engine.splicer`.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { Engine, ParsedDataset, ResolvedDataset } from '../engine.ts';
import {
  CALIBRATION_VERDICT_KEYS,
  buildBlindedCardView,
  latestLabelsBySampleId,
  loadCalibrationLabels,
  loadCalibrationSample,
  recordCalibrationLabel,
  type BlindCalibrationCard,
  type CalibrationLabelEntry,
  type CalibrationSampleManifest,
  type CalibrationVerdictKey
} from '../ops/calibrate.ts';
import {
  appendDeskSession,
  applyDeskVerdict,
  buildDeskPacket,
  buildDeskQueue,
  median,
  verdictSeconds,
  type DeskSessionRow,
  type DeskVerdictInput,
  type DeskVerdictKey
} from '../ops/desk.ts';
import { escapeHtml } from './config.ts';

export type ServeOptions = {
  siteDir: string;
  port?: number;
  host?: string;
  desk?: {
    dir: string;
    engine: Engine;
    resolved: ResolvedDataset;
    calibrate?: {
      calDir?: string;
      samplePath?: string;
      labelsPath?: string;
    };
  };
};

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8'
};

const MAX_BODY_BYTES = 1024 * 1024;

function sendText(res: ServerResponse, status: number, body: string, contentType = 'text/plain; charset=utf-8'): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  sendText(res, status, JSON.stringify(payload, null, 2) + '\n', 'application/json; charset=utf-8');
}

function isInsideDir(candidate: string, parentDir: string): boolean {
  return candidate === parentDir || candidate.startsWith(parentDir + sep);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        rejectPromise(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) {
          resolvePromise({});
          return;
        }
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise(new Error('Expected a JSON object body'));
          return;
        }
        resolvePromise(parsed as Record<string, unknown>);
      } catch (err) {
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', rejectPromise);
  });
}

function renderDeskHtml(deploymentName: string): string {
  const today = new Date().toISOString().slice(0, 10);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Verification Desk | ${escapeHtml(deploymentName)}</title>
  <style>
    :root {
      --bg: #faf9f6;
      --card: #ffffff;
      --ink: #1c1917;
      --muted: #57534e;
      --border: #e7e5e4;
      --accent: #1d4ed8;
      --ok: #15803d;
      --warn: #b45309;
      --bad: #b91c1c;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.5; }
    header { background: var(--card); border-bottom: 1px solid var(--border); padding: 0.85rem 1.25rem; display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; }
    header h1 { margin: 0; font-size: 1.15rem; font-family: Georgia, serif; }
    main { max-width: 980px; margin: 1.25rem auto 3rem; padding: 0 1.25rem; }
    .controls, .packet-card, .verdict-panel, .source-item { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 1rem 1.15rem; margin-bottom: 1rem; }
    .controls { display: flex; flex-wrap: wrap; gap: 0.75rem 1.25rem; align-items: end; }
    label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.82rem; color: var(--muted); font-weight: 600; }
    input[type="text"], input[type="date"], textarea, select { font: inherit; padding: 0.45rem 0.65rem; border: 1px solid var(--border); border-radius: 7px; background: var(--bg); color: var(--ink); }
    textarea { width: 100%; min-height: 64px; resize: vertical; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.86em; }
    .badges { display: flex; flex-wrap: wrap; gap: 0.45rem; margin: 0.5rem 0 0.8rem; }
    .badge { display: inline-flex; padding: 0.18rem 0.55rem; border-radius: 999px; border: 1px solid var(--border); font-size: 0.78rem; font-weight: 600; background: var(--bg); }
    .claim-box { font-size: 1.08rem; background: var(--bg); border-left: 4px solid var(--accent); padding: 0.8rem 1rem; border-radius: 6px; margin: 0.75rem 0; }
    .source-item { border-left: 4px solid var(--accent); }
    .excerpt { background: var(--bg); padding: 0.65rem 0.8rem; border-radius: 6px; font-style: italic; margin: 0.5rem 0 0; }
    .verdict-buttons { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.85rem; }
    button.vbtn { font: inherit; font-weight: 600; padding: 0.5rem 0.85rem; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--ink); cursor: pointer; }
    button.vbtn:hover { border-color: var(--accent); color: var(--accent); }
    button.vbtn kbd { display: inline-block; padding: 0.05rem 0.35rem; margin-right: 0.35rem; border: 1px solid var(--border); border-radius: 4px; font-family: ui-monospace, monospace; font-size: 0.8em; background: var(--card); }
    .status-msg { min-height: 1.4rem; font-size: 0.9rem; color: var(--muted); margin-top: 0.5rem; }
    .status-ok { color: var(--ok); }
    .status-err { color: var(--bad); }
    .dispute-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.6rem; margin-top: 0.75rem; padding-top: 0.75rem; border-top: 1px solid var(--border); }
    .session-bar { display: flex; flex-wrap: wrap; gap: 0.85rem; align-items: center; font-size: 0.85rem; color: var(--muted); }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Verification Desk: ${escapeHtml(deploymentName)}</h1>
      <div id="desk-session" class="session-bar">Loading queue...</div>
    </div>
    <div style="display:flex;gap:0.75rem;align-items:center;">
      <button id="desk-save-session" class="vbtn" type="button">Save session log</button>
      <a href="/">Site preview</a>
    </div>
  </header>
  <main>
    <div class="controls">
      <label>Reviewer role
        <input id="desk-reviewer" type="text" value="maintainer">
      </label>
      <label>Review date
        <input id="desk-date" type="date" value="${escapeHtml(today)}">
      </label>
      <label>Filter
        <select id="desk-filter">
          <option value="unverified">Unverified first</option>
          <option value="all">All queued records</option>
        </select>
      </label>
      <span id="desk-queue-pos" class="mono" style="margin-left:auto;">0 / 0</span>
    </div>

    <div id="desk-packet" class="packet-card">Loading verification queue...</div>

    <div class="verdict-panel">
      <label>Review note (required for 2 Partly, 3 Not stated and 6 Contradicted)
        <textarea id="desk-note" placeholder="What does the cited source state or omit?"></textarea>
      </label>
      <div class="dispute-fields">
        <label>Dispute claim (required for 5 Contested)
          <input id="desk-dispute-claim" type="text" placeholder="Competing claim statement">
        </label>
        <label>Held by (required for 5 Contested)
          <input id="desk-dispute-held-by" type="text" placeholder="Person, institution, or outlet">
        </label>
        <label>Dispute source ID (optional)
          <input id="desk-dispute-source" type="text" placeholder="source-slug">
        </label>
      </div>
      <div class="verdict-buttons">
        <button class="vbtn" type="button" data-verdict="1"><kbd>1</kbd>Verified</button>
        <button class="vbtn" type="button" data-verdict="2"><kbd>2</kbd>Partly</button>
        <button class="vbtn" type="button" data-verdict="3"><kbd>3</kbd>Not stated</button>
        <button class="vbtn" type="button" data-verdict="4"><kbd>4</kbd>Unreadable</button>
        <button class="vbtn" type="button" data-verdict="5"><kbd>5</kbd>Contested</button>
        <button class="vbtn" type="button" data-verdict="6"><kbd>6</kbd>Contradicted</button>
        <button class="vbtn" type="button" data-verdict="s"><kbd>s</kbd>Skip</button>
      </div>
      <div id="desk-status" class="status-msg" aria-live="polite"></div>
    </div>
  </main>
  <script type="module">
  (function () {
    function esc(v) {
      return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
    function safeUrl(u) {
      const s = String(u == null ? '' : u).trim();
      return /^https?:\\/\\//i.test(s) ? s : '#';
    }
    const state = { queue: [], index: 0, packet: null, shownAt: Date.now() };
    const packetEl = document.getElementById('desk-packet');
    const posEl = document.getElementById('desk-queue-pos');
    const sessionEl = document.getElementById('desk-session');
    const statusEl = document.getElementById('desk-status');
    const filterEl = document.getElementById('desk-filter');
    const reviewerEl = document.getElementById('desk-reviewer');
    const dateEl = document.getElementById('desk-date');
    const noteEl = document.getElementById('desk-note');
    const disputeClaimEl = document.getElementById('desk-dispute-claim');
    const disputeHeldEl = document.getElementById('desk-dispute-held-by');
    const disputeSourceEl = document.getElementById('desk-dispute-source');

    function renderSession(s) {
      if (!s) return;
      sessionEl.textContent =
        'Seen ' + s.seen +
        ' | Verified ' + s.verified +
        ' | Partly ' + s.partly +
        ' | Not stated ' + s.notSaid +
        ' | Unreadable ' + s.unreadable +
        ' | Contested ' + s.contested +
        ' | Contradicted ' + (s.contradicted == null ? 0 : s.contradicted) +
        ' | Skipped ' + s.skipped;
    }

    function renderPacket(packet) {
      state.packet = packet;
      state.shownAt = Date.now();
      if (!packet) {
        posEl.textContent = '0 / 0';
        packetEl.innerHTML = '<p>No records remaining in this queue.</p>';
        return;
      }
      posEl.textContent = (state.index + 1) + ' / ' + state.queue.length;
      const badges = [
        '<span class="badge">' + esc(packet.kind) + '</span>',
        packet.basis ? '<span class="badge">basis: ' + esc(packet.basis) + '</span>' : '',
        packet.confidence ? '<span class="badge">confidence: ' + esc(packet.confidence) + '</span>' : '',
        packet.verification ? '<span class="badge">verification: ' + esc(packet.verification) + '</span>' : '',
        packet.hasReview ? '<span class="badge">has review</span>' : '<span class="badge">unreviewed</span>'
      ].filter(Boolean).join('');

      const sourcesHtml = (packet.sources || []).map(function (src) {
        const href = src.url ? safeUrl(src.url) : '#';
        const arch = src.archive_url ? safeUrl(src.archive_url) : '#';
        return '<div class="source-item">' +
          '<p class="mono">' + (src.tier ? 'Tier ' + esc(src.tier) + ' | ' : '') + esc(src.id) + '</p>' +
          '<p><strong>' + esc(src.title || src.id) + '</strong></p>' +
          (src.publisher || src.date ? '<p style="color:var(--muted);margin:0;">' + esc([src.publisher, src.date, src.lang].filter(Boolean).join(' | ')) + '</p>' : '') +
          (src.excerpt ? '<p class="excerpt">' + esc(src.excerpt) + '</p>' : '') +
          (href !== '#' ? '<p><a href="' + esc(href) + '" target="_blank" rel="noreferrer noopener">' + esc(href) + '</a></p>' : '') +
          (arch !== '#' ? '<p><a href="' + esc(arch) + '" target="_blank" rel="noreferrer noopener">Archived snapshot</a></p>' : '') +
        '</div>';
      }).join('');

      packetEl.innerHTML =
        '<p class="mono">' + esc(packet.kind) + ' / ' + esc(packet.id) + '</p>' +
        '<h2 style="margin:0.2rem 0;">' + esc(packet.label) + '</h2>' +
        '<div class="badges">' + badges + '</div>' +
        '<div class="claim-box">' + esc(packet.claim) + '</div>' +
        '<h3>Cited sources (' + (packet.sources ? packet.sources.length : 0) + ')</h3>' +
        (sourcesHtml || '<p style="color:var(--muted);">No cited sources on this record.</p>');
    }

    async function loadQueue(idx) {
      const onlyUnverified = filterEl.value === 'unverified' ? '1' : '0';
      const targetIndex = typeof idx === 'number' ? idx : 0;
      const resp = await fetch('/_desk/api/queue?onlyUnverified=' + onlyUnverified + '&index=' + targetIndex);
      const data = await resp.json();
      state.queue = data.queue || [];
      state.index = state.queue.length ? Math.min(targetIndex, state.queue.length - 1) : 0;
      renderSession(data.session);
      renderPacket(data.packet);
    }

    async function submitVerdict(verdict) {
      if (!state.packet) return;
      statusEl.className = 'status-msg';
      statusEl.textContent = 'Submitting verdict ' + verdict + '...';
      const payload = {
        kind: state.packet.kind,
        id: state.packet.id,
        verdict: verdict,
        reviewer: reviewerEl.value.trim() || 'maintainer',
        date: dateEl.value.trim(),
        note: noteEl.value.trim(),
        shownAt: state.shownAt
      };
      if (verdict === '5') {
        payload.dispute = {
          claim: disputeClaimEl.value.trim(),
          held_by: disputeHeldEl.value.trim(),
          source: disputeSourceEl.value.trim() || undefined
        };
      }
      try {
        const resp = await fetch('/_desk/api/verdict', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || ('HTTP ' + resp.status));
        }
        renderSession(data.session);
        noteEl.value = '';
        if (verdict === '5') {
          disputeClaimEl.value = '';
          disputeHeldEl.value = '';
          disputeSourceEl.value = '';
        }
        statusEl.className = 'status-msg status-ok';
        statusEl.textContent = data.skipped
          ? 'Skipped ' + data.kind + ':' + data.id
          : 'Saved verdict ' + verdict + ' on ' + data.kind + ':' + data.id + ' (' + (data.verification || 'unchanged') + ')';
        const nextIdx = verdict === 's' ? (state.index + 1) % Math.max(state.queue.length, 1) : state.index;
        await loadQueue(nextIdx);
      } catch (err) {
        statusEl.className = 'status-msg status-err';
        statusEl.textContent = err && err.message ? err.message : String(err);
      }
    }

    document.querySelectorAll('[data-verdict]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        submitVerdict(btn.getAttribute('data-verdict'));
      });
    });

    document.getElementById('desk-save-session').addEventListener('click', async function () {
      const resp = await fetch('/_desk/api/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: dateEl.value.trim(),
          by: reviewerEl.value.trim() || 'maintainer'
        })
      });
      const data = await resp.json();
      if (resp.ok && data.ok) {
        statusEl.className = 'status-msg status-ok';
        statusEl.textContent = 'Appended session row to ' + data.path;
      } else {
        statusEl.className = 'status-msg status-err';
        statusEl.textContent = data.error || 'Failed to save session';
      }
    });

    filterEl.addEventListener('change', function () {
      loadQueue(0);
    });

    document.addEventListener('keydown', function (ev) {
      const tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        if (ev.key === 'Escape') ev.target.blur();
        return;
      }
      if (ev.key === '1' || ev.key === '2' || ev.key === '3' || ev.key === '4' || ev.key === '5' || ev.key === '6' || ev.key === 's' || ev.key === 'S') {
        ev.preventDefault();
        submitVerdict(ev.key.toLowerCase());
      }
    });

    loadQueue(0);
  })();
  </script>
</body>
</html>
`;
}

function renderCalibrateHtml(deploymentName: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Blinded Calibration | ${escapeHtml(deploymentName)}</title>
  <style>
    :root {
      --bg: #faf9f6;
      --card: #ffffff;
      --ink: #1c1917;
      --muted: #57534e;
      --border: #e7e5e4;
      --accent: #1d4ed8;
      --ok: #15803d;
      --warn: #b45309;
      --bad: #b91c1c;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.5; }
    header { background: var(--card); border-bottom: 1px solid var(--border); padding: 0.85rem 1.25rem; display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; justify-content: space-between; }
    header h1 { margin: 0; font-size: 1.15rem; font-family: Georgia, serif; }
    main { max-width: 980px; margin: 1.25rem auto 3rem; padding: 0 1.25rem; }
    .card-box, .key-panel, .source-item, .slot-item { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 1rem 1.15rem; margin-bottom: 1rem; }
    .progress { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9rem; color: var(--muted); }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.86em; }
    .muted { color: var(--muted); margin: 0.25rem 0; }
    .claim-box { font-size: 1.08rem; background: var(--bg); border-left: 4px solid var(--accent); padding: 0.8rem 1rem; border-radius: 6px; margin: 0.75rem 0; }
    .source-item { border-left: 4px solid var(--accent); }
    .excerpt { background: var(--bg); padding: 0.65rem 0.8rem; border-radius: 6px; font-style: italic; margin: 0.5rem 0 0; }
    label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.82rem; color: var(--muted); font-weight: 600; }
    textarea { font: inherit; padding: 0.45rem 0.65rem; border: 1px solid var(--border); border-radius: 7px; background: var(--bg); color: var(--ink); width: 100%; min-height: 64px; resize: vertical; }
    .key-buttons { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.85rem; }
    button.vbtn { font: inherit; font-weight: 600; padding: 0.5rem 0.85rem; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--ink); cursor: pointer; }
    button.vbtn:hover { border-color: var(--accent); color: var(--accent); }
    button.vbtn kbd { display: inline-block; padding: 0.05rem 0.35rem; margin-right: 0.35rem; border: 1px solid var(--border); border-radius: 4px; font-family: ui-monospace, monospace; font-size: 0.8em; background: var(--card); }
    .status-msg { min-height: 1.4rem; font-size: 0.9rem; color: var(--muted); margin-top: 0.5rem; }
    .status-ok { color: var(--ok); }
    .status-err { color: var(--bad); }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>Blinded Calibration: ${escapeHtml(deploymentName)}</h1>
      <div id="cal-progress" class="progress">0 / 0 - safe to pause and resume anytime</div>
    </div>
    <div><a href="/">Site preview</a></div>
  </header>
  <main>
    <div id="cal-card" class="card-box">Loading sample card...</div>

    <div class="key-panel">
      <label>Optional note
        <textarea id="cal-note" placeholder="Optional context for this label"></textarea>
      </label>
      <div class="key-buttons">
        <button class="vbtn" type="button" data-key="1"><kbd>1</kbd>Supported</button>
        <button class="vbtn" type="button" data-key="2"><kbd>2</kbd>Partly</button>
        <button class="vbtn" type="button" data-key="3"><kbd>3</kbd>Not stated</button>
        <button class="vbtn" type="button" data-key="4"><kbd>4</kbd>Unreadable</button>
        <button class="vbtn" type="button" data-key="5"><kbd>5</kbd>Contested</button>
        <button class="vbtn" type="button" data-key="6"><kbd>6</kbd>Contradicted</button>
        <button class="vbtn" type="button" data-key="s"><kbd>s</kbd>Skip</button>
      </div>
      <div id="cal-status" class="status-msg" aria-live="polite"></div>
    </div>
  </main>
  <script type="module">
  (function () {
    function esc(v) {
      return String(v == null ? '' : v)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
    function safeUrl(u) {
      const s = String(u == null ? '' : u).trim();
      return /^https?:\\/\\//i.test(s) ? s : '#';
    }
    const state = { card: null, pendingIds: [], skippedIds: new Set(), shownAt: Date.now(), busy: false };
    const cardEl = document.getElementById('cal-card');
    const progressEl = document.getElementById('cal-progress');
    const statusEl = document.getElementById('cal-status');
    const noteEl = document.getElementById('cal-note');

    function render(data) {
      if (data.progress) progressEl.textContent = data.progress + ' - safe to pause and resume anytime';
      state.pendingIds = Array.isArray(data.pendingIds) ? data.pendingIds : [];
      const card = data.card;
      if (!card) {
        state.card = null;
        cardEl.innerHTML = '<p>No cards remaining. All sample items are labelled.</p>';
        return;
      }
      state.card = card;
      state.shownAt = Date.now();
      const slots = (card.slots || []).map(function (s) {
        const pages = typeof s.page === 'number'
          ? '<p class="muted">page ' + esc(s.page) + (typeof s.pageEnd === 'number' && s.pageEnd !== s.page ? '-' + esc(s.pageEnd) : '') + '</p>'
          : '';
        const lines = typeof s.startLine === 'number'
          ? '<p class="muted">line ' + esc(s.startLine) + (typeof s.endLine === 'number' && s.endLine !== s.startLine ? '-' + esc(s.endLine) : '') + '</p>'
          : '';
        return '<div class="slot-item">' +
          '<p class="mono">' + esc(s.slot) + '</p>' +
          (s.quote ? '<p class="excerpt">' + esc(s.quote) + '</p>' : '') +
          pages + lines +
        '</div>';
      }).join('');
      const src = card.source || {};
      const meta = [src.publisher, src.date, src.lang].filter(Boolean).join(' | ');
      const href = src.url ? safeUrl(src.url) : '#';
      const arch = src.archive_url ? safeUrl(src.archive_url) : '#';
      cardEl.innerHTML =
        '<p class="mono">' + esc(card.sampleId) + '</p>' +
        '<h2 style="margin:0.2rem 0;">' + esc(card.label) + '</h2>' +
        '<div class="claim-box">' + esc(card.claim) + '</div>' +
        '<h3>Slots (' + (card.slots ? card.slots.length : 0) + ')</h3>' +
        (slots || '<p class="muted">No slots on this card.</p>') +
        '<h3>Captured source</h3>' +
        '<div class="source-item">' +
          '<p><strong>' + esc(src.title || src.id || card.sourceId) + '</strong></p>' +
          (meta ? '<p class="muted">' + esc(meta) + '</p>' : '') +
          (src.excerpt ? '<p class="excerpt">' + esc(src.excerpt) + '</p>' : '') +
          (href !== '#' ? '<p><a href="' + esc(href) + '" target="_blank" rel="noreferrer noopener">' + esc(href) + '</a></p>' : '') +
          (arch !== '#' ? '<p><a href="' + esc(arch) + '" target="_blank" rel="noreferrer noopener">Archived snapshot</a></p>' : '') +
        '</div>';
    }

    async function load(sampleId) {
      const query = sampleId ? '?sampleId=' + encodeURIComponent(sampleId) : '';
      const resp = await fetch('/_desk/api/calibrate/queue' + query);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || ('HTTP ' + resp.status));
      render(data);
    }

    async function submit(key) {
      if (!state.card || state.busy) return;
      state.busy = true;
      statusEl.className = 'status-msg';
      statusEl.textContent = 'Saving...';
      const currentId = state.card.sampleId;
      const payload = { sampleId: currentId, verdict: key, note: noteEl.value.trim(), shownAt: state.shownAt };
      try {
        const resp = await fetch('/_desk/api/calibrate/verdict', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) throw new Error(data.error || ('HTTP ' + resp.status));
        noteEl.value = '';
        if (data.skipped) {
          state.skippedIds.add(currentId);
        } else {
          state.skippedIds.delete(currentId);
        }
        statusEl.className = 'status-msg status-ok';
        statusEl.textContent = data.skipped ? 'Skipped ' + data.sampleId : 'Saved ' + data.sampleId;
        if (data.progress) progressEl.textContent = data.progress + ' - safe to pause and resume anytime';
        const remaining = state.pendingIds.filter(function (id) { return id !== currentId; });
        if (!data.skipped) state.pendingIds = remaining;
        const unskipped = remaining.find(function (id) { return !state.skippedIds.has(id); });
        const nextId = unskipped || data.nextSampleId || '';
        await load(nextId);
      } catch (err) {
        statusEl.className = 'status-msg status-err';
        statusEl.textContent = err && err.message ? err.message : String(err);
      } finally {
        state.busy = false;
      }
    }

    document.querySelectorAll('[data-key]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        submit(btn.getAttribute('data-key'));
      });
    });

    document.addEventListener('keydown', function (ev) {
      const tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        if (ev.key === 'Escape') ev.target.blur();
        return;
      }
      const key = ev.key.toLowerCase();
      if (key === '1' || key === '2' || key === '3' || key === '4' || key === '5' || key === '6' || key === 's') {
        ev.preventDefault();
        submit(key);
      }
    });

    load('').catch(function (err) {
      statusEl.className = 'status-msg status-err';
      statusEl.textContent = err && err.message ? err.message : String(err);
    });
  })();
  </script>
</body>
</html>
`;
}

interface CalibrationStatus {
  total: number;
  completed: number;
  pending: number;
  skipped: number;
  progress: string;
  pendingCards: BlindCalibrationCard[];
  pendingIds: string[];
}

function calibrationStatus(
  manifest: CalibrationSampleManifest,
  labels: readonly CalibrationLabelEntry[]
): CalibrationStatus {
  const latest = latestLabelsBySampleId(labels);
  let completed = 0;
  let skipped = 0;
  const pendingCards: BlindCalibrationCard[] = [];
  for (const card of manifest.cards) {
    const entry = latest.get(card.sampleId);
    if (!entry) {
      pendingCards.push(card);
      continue;
    }
    if (entry.verdictKey === 's' || entry.label === 'skipped') {
      skipped += 1;
      pendingCards.push(card);
      continue;
    }
    completed += 1;
  }
  const total = manifest.cards.length;
  return {
    total,
    completed,
    pending: pendingCards.length,
    skipped,
    progress: `${completed} / ${total}`,
    pendingCards,
    pendingIds: pendingCards.map((card) => card.sampleId)
  };
}

function resolveCalibrateConfig(
  calibrate: { calDir?: string; samplePath?: string; labelsPath?: string },
  deskDir: string
): { samplePath: string; labelsPath: string } {
  const calDir = calibrate.calDir !== undefined ? resolve(calibrate.calDir) : undefined;
  const samplePath =
    calibrate.samplePath !== undefined
      ? resolve(calibrate.samplePath)
      : join(calDir ?? join(resolve(deskDir), 'calibration'), 'sample-60.json');
  const labelsPath =
    calibrate.labelsPath !== undefined
      ? resolve(calibrate.labelsPath)
      : join(
          calDir ?? (calibrate.samplePath !== undefined ? dirname(samplePath) : join(resolve(deskDir), 'calibration')),
          'labels.jsonl'
        );
  return { samplePath, labelsPath };
}

/**
 * Start a local HTTP server for static site preview and optional Verification Desk.
 * Listens on 127.0.0.1 by default so YAML-writing desk endpoints stay local.
 */
export async function startSiteServer(
  opts: ServeOptions
): Promise<{ server: Server; url: string; close(): Promise<void> }> {
  const siteRoot = resolve(opts.siteDir);
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 4173;

  const calibrateConfig = opts.desk?.calibrate ? resolveCalibrateConfig(opts.desk.calibrate, opts.desk.dir) : null;

  const deskState = opts.desk
    ? {
        dir: resolve(opts.desk.dir),
        dataDir: resolve(opts.desk.dir, 'data'),
        engine: opts.desk.engine,
        resolved: opts.desk.resolved,
        durations: [] as number[],
        session: {
          date: new Date().toISOString().slice(0, 10),
          seen: 0,
          verified: 0,
          partly: 0,
          notSaid: 0,
          unreadable: 0,
          contested: 0,
          contradicted: 0,
          skipped: 0,
          medianSeconds: null as number | null
        } satisfies DeskSessionRow
      }
    : null;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}`);
      let pathname: string;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        sendText(res, 400, 'Malformed URL encoding');
        return;
      }
      if (pathname.includes('\0')) {
        sendText(res, 400, 'Invalid path');
        return;
      }

      if (deskState && (pathname === '/_desk' || pathname === '/_desk/' || pathname.startsWith('/_desk/'))) {
        if (req.method === 'GET' && (pathname === '/_desk' || pathname === '/_desk/')) {
          const html = calibrateConfig
            ? renderCalibrateHtml(deskState.engine.deployment.name)
            : renderDeskHtml(deskState.engine.deployment.name);
          sendText(res, 200, html, 'text/html; charset=utf-8');
          return;
        }

        if (calibrateConfig !== null) {
          if (
            pathname === '/_desk/api/queue' ||
            pathname === '/_desk/api/verdict' ||
            pathname === '/_desk/api/session'
          ) {
            sendJson(res, 409, { ok: false, error: 'Disabled in blinded calibration mode' });
            return;
          }

          if (req.method === 'GET' && pathname === '/_desk/api/calibrate/queue') {
            if (!existsSync(calibrateConfig.samplePath)) {
              sendJson(res, 404, { ok: false, error: 'Calibration sample not found' });
              return;
            }
            const manifest = loadCalibrationSample(calibrateConfig.samplePath);
            const labels = loadCalibrationLabels(calibrateConfig.labelsPath);
            const status = calibrationStatus(manifest, labels);
            const sampleParam = url.searchParams.get('sampleId');
            const indexParam = url.searchParams.get('index');
            let card: BlindCalibrationCard | null = null;
            if (sampleParam !== null && sampleParam.length > 0) {
              card = manifest.cards.find((item) => item.sampleId === sampleParam) ?? null;
              if (!card) {
                sendJson(res, 404, { ok: false, error: `Unknown calibration sample "${sampleParam}"` });
                return;
              }
            } else if (indexParam !== null && indexParam.length > 0) {
              const parsedIndex = Number(indexParam);
              if (!Number.isInteger(parsedIndex) || parsedIndex < 0 || parsedIndex >= manifest.cards.length) {
                sendJson(res, 404, { ok: false, error: 'Calibration sample index out of range' });
                return;
              }
              card = manifest.cards[parsedIndex] ?? null;
            } else {
              card = status.pendingCards[0] ?? null;
            }
            sendJson(res, 200, {
              mode: 'calibrate',
              blinded: true,
              total: status.total,
              completed: status.completed,
              pending: status.pending,
              skipped: status.skipped,
              progress: status.progress,
              card: card ? buildBlindedCardView(card, deskState.resolved) : null,
              pendingIds: status.pendingIds
            });
            return;
          }

          if (req.method === 'POST' && pathname === '/_desk/api/calibrate/verdict') {
            const body = await readJsonBody(req);
            const sampleId = typeof body.sampleId === 'string' ? body.sampleId.trim() : '';
            const verdict = typeof body.verdict === 'string' ? body.verdict : '';
            if (!sampleId || !(CALIBRATION_VERDICT_KEYS as readonly string[]).includes(verdict)) {
              sendJson(res, 400, { ok: false, error: 'Missing or invalid sampleId or verdict' });
              return;
            }
            if (!existsSync(calibrateConfig.samplePath)) {
              sendJson(res, 404, { ok: false, error: 'Calibration sample not found' });
              return;
            }
            const manifest = loadCalibrationSample(calibrateConfig.samplePath);
            if (!manifest.cards.some((item) => item.sampleId === sampleId)) {
              sendJson(res, 404, { ok: false, error: `Unknown calibration sample "${sampleId}"` });
              return;
            }
            const shownAt =
              typeof body.shownAt === 'number' && Number.isFinite(body.shownAt) ? body.shownAt : Date.now();
            const reviewer =
              typeof body.reviewer === 'string' && body.reviewer.trim() ? body.reviewer.trim() : 'maintainer';
            const date =
              typeof body.date === 'string' && body.date.trim()
                ? body.date.trim()
                : new Date().toISOString().slice(0, 10);
            const note = typeof body.note === 'string' ? body.note : undefined;
            const entry = recordCalibrationLabel(calibrateConfig.labelsPath, {
              manifest,
              sampleId,
              verdict: verdict as CalibrationVerdictKey,
              reviewer,
              date,
              seconds: verdict === 's' ? 0 : verdictSeconds(shownAt, Date.now()),
              ...(note !== undefined ? { note } : {})
            });
            const labels = loadCalibrationLabels(calibrateConfig.labelsPath);
            const status = calibrationStatus(manifest, labels);
            const nextCard =
              status.pendingCards.find((item) => item.sampleId !== entry.sampleId) ??
              status.pendingCards[0] ??
              null;
            sendJson(res, 200, {
              ok: true,
              blinded: true,
              sampleId: entry.sampleId,
              verdictKey: entry.verdictKey,
              label: entry.label,
              skipped: entry.verdictKey === 's',
              completed: status.completed,
              pending: status.pending,
              total: status.total,
              progress: status.progress,
              nextSampleId: nextCard ? nextCard.sampleId : null
            });
            return;
          }

          sendText(res, 404, 'Not found');
          return;
        }

        if (req.method === 'GET' && pathname === '/_desk/api/queue') {
          const kindsParam = url.searchParams.get('kinds');
          const kinds = kindsParam
            ? kindsParam.split(',').map((k) => k.trim()).filter(Boolean)
            : undefined;
          const onlyUnverified = url.searchParams.get('onlyUnverified') === '1';
          const queue = buildDeskQueue(deskState.engine, deskState.resolved, {
            ...(kinds && kinds.length > 0 ? { kinds } : {}),
            onlyUnverified
          });

          const targetKind = url.searchParams.get('kind');
          const targetId = url.searchParams.get('id');
          const indexParam = Number(url.searchParams.get('index') ?? '0');
          const safeIndex = Number.isInteger(indexParam) && indexParam >= 0 && indexParam < queue.length ? indexParam : 0;

          let packet = null;
          if (targetKind && targetId) {
            packet = buildDeskPacket(deskState.engine, deskState.resolved, { kind: targetKind, id: targetId });
          } else if (queue.length > 0) {
            const item = queue[safeIndex];
            packet = buildDeskPacket(deskState.engine, deskState.resolved, { kind: item.kind, id: item.id });
          }

          sendJson(res, 200, {
            total: queue.length,
            queue,
            packet,
            session: deskState.session
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/_desk/api/verdict') {
          const body = await readJsonBody(req);
          const kind = typeof body.kind === 'string' ? body.kind : '';
          const id = typeof body.id === 'string' ? body.id : '';
          const verdict = typeof body.verdict === 'string' ? (body.verdict as DeskVerdictKey) : '';
          const reviewer = typeof body.reviewer === 'string' && body.reviewer.trim() ? body.reviewer.trim() : 'maintainer';
          const date = typeof body.date === 'string' && body.date.trim() ? body.date.trim() : new Date().toISOString().slice(0, 10);
          const note = typeof body.note === 'string' ? body.note : undefined;
          const shownAt = typeof body.shownAt === 'number' ? body.shownAt : Date.now();
          const fields =
            body.fields && typeof body.fields === 'object' && !Array.isArray(body.fields)
              ? (body.fields as Record<string, unknown>)
              : undefined;
          const dispute =
            body.dispute && typeof body.dispute === 'object' && !Array.isArray(body.dispute)
              ? (body.dispute as { claim: string; held_by: string; source?: string })
              : undefined;

          if (!kind || !id || !['1', '2', '3', '4', '5', '6', 's'].includes(verdict)) {
            sendJson(res, 400, { ok: false, error: 'Missing or invalid kind, id, or verdict' });
            return;
          }

          const existing = deskState.resolved.index.get(`${kind}:${id}`);
          if (!existing) {
            sendJson(res, 404, { ok: false, error: `Record ${kind}:${id} not found` });
            return;
          }

          if (verdict === 's') {
            deskState.session.seen += 1;
            deskState.session.skipped += 1;
            sendJson(res, 200, {
              ok: true,
              skipped: true,
              changed: false,
              kind,
              id,
              seconds: 0,
              session: deskState.session
            });
            return;
          }

          const kindDef = deskState.engine.kinds.get(kind);
          if (!kindDef) {
            sendJson(res, 400, { ok: false, error: `Unknown kind "${kind}"` });
            return;
          }
          const dataFile = resolve(deskState.dataDir, kindDef.file);
          if (!isInsideDir(dataFile, deskState.dataDir) || !existsSync(dataFile)) {
            sendJson(res, 404, { ok: false, error: `Data file for kind "${kind}" not found` });
            return;
          }

          const fileText = readFileSync(dataFile, 'utf8');
          const verdictInput: DeskVerdictInput = {
            verdict: verdict as Exclude<DeskVerdictKey, 's'>,
            reviewer,
            date,
            ...(note !== undefined ? { note } : {}),
            ...(fields !== undefined ? { fields } : {}),
            ...(dispute !== undefined ? { dispute } : {})
          };

          const result = applyDeskVerdict(
            deskState.engine,
            fileText,
            existing.record as unknown as Record<string, unknown>,
            verdictInput
          );

          if (result.changed) {
            writeFileSync(dataFile, result.text, 'utf8');
            const parsedYaml: unknown = parseYaml(result.text);
            const rows = Array.isArray(parsedYaml) ? (parsedYaml as Record<string, unknown>[]) : [];
            const editedRow = rows.find((r) => r && typeof r === 'object' && r.id === id);
            if (editedRow) {
              const currentList = deskState.resolved.records[kind] ?? [];
              const nextList = currentList.map((item) =>
                item.id === id ? ({ ...item, ...editedRow } as { id: string }) : item
              );
              const nextRecords: ParsedDataset = {
                ...deskState.resolved.records,
                [kind]: nextList
              };
              deskState.resolved = deskState.engine.resolve(nextRecords);
            }
          }

          const secs = verdictSeconds(shownAt, Date.now());
          deskState.durations.push(secs);
          deskState.session.seen += 1;
          if (verdict === '1') deskState.session.verified += 1;
          else if (verdict === '2') deskState.session.partly += 1;
          else if (verdict === '3') deskState.session.notSaid += 1;
          else if (verdict === '4') deskState.session.unreadable += 1;
          else if (verdict === '5') deskState.session.contested += 1;
          else if (verdict === '6') deskState.session.contradicted = (deskState.session.contradicted ?? 0) + 1;
          deskState.session.medianSeconds = median(deskState.durations);

          const updatedEntry = deskState.resolved.index.get(`${kind}:${id}`);
          const updatedRec = (updatedEntry?.record ?? existing.record) as unknown as Record<string, unknown>;
          sendJson(res, 200, {
            ok: true,
            changed: result.changed,
            kind,
            id,
            seconds: secs,
            verification: typeof updatedRec.verification === 'string' ? updatedRec.verification : null,
            hasReview: Boolean(updatedRec.review && typeof updatedRec.review === 'object'),
            review: updatedRec.review ?? null,
            disputes: Array.isArray(updatedRec.disputes) ? updatedRec.disputes : [],
            session: deskState.session
          });
          return;
        }

        if (req.method === 'POST' && pathname === '/_desk/api/session') {
          const body = await readJsonBody(req);
          const row: DeskSessionRow = {
            ...deskState.session,
            date: typeof body.date === 'string' && body.date.trim() ? body.date.trim() : deskState.session.date,
            by: typeof body.by === 'string' && body.by.trim() ? body.by.trim() : 'maintainer'
          };
          const tsvPath = join(deskState.dir, 'desk-sessions.tsv');
          appendDeskSession(tsvPath, row);
          sendJson(res, 200, { ok: true, path: 'desk-sessions.tsv', row });
          return;
        }

        sendText(res, 404, 'Not found');
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed');
        return;
      }

      const relPath = pathname.replace(/^\/+/, '');
      const candidate = resolve(siteRoot, relPath);
      if (!isInsideDir(candidate, siteRoot)) {
        sendText(res, 403, 'Forbidden');
        return;
      }

      if (!existsSync(candidate)) {
        sendText(res, 404, 'Not found');
        return;
      }

      const stat = statSync(candidate);
      const filePath = stat.isDirectory() ? resolve(candidate, 'index.html') : candidate;
      if (!isInsideDir(filePath, siteRoot) || !existsSync(filePath) || !statSync(filePath).isFile()) {
        sendText(res, 404, 'Not found');
        return;
      }

      const ext = extname(filePath).toLowerCase();
      const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';
      const payload = readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(payload.length)
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(payload);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { ok: false, error: msg });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo | null;
  const boundPort = addr?.port ?? port;
  const url = `http://${host}:${boundPort}`;

  return {
    server,
    url,
    close(): Promise<void> {
      return new Promise((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    }
  };
}
