/**
 * site/client.ts: self-contained browser ES module generator (`assets/app.js`).
 *
 * Drives the light/dark theme toggle, fetches `dataset.json` via `data-root`,
 * and powers the Explorer, Timeline, Network, and slide-over `#inspector` UI
 * with zero external dependencies and strict XSS escaping.
 */

export function renderClientScript(): string {
  return `// DeepEpisteme interactive client script (vanilla ES module, zero dependencies)
(function () {
  const BASIS_ORDER = ['documented', 'reported', 'inferred', 'unsubstantiated'];
  const TITLE_FIELDS = [
    'name_en',
    'title_en',
    'legal_name_en',
    'name',
    'title',
    'label',
    'question',
    'description',
    'summary',
    'id'
  ];

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeHref(url) {
    const trimmed = String(url == null ? '' : url).trim();
    if (!trimmed || /[\\u0000-\\u0020\\u007f]/.test(trimmed)) return '#';
    const lower = trimmed.toLowerCase();
    const allowed = ['http://', 'https://', '/', './', '../', '#'];
    for (let i = 0; i < allowed.length; i++) {
      if (lower.startsWith(allowed[i])) return trimmed;
    }
    return '#';
  }

  function isObj(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function sanitizeSlug(value) {
    const cleaned = String(value == null ? '' : value)
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+/, '')
      .replace(/-+$/, '');
    return cleaned.length > 0 ? cleaned : 'record';
  }

  function titleOf(record, kind) {
    if (!isObj(record)) return String(kind || 'Record');
    for (let i = 0; i < TITLE_FIELDS.length; i++) {
      const v = record[TITLE_FIELDS[i]];
      if (typeof v === 'string' && v.trim().length > 0) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    }
    if (record.holder && record.role) return String(record.holder) + ' / ' + String(record.role);
    if (record.from && record.to) return String(record.from) + ' -> ' + String(record.to);
    return String(kind || 'Untitled');
  }

  function formatDate(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
    try {
      return new Date(ms).toISOString().slice(0, 10);
    } catch {
      return null;
    }
  }

  function collectText(value, out) {
    if (typeof value === 'string') {
      if (value.trim()) out.push(value);
      return;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      out.push(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) collectText(value[i], out);
      return;
    }
    if (isObj(value)) {
      const keys = Object.keys(value);
      for (let i = 0; i < keys.length; i++) collectText(value[keys[i]], out);
    }
  }

  function formatFieldValue(value) {
    if (value == null) return '-';
    if (typeof value === 'string') return value || '-';
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) {
      if (value.length === 0) return '-';
      return value.map(formatFieldValue).join(', ');
    }
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  function initThemeToggle() {
    const btn = document.getElementById('theme-toggle');
    if (!btn) return;
    function syncLabel() {
      const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      btn.textContent = current === 'dark' ? 'Light mode' : 'Dark mode';
      btn.setAttribute('aria-pressed', current === 'dark' ? 'true' : 'false');
    }
    syncLabel();
    btn.addEventListener('click', function () {
      const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try {
        localStorage.setItem('de-theme', next);
      } catch {}
      syncLabel();
    });
  }

  function indexDataset(dataset) {
    const entries = [];
    const byKey = new Map();
    const byId = new Map();
    const kindsById = new Map();
    const sourcesById = new Map();

    const kinds = Object.keys(dataset || {}).filter(function (k) {
      return k !== 'meta' && Array.isArray(dataset[k]);
    });

    for (let i = 0; i < kinds.length; i++) {
      const kind = kinds[i];
      const list = dataset[kind];
      for (let j = 0; j < list.length; j++) {
        const rec = list[j];
        if (!isObj(rec) || typeof rec.id !== 'string' || !rec.id) continue;
        if (kind === 'source') sourcesById.set(rec.id, rec);
        const set = kindsById.get(rec.id) || new Set();
        set.add(kind);
        kindsById.set(rec.id, set);
      }
    }

    const usedSlugs = new Map();
    for (let i = 0; i < kinds.length; i++) {
      const kind = kinds[i];
      const list = dataset[kind];
      for (let j = 0; j < list.length; j++) {
        const rec = list[j];
        if (!isObj(rec) || typeof rec.id !== 'string' || !rec.id) continue;
        const shared = (kindsById.get(rec.id) && kindsById.get(rec.id).size > 1);
        const base = shared ? sanitizeSlug(kind) + '--' + sanitizeSlug(rec.id) : sanitizeSlug(rec.id);
        const seen = usedSlugs.get(base) || 0;
        usedSlugs.set(base, seen + 1);
        const slug = seen === 0 ? base : base + '-' + (seen + 1);

        const parts = [kind, rec.id];
        collectText(rec, parts);
        const entry = {
          kind: kind,
          id: rec.id,
          slug: slug,
          title: titleOf(rec, kind),
          basis: typeof rec.basis === 'string' ? rec.basis : '',
          confidence: typeof rec.confidence === 'string' ? rec.confidence : '',
          verification: typeof rec.verification === 'string' ? rec.verification : '',
          record: rec,
          searchText: parts.join(' ').toLowerCase()
        };
        entries.push(entry);
        byKey.set(kind + ':' + rec.id, entry);
        const arr = byId.get(rec.id) || [];
        arr.push(entry);
        byId.set(rec.id, arr);
      }
    }

    return { entries: entries, byKey: byKey, byId: byId, sourcesById: sourcesById, kinds: kinds };
  }

  function createInspector(root, idx) {
    const aside = document.getElementById('inspector');
    const backdrop = document.getElementById('inspector-backdrop');
    if (!aside) return { open: function () {}, close: function () {} };

    function close() {
      aside.hidden = true;
      aside.innerHTML = '';
      if (backdrop) backdrop.hidden = true;
    }

    if (backdrop) {
      backdrop.addEventListener('click', close);
    }
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !aside.hidden) close();
    });

    function open(entry) {
      if (!entry) return;
      const rec = entry.record || {};
      const pageHref = root + 'e/' + encodeURIComponent(entry.slug) + '/';
      const jsonHref = root + 'e/' + encodeURIComponent(entry.slug) + '.json';

      const badges = [
        entry.basis
          ? '<span class="badge badge-basis-' + esc(entry.basis) + '"><span class="dot dot-' + esc(entry.basis) + '" aria-hidden="true"></span>Basis: ' + esc(entry.basis) + '</span>'
          : '',
        entry.confidence ? '<span class="badge">Confidence: ' + esc(entry.confidence) + '</span>' : '',
        entry.verification ? '<span class="badge">Verification: ' + esc(entry.verification) + '</span>' : ''
      ].filter(Boolean).join(' ');

      let intervalHtml = '';
      if (isObj(rec.interval)) {
        const iv = rec.interval;
        const raw = isObj(iv.raw) ? iv.raw : {};
        const lines = [];
        if (raw.start || raw.end) lines.push('Authored: ' + esc(raw.start || '?') + ' to ' + esc(raw.end || '?'));
        if (iv.status) lines.push('Status: ' + esc(iv.status));
        const se = formatDate(iv.startEarliest);
        const sl = formatDate(iv.startLatest);
        if (se && sl) lines.push('Start range: ' + esc(se === sl ? se : se + ' .. ' + sl));
        const ee = formatDate(iv.endEarliest);
        const el = formatDate(iv.endLatest);
        if (ee || el) lines.push('End range: ' + esc(ee && el ? (ee === el ? ee : ee + ' .. ' + el) : (ee || el)));
        const lo = formatDate(iv.lastObserved);
        if (lo) lines.push('Last observed: ' + esc(lo));
        if (iv.trimmed) lines.push('End trimmed at dataset cutoff');
        if (iv.startClamped) lines.push('Start clamped to resolved end');
        intervalHtml = '<div class="inspector-section"><h3>Interval</h3><p>' + lines.join('<br>') + '</p></div>';
      }

      let disputesHtml = '';
      if (Array.isArray(rec.disputes) && rec.disputes.length > 0) {
        const cards = rec.disputes.map(function (d) {
          if (!isObj(d)) return '';
          return '<div class="dispute-card">' +
            '<p><strong>' + esc(d.claim || '-') + '</strong></p>' +
            (d.held_by ? '<p class="dispute-by">Held by ' + esc(d.held_by) + (d.status ? ' (' + esc(d.status) + ')' : '') + '</p>' : '') +
            (d.assessment ? '<p>' + esc(d.assessment) + '</p>' : '') +
            (d.source ? '<p class="mono">Source: ' + esc(d.source) + '</p>' : '') +
            '</div>';
        }).join('');
        disputesHtml = '<div class="inspector-section"><h3>Disputes (' + rec.disputes.length + ')</h3>' + cards + '</div>';
      }

      let reviewHtml = '';
      if (isObj(rec.review)) {
        const rv = rec.review;
        const meta = [rv.by, rv.date, rv.method, rv.actor].filter(Boolean).map(esc).join(' &middot; ');
        reviewHtml = '<div class="inspector-section"><h3>Review</h3><div class="review-stamp"><span class="stamp-title">Reviewed</span>' +
          (meta ? '<p>' + meta + '</p>' : '') +
          (rv.note ? '<p>' + esc(rv.note) + '</p>' : '') +
          '</div></div>';
      }

      let sourcesHtml = '';
      if (Array.isArray(rec.sources) && rec.sources.length > 0) {
        const items = rec.sources.map(function (srcId) {
          const src = idx.sourcesById.get(srcId);
          if (!src) {
            return '<div class="source-card source-missing"><p class="mono">' + esc(srcId) + '</p><p>Source metadata not found.</p></div>';
          }
          const url = typeof src.url === 'string' ? safeHref(src.url) : '#';
          const arch = typeof src.archive_url === 'string' ? safeHref(src.archive_url) : '#';
          return '<div class="source-card">' +
            '<p>' + (src.tier ? '<span class="tier-pill tier-' + esc(src.tier) + '">Tier ' + esc(src.tier) + '</span>' : '') +
            '<span class="mono">' + esc(srcId) + '</span></p>' +
            '<p><strong>' + esc(titleOf(src, 'source')) + '</strong></p>' +
            (src.publisher || src.date ? '<p class="source-publisher">' + esc([src.publisher, src.date, src.lang].filter(Boolean).join(' · ')) + '</p>' : '') +
            (src.excerpt ? '<p>' + esc(src.excerpt) + '</p>' : '') +
            (url !== '#' ? '<p class="source-url"><a href="' + esc(url) + '" target="_blank" rel="noreferrer noopener">' + esc(url) + '</a></p>' : '') +
            (arch !== '#' ? '<p class="source-url"><a href="' + esc(arch) + '" target="_blank" rel="noreferrer noopener">Archived copy</a></p>' : '') +
            '</div>';
        }).join('');
        sourcesHtml = '<div class="inspector-section"><h3>Cited sources (' + rec.sources.length + ')</h3><div class="sources-list">' + items + '</div></div>';
      }

      const fieldRows = Object.keys(rec).map(function (k) {
        return '<tr><th scope="row">' + esc(k) + '</th><td>' + esc(formatFieldValue(rec[k])) + '</td></tr>';
      }).join('');

      aside.innerHTML =
        '<div class="inspector-header">' +
          '<div>' +
            '<p class="eyebrow">' + esc(entry.kind) + ' &middot; <span class="mono">' + esc(entry.id) + '</span></p>' +
            '<h2 style="margin:0.2rem 0 0">' + esc(entry.title) + '</h2>' +
          '</div>' +
          '<button id="inspector-close" class="inspector-close" type="button" aria-label="Close inspector">Close</button>' +
        '</div>' +
        (badges ? '<div class="badges">' + badges + '</div>' : '') +
        '<p><a class="json-link" href="' + esc(pageHref) + '">Open static record page</a> &middot; <a href="' + esc(jsonHref) + '">JSON</a></p>' +
        intervalHtml +
        disputesHtml +
        reviewHtml +
        sourcesHtml +
        '<div class="inspector-section"><h3>All fields</h3><table class="attributes-table"><tbody>' + fieldRows + '</tbody></table></div>';

      aside.hidden = false;
      if (backdrop) backdrop.hidden = false;
      const closeBtn = document.getElementById('inspector-close');
      if (closeBtn) {
        closeBtn.addEventListener('click', close);
        closeBtn.focus();
      }
    }

    return { open: open, close: close };
  }

  function initExplore(idx, inspector) {
    const resultsEl = document.getElementById('explore-results');
    const searchEl = document.getElementById('explore-search');
    const statusEl = document.getElementById('explore-status');
    if (!resultsEl) return;

    const params = new URLSearchParams(window.location.search);
    const state = {
      q: params.get('q') || '',
      kind: params.get('kind') || '',
      basis: params.get('basis') || '',
      confidence: params.get('confidence') || '',
      verification: params.get('verification') || ''
    };

    if (searchEl) searchEl.value = state.q;

    function syncChips(attr, val) {
      const buttons = document.querySelectorAll('[' + attr + ']');
      buttons.forEach(function (btn) {
        const active = (btn.getAttribute(attr) || '') === val;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    function syncUrl() {
      const next = new URLSearchParams();
      if (state.kind) next.set('kind', state.kind);
      if (state.basis) next.set('basis', state.basis);
      if (state.confidence) next.set('confidence', state.confidence);
      if (state.verification) next.set('verification', state.verification);
      if (state.q.trim()) next.set('q', state.q.trim());
      const qs = next.toString();
      const target = window.location.pathname + (qs ? '?' + qs : '');
      try {
        window.history.replaceState(null, '', target);
      } catch {}
    }

    function render() {
      syncChips('data-filter-kind', state.kind);
      syncChips('data-filter-basis', state.basis);
      syncChips('data-filter-confidence', state.confidence);
      syncChips('data-filter-verification', state.verification);
      syncUrl();

      const needle = state.q.trim().toLowerCase();
      const matched = idx.entries.filter(function (entry) {
        if (state.kind && entry.kind !== state.kind) return false;
        if (state.basis && entry.basis !== state.basis) return false;
        if (state.confidence && entry.confidence !== state.confidence) return false;
        if (state.verification && entry.verification !== state.verification) return false;
        if (needle && entry.searchText.indexOf(needle) === -1) return false;
        return true;
      });

      if (statusEl) {
        statusEl.textContent = matched.length + ' of ' + idx.entries.length + ' records';
      }

      if (matched.length === 0) {
        resultsEl.innerHTML = '<div class="empty-state">No records match the current filters.</div>';
        return;
      }

      const cap = 400;
      const shown = matched.slice(0, cap);
      const frag = document.createDocumentFragment();
      for (let i = 0; i < shown.length; i++) {
        const entry = shown[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'record-card card record-card-btn';
        const snippet = entry.record.summary || entry.record.description || entry.record.tagline || '';
        const metaBadges = [
          entry.basis
            ? '<span class="badge badge-basis-' + esc(entry.basis) + '"><span class="dot dot-' + esc(entry.basis) + '" aria-hidden="true"></span>' + esc(entry.basis) + '</span>'
            : '',
          entry.confidence ? '<span class="badge">' + esc(entry.confidence) + '</span>' : '',
          entry.verification ? '<span class="badge">' + esc(entry.verification) + '</span>' : ''
        ].filter(Boolean).join('');
        btn.innerHTML =
          '<span class="record-kind">' + esc(entry.kind) + ' &middot; <span class="mono">' + esc(entry.id) + '</span></span>' +
          '<h3 class="record-title">' + esc(entry.title) + '</h3>' +
          (snippet ? '<p class="summary">' + esc(String(snippet).slice(0, 160)) + '</p>' : '') +
          '<div class="record-meta">' + metaBadges + '</div>';
        btn.addEventListener('click', function () {
          inspector.open(entry);
        });
        frag.appendChild(btn);
      }
      resultsEl.innerHTML = '';
      resultsEl.appendChild(frag);
      if (matched.length > cap) {
        const note = document.createElement('p');
        note.className = 'muted';
        note.textContent = 'Showing first ' + cap + ' of ' + matched.length + ' matches. Narrow filters to view more.';
        resultsEl.appendChild(note);
      }
    }

    function wireChips(attr, key) {
      document.querySelectorAll('[' + attr + ']').forEach(function (btn) {
        btn.addEventListener('click', function () {
          state[key] = btn.getAttribute(attr) || '';
          render();
        });
      });
    }

    wireChips('data-filter-kind', 'kind');
    wireChips('data-filter-basis', 'basis');
    wireChips('data-filter-confidence', 'confidence');
    wireChips('data-filter-verification', 'verification');
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.q = searchEl.value;
        render();
      });
    }
    render();
  }

  function initTimeline(idx, inspector) {
    const stage = document.getElementById('timeline-stage');
    const statusEl = document.getElementById('timeline-status');
    if (!stage) return;

    const dated = idx.entries.filter(function (entry) {
      const iv = entry.record.interval;
      return isObj(iv) && typeof iv.startEarliest === 'number' && Number.isFinite(iv.startEarliest);
    });

    const state = { kind: '', basis: '' };

    function syncChips(attr, val) {
      document.querySelectorAll('[' + attr + ']').forEach(function (btn) {
        const active = (btn.getAttribute(attr) || '') === val;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    function render() {
      syncChips('data-timeline-kind', state.kind);
      syncChips('data-timeline-basis', state.basis);

      const items = dated.filter(function (entry) {
        if (state.kind && entry.kind !== state.kind) return false;
        if (state.basis && entry.basis !== state.basis) return false;
        return true;
      });

      items.sort(function (a, b) {
        const da = a.record.interval.startEarliest;
        const db = b.record.interval.startEarliest;
        if (da !== db) return da - db;
        return a.title < b.title ? -1 : a.title > b.title ? 1 : 0;
      });

      if (statusEl) {
        statusEl.textContent = items.length + ' dated records';
      }

      if (items.length === 0) {
        stage.innerHTML = '<div class="empty-state">No dated intervals match the selected filters.</div>';
        return;
      }

      const bounds = items.reduce(function (acc, entry) {
        const iv = entry.record.interval;
        if (iv.startEarliest < acc.min) acc.min = iv.startEarliest;
        const candEnd = typeof iv.endLatest === 'number'
          ? iv.endLatest
          : (typeof iv.lastObserved === 'number' ? iv.lastObserved : iv.startLatest);
        if (typeof candEnd === 'number' && candEnd > acc.max) acc.max = candEnd;
        return acc;
      }, { min: Infinity, max: -Infinity });

      const minT = bounds.min;
      const maxT = Math.max(bounds.max, minT + 86400000);
      const span = maxT - minT;

      const tickLabels = [0, 0.25, 0.5, 0.75, 1].map(function (frac) {
        return formatDate(minT + span * frac) || '';
      });

      const frag = document.createDocumentFragment();
      const axis = document.createElement('div');
      axis.className = 'timeline-axis';
      axis.innerHTML = tickLabels.map(function (lbl) {
        return '<span>' + esc(lbl) + '</span>';
      }).join('');
      frag.appendChild(axis);

      for (let i = 0; i < items.length; i++) {
        const entry = items[i];
        const iv = entry.record.interval;
        const envStart = iv.startEarliest;
        const envEnd = typeof iv.endLatest === 'number' ? iv.endLatest : maxT;
        const coreStart = typeof iv.startLatest === 'number' ? iv.startLatest : envStart;
        const coreEnd = typeof iv.endEarliest === 'number'
          ? iv.endEarliest
          : (typeof iv.lastObserved === 'number' ? iv.lastObserved : coreStart);

        const envLeft = Math.max(0, Math.min(100, ((envStart - minT) / span) * 100));
        const envRight = Math.max(envLeft, Math.min(100, ((envEnd - minT) / span) * 100));
        const envWidth = Math.max(0.8, envRight - envLeft);

        const coreLeft = Math.max(0, Math.min(100, ((coreStart - minT) / span) * 100));
        const coreRight = Math.max(coreLeft, Math.min(100, ((coreEnd - minT) / span) * 100));
        const coreWidth = coreEnd >= coreStart ? Math.max(0.8, coreRight - coreLeft) : 0;

        const basisClass = entry.basis ? 'certainty-core-basis-' + esc(entry.basis) : '';
        const raw = isObj(iv.raw) ? iv.raw : {};
        const dateSummary = (raw.start || '?') + ' to ' + (raw.end || '?');

        const row = document.createElement('div');
        row.className = 'timeline-row';
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.innerHTML =
          '<div class="timeline-label">' +
            '<strong>' + esc(entry.title) + '</strong>' +
            '<div class="timeline-meta">' +
              '<span>' + esc(entry.kind) + '</span>' +
              (entry.basis ? '<span class="badge badge-basis-' + esc(entry.basis) + '">' + esc(entry.basis) + '</span>' : '') +
              '<span class="mono">' + esc(dateSummary) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="timeline-track">' +
            '<div class="uncertainty-envelope" style="left:' + envLeft.toFixed(2) + '%;width:' + envWidth.toFixed(2) + '%"></div>' +
            (coreWidth > 0
              ? '<div class="certainty-core ' + basisClass + '" style="left:' + coreLeft.toFixed(2) + '%;width:' + coreWidth.toFixed(2) + '%"></div>'
              : '') +
          '</div>';
        row.addEventListener('click', function () {
          inspector.open(entry);
        });
        row.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            inspector.open(entry);
          }
        });
        frag.appendChild(row);
      }

      stage.innerHTML = '';
      stage.appendChild(frag);
    }

    document.querySelectorAll('[data-timeline-kind]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.kind = btn.getAttribute('data-timeline-kind') || '';
        render();
      });
    });
    document.querySelectorAll('[data-timeline-basis]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.basis = btn.getAttribute('data-timeline-basis') || '';
        render();
      });
    });
    render();
  }

  function initNetwork(idx, inspector) {
    const stageEl = document.getElementById('network-stage');
    const statusEl = document.getElementById('network-status');
    const tooltipEl = document.getElementById('network-tooltip');
    const searchEl = document.getElementById('network-search');
    if (!stageEl) return;

    const nodeMap = new Map();
    const edges = [];

    function ensureNode(id, preferredEntry) {
      if (!id) return null;
      const existing = nodeMap.get(id);
      if (existing) {
        if (!existing.entry && preferredEntry) {
          existing.entry = preferredEntry;
          existing.kind = preferredEntry.kind;
          existing.label = preferredEntry.title;
        }
        return existing;
      }
      const candidates = idx.byId.get(id) || [];
      const chosen = preferredEntry || candidates[0] || null;
      const node = {
        id: id,
        kind: chosen ? chosen.kind : 'entity',
        label: chosen ? chosen.title : id,
        entry: chosen,
        x: 480,
        y: 280,
        vx: 0,
        vy: 0
      };
      nodeMap.set(id, node);
      return node;
    }

    for (let i = 0; i < idx.entries.length; i++) {
      const entry = idx.entries[i];
      if (entry.kind === 'person' || entry.kind === 'institution' || entry.kind === 'company') {
        const existing = nodeMap.get(entry.id);
        if (!existing || entry.kind === 'person' || entry.kind === 'institution') {
          ensureNode(entry.id, entry);
        }
      }
    }

    for (let i = 0; i < idx.entries.length; i++) {
      const entry = idx.entries[i];
      const rec = entry.record;
      if (entry.kind === 'relationship' && typeof rec.from === 'string' && typeof rec.to === 'string') {
        ensureNode(rec.from, null);
        ensureNode(rec.to, null);
        edges.push({
          id: entry.id,
          source: rec.from,
          target: rec.to,
          basis: entry.basis || 'reported',
          label: String(rec.type || 'relationship') + (rec.subtype ? ' (' + rec.subtype + ')' : ''),
          entry: entry
        });
      } else if (entry.kind === 'position' && typeof rec.holder === 'string' && typeof rec.role === 'string') {
        ensureNode(rec.holder, null);
        ensureNode(rec.role, null);
        edges.push({
          id: entry.id,
          source: rec.holder,
          target: rec.role,
          basis: entry.basis || 'reported',
          label: rec.acting ? 'acting position' : 'position',
          entry: entry
        });
      }
    }

    const nodes = Array.from(nodeMap.values()).sort(function (a, b) {
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    if (nodes.length === 0) {
      stageEl.innerHTML = '<div class="empty-state">No entities or edges are present in this dataset.</div>';
      if (statusEl) statusEl.textContent = '0 nodes, 0 edges';
      return;
    }

    const width = 960;
    const height = 560;
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.min(220, 60 + nodes.length * 10);

    for (let i = 0; i < nodes.length; i++) {
      const angle = (2 * Math.PI * i) / nodes.length - Math.PI / 2;
      nodes[i].x = cx + radius * Math.cos(angle);
      nodes[i].y = cy + radius * Math.sin(angle);
    }

    const nodeById = new Map(nodes.map(function (n) { return [n.id, n]; }));

    if (nodes.length > 1) {
      for (let iter = 0; iter < 85; iter++) {
        for (let i = 0; i < nodes.length; i++) {
          nodes[i].vx = (cx - nodes[i].x) * 0.015;
          nodes[i].vy = (cy - nodes[i].y) * 0.015;
        }
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            const dx = nodes[i].x - nodes[j].x;
            const dy = nodes[i].y - nodes[j].y;
            const d2 = Math.max(dx * dx + dy * dy, 64);
            const dist = Math.sqrt(d2);
            const force = 2200 / d2;
            const fx = (dx / dist) * force;
            const fy = (dy / dist) * force;
            nodes[i].vx += fx;
            nodes[i].vy += fy;
            nodes[j].vx -= fx;
            nodes[j].vy -= fy;
          }
        }
        for (let i = 0; i < edges.length; i++) {
          const u = nodeById.get(edges[i].source);
          const v = nodeById.get(edges[i].target);
          if (!u || !v || u === v) continue;
          const dx = v.x - u.x;
          const dy = v.y - u.y;
          const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
          const pull = (dist - 125) * 0.045;
          const fx = (dx / dist) * pull;
          const fy = (dy / dist) * pull;
          u.vx += fx;
          u.vy += fy;
          v.vx -= fx;
          v.vy -= fy;
        }
        for (let i = 0; i < nodes.length; i++) {
          nodes[i].x = Math.max(65, Math.min(width - 65, nodes[i].x + Math.max(-18, Math.min(18, nodes[i].vx))));
          nodes[i].y = Math.max(50, Math.min(height - 50, nodes[i].y + Math.max(-18, Math.min(18, nodes[i].vy))));
        }
      }
    }

    const activeBases = new Set(BASIS_ORDER);
    const searchState = { q: '' };

    function dashFor(basis) {
      if (basis === 'documented') return '';
      if (basis === 'reported') return '6 3';
      if (basis === 'inferred') return '2 3';
      return '1 4';
    }

    function colorForKind(kind) {
      if (kind === 'person') return 'var(--accent)';
      if (kind === 'institution') return '#0f766e';
      if (kind === 'company') return '#9333ea';
      if (kind === 'role') return '#b45309';
      return 'var(--muted)';
    }

    function render() {
      const visibleEdges = edges.filter(function (e) {
        return activeBases.has(e.basis);
      });

      const needle = searchState.q.trim().toLowerCase();
      if (statusEl) {
        statusEl.textContent = nodes.length + ' nodes, ' + visibleEdges.length + ' edges';
      }

      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = stageEl.tagName.toLowerCase() === 'svg'
        ? stageEl
        : document.createElementNS(svgNs, 'svg');
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', 'Entity and claim network graph');
      svg.innerHTML = '';

      const edgeGroup = document.createElementNS(svgNs, 'g');
      const nodeGroup = document.createElementNS(svgNs, 'g');
      svg.appendChild(edgeGroup);
      svg.appendChild(nodeGroup);

      const pairCounts = new Map();
      const edgeEls = [];
      for (let i = 0; i < visibleEdges.length; i++) {
        const edge = visibleEdges[i];
        const u = nodeById.get(edge.source);
        const v = nodeById.get(edge.target);
        if (!u || !v) continue;

        const pairKey = u.id < v.id ? u.id + '|' + v.id : v.id + '|' + u.id;
        const count = pairCounts.get(pairKey) || 0;
        pairCounts.set(pairKey, count + 1);
        const curveOffset = count === 0 ? 0 : (count % 2 === 1 ? 1 : -1) * Math.ceil(count / 2) * 26;

        const mx = (u.x + v.x) / 2;
        const my = (u.y + v.y) / 2;
        const dx = v.x - u.x;
        const dy = v.y - u.y;
        const len = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
        const nx = -dy / len;
        const ny = dx / len;
        const cxCtrl = mx + nx * curveOffset;
        const cyCtrl = my + ny * curveOffset;

        const path = document.createElementNS(svgNs, 'path');
        const d = curveOffset === 0
          ? 'M ' + u.x.toFixed(1) + ' ' + u.y.toFixed(1) + ' L ' + v.x.toFixed(1) + ' ' + v.y.toFixed(1)
          : 'M ' + u.x.toFixed(1) + ' ' + u.y.toFixed(1) + ' Q ' + cxCtrl.toFixed(1) + ' ' + cyCtrl.toFixed(1) + ' ' + v.x.toFixed(1) + ' ' + v.y.toFixed(1);
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke-width', edge.basis === 'unsubstantiated' ? '1.6' : '2.2');
        path.setAttribute('class', 'network-edge edge-' + edge.basis);
        const dash = dashFor(edge.basis);
        if (dash) path.setAttribute('stroke-dasharray', dash);
        if (edge.basis === 'unsubstantiated') path.setAttribute('stroke-opacity', '0.45');

        const titleEl = document.createElementNS(svgNs, 'title');
        titleEl.textContent = edge.label + ' [' + edge.basis + ']: ' + edge.source + ' -> ' + edge.target;
        path.appendChild(titleEl);

        path.addEventListener('mouseenter', function () {
          highlightEndpoints(edge.source, edge.target, edge);
        });
        path.addEventListener('mouseleave', clearHighlight);
        path.addEventListener('click', function () {
          inspector.open(edge.entry);
        });
        edgeGroup.appendChild(path);
        edgeEls.push({ el: path, edge: edge });
      }

      const nodeEls = [];
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const g = document.createElementNS(svgNs, 'g');
        g.setAttribute('class', 'network-node');
        g.setAttribute('transform', 'translate(' + node.x.toFixed(1) + ',' + node.y.toFixed(1) + ')');

        const matchesSearch = !needle ||
          node.label.toLowerCase().indexOf(needle) !== -1 ||
          node.id.toLowerCase().indexOf(needle) !== -1;

        const circle = document.createElementNS(svgNs, 'circle');
        circle.setAttribute('r', node.kind === 'institution' ? '10' : '8');
        circle.setAttribute('fill', colorForKind(node.kind));
        circle.setAttribute('stroke', 'var(--bg)');
        circle.setAttribute('stroke-width', '2');
        if (!matchesSearch) g.classList.add('network-dim');

        const lbl = document.createElementNS(svgNs, 'text');
        lbl.setAttribute('y', '20');
        lbl.setAttribute('text-anchor', 'middle');
        lbl.textContent = node.label.length > 22 ? node.label.slice(0, 20) + '..' : node.label;

        const titleEl = document.createElementNS(svgNs, 'title');
        titleEl.textContent = node.label + ' (' + node.kind + ': ' + node.id + ')';

        g.appendChild(titleEl);
        g.appendChild(circle);
        g.appendChild(lbl);

        g.addEventListener('mouseenter', function () {
          highlightNode(node);
        });
        g.addEventListener('mouseleave', clearHighlight);
        g.addEventListener('click', function () {
          if (node.entry) inspector.open(node.entry);
        });

        nodeGroup.appendChild(g);
        nodeEls.push({ el: g, node: node });
      }

      function highlightNode(targetNode) {
        const neighbors = new Set([targetNode.id]);
        for (let i = 0; i < edgeEls.length; i++) {
          const e = edgeEls[i].edge;
          if (e.source === targetNode.id) neighbors.add(e.target);
          if (e.target === targetNode.id) neighbors.add(e.source);
        }
        for (let i = 0; i < edgeEls.length; i++) {
          const e = edgeEls[i].edge;
          const inc = e.source === targetNode.id || e.target === targetNode.id;
          edgeEls[i].el.classList.toggle('network-dim', !inc);
        }
        for (let i = 0; i < nodeEls.length; i++) {
          nodeEls[i].el.classList.toggle('network-dim', !neighbors.has(nodeEls[i].node.id));
        }
        if (tooltipEl) {
          tooltipEl.textContent = targetNode.label + ' (' + targetNode.kind + ': ' + targetNode.id + ') - ' + (neighbors.size - 1) + ' visible connections';
        }
      }

      function highlightEndpoints(src, dst, edge) {
        for (let i = 0; i < edgeEls.length; i++) {
          edgeEls[i].el.classList.toggle('network-dim', edgeEls[i].edge !== edge);
        }
        for (let i = 0; i < nodeEls.length; i++) {
          const id = nodeEls[i].node.id;
          nodeEls[i].el.classList.toggle('network-dim', id !== src && id !== dst);
        }
        if (tooltipEl) {
          tooltipEl.textContent = edge.label + ' [' + edge.basis + ']: ' + edge.source + ' -> ' + edge.target;
        }
      }

      function clearHighlight() {
        for (let i = 0; i < edgeEls.length; i++) edgeEls[i].el.classList.remove('network-dim');
        for (let i = 0; i < nodeEls.length; i++) {
          const matchesSearch = !needle ||
            nodeEls[i].node.label.toLowerCase().indexOf(needle) !== -1 ||
            nodeEls[i].node.id.toLowerCase().indexOf(needle) !== -1;
          nodeEls[i].el.classList.toggle('network-dim', !matchesSearch);
        }
        if (tooltipEl) {
          tooltipEl.textContent = 'Hover a node or edge to inspect connections; click to open the inspector.';
        }
      }

      if (stageEl.tagName.toLowerCase() !== 'svg') {
        stageEl.innerHTML = '';
        stageEl.appendChild(svg);
      }
    }

    document.querySelectorAll('[data-network-basis]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const basis = btn.getAttribute('data-network-basis') || '';
        if (activeBases.has(basis)) activeBases.delete(basis);
        else activeBases.add(basis);
        const active = activeBases.has(basis);
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        render();
      });
    });

    if (searchEl) {
      searchEl.addEventListener('input', function () {
        searchState.q = searchEl.value;
        render();
      });
    }

    render();
  }

  async function boot() {
    initThemeToggle();
    const page = document.body.getAttribute('data-page') || '';
    if (page !== 'explore' && page !== 'timeline' && page !== 'network') return;

    const root = document.body.getAttribute('data-root') || '';
    try {
      const resp = await fetch(root + 'dataset.json');
      if (!resp.ok) throw new Error('HTTP ' + resp.status);
      const dataset = await resp.json();
      const idx = indexDataset(dataset);
      const inspector = createInspector(root, idx);

      if (page === 'explore') initExplore(idx, inspector);
      else if (page === 'timeline') initTimeline(idx, inspector);
      else if (page === 'network') initNetwork(idx, inspector);
    } catch (err) {
      const msg = 'Failed to load dataset.json: ' + esc(err && err.message ? err.message : err);
      const target =
        document.getElementById('explore-results') ||
        document.getElementById('timeline-stage') ||
        document.getElementById('network-stage');
      if (target) {
        target.innerHTML = '<div class="empty-state">' + msg + '</div>';
      }
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
`;
}
