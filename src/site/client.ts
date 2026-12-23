/**
 * site/client.ts: self-contained browser ES module generator (`assets/app.js`).
 *
 * Drives the light/dark theme toggle, global search palette, fetches `dataset.json`
 * via `data-root`, and powers the Explorer, Events, Timeline, Network, Globe,
 * Rankings, and slide-over `#inspector` UI with zero external dependencies and
 * strict XSS escaping.
 */

export function renderClientScript(): string {
  return `// DeepEpisteme interactive client script (vanilla ES module, zero dependencies)
(function () {
  const BASIS_ORDER = ['documented', 'reported', 'inferred', 'unsubstantiated'];
  const BASIS_RANK = { documented: 0, reported: 1, inferred: 2, unsubstantiated: 3 };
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

  function searchTextOf(entry) {
    if (entry._searchText === undefined) {
      const parts = [entry.kind, entry.id];
      collectText(entry.record, parts);
      entry._searchText = parts.join(' ').toLowerCase();
    }
    return entry._searchText;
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

        const entry = {
          kind: kind,
          id: rec.id,
          slug: slug,
          title: titleOf(rec, kind),
          basis: typeof rec.basis === 'string' ? rec.basis : '',
          confidence: typeof rec.confidence === 'string' ? rec.confidence : '',
          verification: typeof rec.verification === 'string' ? rec.verification : '',
          record: rec,
          _searchText: undefined
        };
        entries.push(entry);
        byKey.set(kind + ':' + rec.id, entry);
        const arr = byId.get(rec.id) || [];
        arr.push(entry);
        byId.set(rec.id, arr);
      }
    }

    return { all: entries, entries: entries, byKey: byKey, byId: byId, sourcesById: sourcesById, kinds: kinds };
  }

  function createInspector(root, idx) {
    const aside = document.getElementById('inspector');
    const backdrop = document.getElementById('inspector-backdrop');
    if (!aside) return { open: function () {}, close: function () {}, setCompareHandler: function () {} };
    let compareHandler = null;

    function safeCount(v) {
      return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
    }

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

    function open(entry, opts) {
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

      let rankingsCountsHtml = '';
      if (isObj(opts) && isObj(opts.rankings) && isObj(opts.rankings.counts)) {
        const rc = opts.rankings.counts;
        const positionsHeld = safeCount(rc.positionsHeld);
        const positionsHoused = safeCount(rc.positionsHoused);
        const rolesHoused = safeCount(rc.rolesHoused);
        const relationships = safeCount(rc.relationships);
        const events = safeCount(rc.events);
        const contracts = safeCount(rc.contracts);
        const agreements = safeCount(rc.agreements);
        const total =
          typeof rc.total === 'number' && Number.isFinite(rc.total) && rc.total >= 0
            ? Math.trunc(rc.total)
            : positionsHeld + positionsHoused + rolesHoused + relationships + events + contracts + agreements;
        const countRows = [
          ['Positions held', positionsHeld],
          ['Positions housed', positionsHoused],
          ['Roles housed', rolesHoused],
          ['Relationships', relationships],
          ['Events', events],
          ['Contracts', contracts],
          ['Agreements', agreements],
          ['Total contributing records', total]
        ].map(function (pair) {
          return '<tr><th scope="row">' + esc(pair[0]) + '</th><td>' + esc(String(pair[1])) + '</td></tr>';
        }).join('');
        let countsNoteHtml = 'Counts match the six-index Rankings calculation for this entity.';
        if (entry.kind !== 'person' && rolesHoused > 0) {
          countsNoteHtml += ' Authority uses roles housed (' + esc(String(rolesHoused)) + ') rather than housed positions.';
        } else if (entry.kind !== 'person' && positionsHoused > 0) {
          countsNoteHtml += ' No roles are housed for this entity, so Authority falls back to housed positions (' + esc(String(positionsHoused)) + ').';
        }
        rankingsCountsHtml =
          '<div class="inspector-section" data-inspector-section="rankings-counts">' +
            '<h3>Contributing records (' + esc(String(total)) + ')</h3>' +
            '<table class="attributes-table rankings-counts-table"><tbody>' + countRows + '</tbody></table>' +
            '<p class="muted" style="margin:0.4rem 0 0;font-size:0.82rem;">' + countsNoteHtml + '</p>' +
          '</div>';
      }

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
        '<p><a class="json-link" href="' + esc(pageHref) + '">Open static record page</a> &middot; <a href="' + esc(jsonHref) + '">JSON</a>' +
        (compareHandler ? ' &middot; <button type="button" id="inspector-compare-btn" class="chip">Compare with another node</button>' : '') +
        '</p>' +
        rankingsCountsHtml +
        intervalHtml +
        disputesHtml +
        reviewHtml +
        sourcesHtml +
        '<div class="inspector-section"><h3>All fields</h3><table class="attributes-table"><tbody>' + fieldRows + '</tbody></table></div>';

      aside.hidden = false;
      if (backdrop) backdrop.hidden = false;
      const compareBtn = document.getElementById('inspector-compare-btn');
      if (compareBtn && compareHandler) {
        compareBtn.addEventListener('click', function () {
          const fn = compareHandler;
          close();
          fn(entry.id);
        });
      }
      const closeBtn = document.getElementById('inspector-close');
      if (closeBtn) {
        closeBtn.addEventListener('click', close);
        closeBtn.focus();
      }
    }

    return {
      open: open,
      close: close,
      setCompareHandler: function (fn) {
        compareHandler = typeof fn === 'function' ? fn : null;
      }
    };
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
        if (needle && searchTextOf(entry).indexOf(needle) === -1) return false;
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

  function initEvents(idx, inspector, dataset) {
    const stage = document.getElementById('events-stage');
    const sidebar = document.getElementById('events-sidebar');
    const statusEl = document.getElementById('events-status');
    const searchEl = document.getElementById('events-search');
    const controlsEl = document.getElementById('rings-controls');
    const layoutEl = document.getElementById('rings-layout');
    const lensSlider = document.getElementById('rings-lens');
    const lensReadout = document.getElementById('rings-lens-readout');
    const playBtn = document.getElementById('rings-play');
    if (!stage) return;

    const DAY = 86400000;
    const C = 500;
    const R = 455;
    const R0 = 8;
    const TAU = 2.2;
    const RHO = 4.5;

    function f1(v) {
      return Math.round(v * 10) / 10;
    }
    function yearOfDay(d) {
      return new Date(d * DAY).getUTCFullYear();
    }
    function startOfYear(y) {
      return Date.UTC(y, 0, 1) / DAY;
    }
    function fracOfDay(d) {
      const y = yearOfDay(d);
      return (d - startOfYear(y)) / (startOfYear(y + 1) - startOfYear(y));
    }
    function dayOf(ms) {
      return Math.floor(ms / DAY);
    }
    function baseWeight(n) {
      return 0.5 + Math.pow(n, 0.75);
    }
    function weights(years, counts, F, growDay) {
      const fy = Math.floor(F);
      const gy = growDay == null ? Infinity : yearOfDay(growDay);
      return years.map(function (y, i) {
        let w = baseWeight(counts[i] || 0) * (y >= fy ? 1 : Math.exp(-(fy - y + (F % 1)) / TAU));
        if (y > gy) w = 0;
        else if (y === gy && growDay != null) w *= Math.max(0.02, fracOfDay(growDay));
        return w;
      });
    }
    function geometry(years, counts, F, growDay, rho) {
      const full = weights(years, counts, F, null);
      const w = growDay == null ? full : weights(years, counts, F, growDay);
      const total = full.reduce(function (s, v) { return s + v; }, 0) || 1;
      const inner = [];
      const outer = [];
      let acc = 0;
      for (let j = 0; j < years.length; j++) {
        inner.push(R0 + ((R - R0) * acc) / total);
        acc += w[j];
        outer.push(R0 + ((R - R0) * acc) / total);
      }
      let coreEnd = null;
      const fy = Math.floor(F);
      if (fy > years[0] + 1 && growDay == null) {
        for (let k = 0; k < years.length; k++) {
          if (years[k] >= fy || outer[k] - inner[k] > 2.2 * rho) break;
          coreEnd = years[k];
        }
        if (coreEnd !== null && coreEnd - years[0] < 1) coreEnd = null;
      }
      const rc = coreEnd === null ? 0 : outer[coreEnd - years[0]];
      return { inner: inner, outer: outer, coreEnd: coreEnd, rc: rc, bark: outer[outer.length - 1] || R };
    }
    function angle(frac, dir) {
      return -Math.PI / 2 + dir * 2 * Math.PI * frac;
    }
    function point(r, a) {
      return [C + r * Math.cos(a), C + r * Math.sin(a)];
    }
    function arc(r, a0, a1) {
      if (Math.abs(a1 - a0) >= 2 * Math.PI - 1e-6) {
        const p0 = point(r, a0);
        const p1 = point(r, a0 + Math.PI);
        return 'M' + f1(p0[0]) + ',' + f1(p0[1]) + 'A' + f1(r) + ',' + f1(r) + ' 0 1 1 ' + f1(p1[0]) + ',' + f1(p1[1]) + 'A' + f1(r) + ',' + f1(r) + ' 0 1 1 ' + f1(p0[0]) + ',' + f1(p0[1]);
      }
      const a = point(r, a0);
      const b = point(r, a1);
      return 'M' + f1(a[0]) + ',' + f1(a[1]) + 'A' + f1(r) + ',' + f1(r) + ' 0 ' + (Math.abs(a1 - a0) > Math.PI ? 1 : 0) + ' ' + (a1 > a0 ? 1 : 0) + ' ' + f1(b[0]) + ',' + f1(b[1]);
    }
    function layout(events, years, G, rho, dir) {
      const first = years[0];
      const gap = 2 * rho + 1.4;
      const groups = new Map();
      for (let i = 0; i < events.length; i++) {
        const e = events[i];
        const y = yearOfDay(e.day);
        const list = groups.get(y);
        if (list) list.push(e);
        else groups.set(y, [e]);
      }
      const pos = [];
      groups.forEach(function (list, year) {
        const yi = year - first;
        if (yi < 0 || yi >= years.length) return;
        list.sort(function (a, b) { return a.day - b.day; });
        const r0 = G.inner[yi];
        const T = G.outer[yi] - r0;
        const lanes = Math.max(1, Math.floor((T * 0.9) / gap));
        const mid = (lanes - 1) / 2;
        const order = Array.from({ length: lanes }, function (_, k) { return k; })
          .sort(function (a, b) { return Math.abs(a - mid) - Math.abs(b - mid); });
        const last = new Array(lanes).fill(-Infinity);
        for (let idxItem = 0; idxItem < list.length; idxItem++) {
          const e = list[idxItem];
          const f = fracOfDay(e.day);
          let best = order[0];
          let bestGap = -Infinity;
          for (let li = 0; li < order.length; li++) {
            const lane = order[li];
            const g = (f - last[lane]) * 2 * Math.PI * (r0 + (T * (lane + 0.5)) / lanes);
            if (g > gap) {
              best = lane;
              break;
            }
            if (g > bestGap) {
              bestGap = g;
              best = lane;
            }
          }
          last[best] = f;
          pos[e.i] = {
            r: r0 + (T * (best + 0.5)) / lanes,
            a: angle(f, dir),
            y: year,
            cored: G.coreEnd !== null && year <= G.coreEnd
          };
        }
      });
      return pos;
    }
    function chord(s, q) {
      const mx = (s[0] + q[0]) / 2;
      const my = (s[1] + q[1]) / 2;
      return 'M' + f1(s[0]) + ',' + f1(s[1]) + 'Q' + f1(mx + (C - mx) * 0.5) + ',' + f1(my + (C - my) * 0.5) + ' ' + f1(q[0]) + ',' + f1(q[1]);
    }
    function growthClock(firstYear, cutoffDay, days) {
      const sorted = days.slice().sort(function (a, b) { return a - b; });
      const t0 = startOfYear(firstYear);
      const span = Math.max(1, cutoffDay - t0);
      const samples = [];
      let n = 0;
      for (let i = 0; i <= 400; i++) {
        const t = t0 + (span * i) / 400;
        while (n < sorted.length && sorted[n] <= t) n++;
        samples.push([t, 0.4 * (i / 400) + 0.6 * (n / Math.max(1, sorted.length))]);
      }
      return function (p) {
        for (let i = 0; i < samples.length; i++) {
          if (samples[i][1] >= p) return samples[i][0];
        }
        return cutoffDay;
      };
    }

    function startMsOf(entry) {
      const rec = entry.record || {};
      const iv = rec.interval;
      if (isObj(iv) && typeof iv.startEarliest === 'number' && Number.isFinite(iv.startEarliest)) {
        return iv.startEarliest;
      }
      const token = typeof rec.date === 'string' ? rec.date : (typeof rec.start === 'string' ? rec.start : '');
      if (token) {
        const parsed = Date.parse(token);
        if (Number.isFinite(parsed)) return parsed;
      }
      return null;
    }

    let rawEvents = idx.entries.filter(function (entry) {
      return entry.kind === 'event' && startMsOf(entry) !== null;
    });
    if (rawEvents.length === 0) {
      rawEvents = idx.entries.filter(function (entry) {
        return entry.kind !== 'era' && entry.kind !== 'source' && startMsOf(entry) !== null;
      });
    }

    if (rawEvents.length === 0) {
      stage.innerHTML = '<div class="empty-state">No dated events or dated records are present in this dataset.</div>';
      if (sidebar) sidebar.innerHTML = '';
      if (statusEl) statusEl.textContent = '0 events';
      return;
    }

    const ringItems = rawEvents.map(function (entry, i) {
      const ms = startMsOf(entry);
      const day = dayOf(ms);
      const rec = entry.record || {};
      return {
        i: i,
        id: entry.id,
        entry: entry,
        ms: ms,
        day: day,
        year: yearOfDay(day),
        category: typeof rec.category === 'string' ? rec.category : entry.kind,
        basis: entry.basis || 'reported',
        rupture: rec.rupture === true
      };
    });
    const itemById = new Map(ringItems.map(function (item) { return [item.id, item]; }));

    let minYear = Infinity;
    let maxYear = -Infinity;
    let maxDay = -Infinity;
    for (let i = 0; i < ringItems.length; i++) {
      if (ringItems[i].year < minYear) minYear = ringItems[i].year;
      if (ringItems[i].year > maxYear) maxYear = ringItems[i].year;
      if (ringItems[i].day > maxDay) maxDay = ringItems[i].day;
      const iv = ringItems[i].entry.record.interval;
      if (isObj(iv) && typeof iv.endLatest === 'number' && Number.isFinite(iv.endLatest)) {
        const ed = dayOf(iv.endLatest);
        if (ed > maxDay) maxDay = ed;
      }
    }
    const eraEntries = idx.entries.filter(function (e) { return e.kind === 'era'; });
    const eraStarts = new Set();
    const rawEras = [];
    for (let i = 0; i < eraEntries.length; i++) {
      const ms = startMsOf(eraEntries[i]);
      if (ms === null) continue;
      const y0 = yearOfDay(dayOf(ms));
      const iv = eraEntries[i].record.interval;
      const endMs = isObj(iv) && typeof iv.endLatest === 'number' ? iv.endLatest : ms;
      const y1 = yearOfDay(dayOf(endMs));
      eraStarts.add(y0);
      rawEras.push({ y0: y0, y1: y1 });
    }
    rawEras.sort(function (a, b) { return a.y0 - b.y0; });

    if (maxYear - minYear < 2) {
      minYear = maxYear - 2;
    }
    const firstYear = minYear;
    const lastYear = maxYear;
    const cutoffDay = Math.max(maxDay, startOfYear(lastYear) + 180);
    const years = [];
    for (let y = firstYear; y <= lastYear; y++) years.push(y);
    const counts = years.map(function () { return 0; });
    for (let i = 0; i < ringItems.length; i++) {
      const yi = ringItems[i].year - firstYear;
      if (yi >= 0 && yi < counts.length) counts[yi]++;
    }

    const eraBands = [];
    for (let i = 0; i < rawEras.length; i++) {
      if (i % 2 === 1) {
        const b0 = Math.max(firstYear, rawEras[i].y0) - firstYear;
        const b1 = Math.min(lastYear, rawEras[i].y1) - firstYear;
        if (b1 >= b0) eraBands.push({ first: b0, last: b1 });
      }
    }

    const causalEdges = [];
    const seenEdgeKeys = new Set();
    const causalNeighbors = new Map();
    function addCausalPair(aId, bId) {
      if (!aId || !bId || aId === bId) return;
      if (!itemById.has(aId) || !itemById.has(bId)) return;
      const key = aId < bId ? aId + '|' + bId : bId + '|' + aId;
      if (!seenEdgeKeys.has(key)) {
        seenEdgeKeys.add(key);
        causalEdges.push({ a: aId, b: bId });
      }
      if (!causalNeighbors.has(aId)) causalNeighbors.set(aId, new Set());
      if (!causalNeighbors.has(bId)) causalNeighbors.set(bId, new Set());
      causalNeighbors.get(aId).add(bId);
      causalNeighbors.get(bId).add(aId);
    }
    for (let i = 0; i < ringItems.length; i++) {
      const rec = ringItems[i].entry.record || {};
      const linked = []
        .concat(Array.isArray(rec.causes) ? rec.causes : [])
        .concat(Array.isArray(rec.caused_by) ? rec.caused_by : [])
        .concat(Array.isArray(rec.consequences) ? rec.consequences : []);
      for (let j = 0; j < linked.length; j++) {
        if (typeof linked[j] === 'string') addCausalPair(ringItems[i].id, linked[j]);
      }
    }

    const params = new URLSearchParams(window.location.search);
    const initialFace = params.get('face');
    const state = {
      face: initialFace === 'timeline' || initialFace === 'list' ? initialFace : 'rings',
      category: '',
      basis: '',
      q: '',
      lens: firstYear,
      growDay: null,
      growing: false,
      hotId: null,
      selectedId: null,
      rafId: 0
    };

    if (lensSlider) {
      lensSlider.min = String(firstYear);
      lensSlider.max = String(lastYear + 0.95);
      lensSlider.step = '0.05';
      lensSlider.value = String(firstYear);
    }

    function syncUrl() {
      const next = new URLSearchParams(window.location.search);
      if (state.face === 'rings') next.delete('face');
      else next.set('face', state.face);
      const qs = next.toString();
      const target = window.location.pathname + (qs ? '?' + qs : '');
      try {
        window.history.replaceState(null, '', target);
      } catch {}
    }

    function syncButtons() {
      document.querySelectorAll('[data-events-face]').forEach(function (btn) {
        const active = btn.getAttribute('data-events-face') === state.face;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      document.querySelectorAll('[data-events-category]').forEach(function (btn) {
        const active = (btn.getAttribute('data-events-category') || '') === state.category;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      document.querySelectorAll('[data-events-basis]').forEach(function (btn) {
        const active = (btn.getAttribute('data-events-basis') || '') === state.basis;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    function stopGrow() {
      if (state.rafId) {
        cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
      state.growing = false;
      state.growDay = null;
      if (playBtn) {
        playBtn.textContent = 'Watch it grow';
        playBtn.setAttribute('aria-pressed', 'false');
      }
    }

    function filteredItems() {
      const needle = state.q.trim().toLowerCase();
      return ringItems.filter(function (item) {
        if (state.category && item.category !== state.category) return false;
        if (state.basis && item.basis !== state.basis) return false;
        if (needle && searchTextOf(item.entry).indexOf(needle) === -1) return false;
        return true;
      });
    }

    function renderRingsFace(visibleList) {
      if (controlsEl) controlsEl.hidden = false;
      if (sidebar) sidebar.hidden = false;
      if (layoutEl) layoutEl.classList.remove('rings-layout-single');

      const visibleSet = new Set(visibleList.map(function (it) { return it.id; }));
      const geo = geometry(years, counts, state.lens, state.growDay, RHO);
      const pos = layout(ringItems, years, geo, RHO, 1);
      const lensYear = Math.floor(state.lens);
      const activeDay = state.growDay != null ? state.growDay : cutoffDay;
      const activeYear = Math.min(lastYear, yearOfDay(activeDay));
      const growR = state.growDay == null ? R : (geo.outer[activeYear - firstYear] || R);

      const inLens = visibleList
        .filter(function (it) {
          return it.year >= lensYear && (state.growDay == null || it.day <= state.growDay);
        })
        .sort(function (a, b) { return b.day - a.day || a.i - b.i; });

      if (lensReadout) {
        lensReadout.textContent = state.growing && state.growDay != null
          ? yearOfDay(state.growDay) + ' (' + inLens.length + ' grown)'
          : lensYear + ' - ' + lastYear + ' (' + inLens.length + ' in lens)';
      }

      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('viewBox', '0 0 1000 1000');
      svg.setAttribute('class', 'rings-svg');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', 'Events growth rings from ' + firstYear + ' to ' + lastYear);

      const bandsG = document.createElementNS(svgNs, 'g');
      for (let i = 0; i < eraBands.length; i++) {
        const b = eraBands[i];
        const r0 = Math.max(geo.rc, geo.inner[b.first] || 0);
        const r1 = geo.outer[b.last] || 0;
        if (r1 - r0 >= 0.5) {
          const c = document.createElementNS(svgNs, 'circle');
          c.setAttribute('class', 'rings-era-band');
          c.setAttribute('cx', String(C));
          c.setAttribute('cy', String(C));
          c.setAttribute('r', String(f1((r0 + r1) / 2)));
          c.setAttribute('fill', 'none');
          c.setAttribute('stroke', 'var(--ink, #1c1917)');
          c.setAttribute('stroke-opacity', '0.045');
          c.setAttribute('stroke-width', String(f1(r1 - r0)));
          bandsG.appendChild(c);
        }
      }
      svg.appendChild(bandsG);

      const ringsG = document.createElementNS(svgNs, 'g');
      for (let i = 1; i < years.length; i++) {
        const r = geo.inner[i];
        if (r > geo.rc + 0.5 && r < geo.bark - 0.1) {
          const c = document.createElementNS(svgNs, 'circle');
          const isDecade = years[i] % 10 === 0;
          const isEra = eraStarts.has(years[i]);
          c.setAttribute('class', 'rings-ring' + (isDecade ? ' rings-ring-decade' : '') + (isEra ? ' rings-ring-era' : ''));
          c.setAttribute('cx', String(C));
          c.setAttribute('cy', String(C));
          c.setAttribute('r', String(f1(r)));
          c.setAttribute('fill', 'none');
          c.setAttribute('stroke', 'var(--ink, #1c1917)');
          c.setAttribute('stroke-opacity', isEra ? '0.38' : isDecade ? '0.22' : '0.1');
          c.setAttribute('stroke-width', isEra ? '1.1' : '0.7');
          ringsG.appendChild(c);
        }
      }
      svg.appendChild(ringsG);

      if (state.growing) {
        const barkCircle = document.createElementNS(svgNs, 'circle');
        barkCircle.setAttribute('class', 'rings-bark');
        barkCircle.setAttribute('cx', String(C));
        barkCircle.setAttribute('cy', String(C));
        barkCircle.setAttribute('r', String(f1(growR)));
        barkCircle.setAttribute('fill', 'none');
        barkCircle.setAttribute('stroke', 'var(--ink, #1c1917)');
        barkCircle.setAttribute('stroke-opacity', '0.75');
        barkCircle.setAttribute('stroke-width', '1.6');
        svg.appendChild(barkCircle);
      } else {
        const nowAngle = angle(fracOfDay(activeDay), 1);
        const top = -Math.PI / 2;
        const barkLived = document.createElementNS(svgNs, 'path');
        barkLived.setAttribute('class', 'rings-bark');
        barkLived.setAttribute('d', arc(growR, top, nowAngle));
        barkLived.setAttribute('fill', 'none');
        barkLived.setAttribute('stroke', 'var(--ink, #1c1917)');
        barkLived.setAttribute('stroke-opacity', '0.7');
        barkLived.setAttribute('stroke-width', '1.6');
        svg.appendChild(barkLived);

        const barkOpen = document.createElementNS(svgNs, 'path');
        barkOpen.setAttribute('class', 'rings-bark rings-bark-open');
        barkOpen.setAttribute('d', arc(growR, nowAngle, 1.5 * Math.PI));
        barkOpen.setAttribute('fill', 'none');
        barkOpen.setAttribute('stroke', 'var(--ink, #1c1917)');
        barkOpen.setAttribute('stroke-opacity', '0.28');
        barkOpen.setAttribute('stroke-dasharray', '3 4');
        barkOpen.setAttribute('stroke-width', '1.3');
        svg.appendChild(barkOpen);
      }

      const monthDefs = [
        { label: 'Jan', frac: 0 },
        { label: 'Apr', frac: 0.25 },
        { label: 'Jul', frac: 0.5 },
        { label: 'Oct', frac: 0.75 }
      ];
      const monthsG = document.createElementNS(svgNs, 'g');
      for (let m = 0; m < 12; m++) {
        const ma = angle(m / 12, 1);
        const p0 = point(R - 4, ma);
        const p1 = point(R + 5, ma);
        const tick = document.createElementNS(svgNs, 'line');
        tick.setAttribute('x1', String(f1(p0[0])));
        tick.setAttribute('y1', String(f1(p0[1])));
        tick.setAttribute('x2', String(f1(p1[0])));
        tick.setAttribute('y2', String(f1(p1[1])));
        tick.setAttribute('stroke', 'var(--muted, #57534e)');
        tick.setAttribute('stroke-opacity', m % 3 === 0 ? '0.65' : '0.3');
        tick.setAttribute('stroke-width', m % 3 === 0 ? '1.3' : '0.8');
        monthsG.appendChild(tick);
      }
      for (let i = 0; i < monthDefs.length; i++) {
        const md = monthDefs[i];
        const pt = point(R + 22, angle(md.frac, 1));
        const lbl = document.createElementNS(svgNs, 'text');
        lbl.setAttribute('x', String(f1(pt[0])));
        lbl.setAttribute('y', String(f1(pt[1])));
        lbl.setAttribute('text-anchor', 'middle');
        lbl.setAttribute('dominant-baseline', 'middle');
        lbl.setAttribute('fill', 'var(--muted, #57534e)');
        lbl.setAttribute('font-size', '12');
        lbl.setAttribute('font-family', 'var(--mono, monospace)');
        lbl.textContent = md.label;
        monthsG.appendChild(lbl);
      }
      svg.appendChild(monthsG);

      if (geo.coreEnd !== null) {
        const coreG = document.createElementNS(svgNs, 'g');
        coreG.setAttribute('class', 'rings-core');
        coreG.style.cursor = 'zoom-out';
        const disc = document.createElementNS(svgNs, 'circle');
        disc.setAttribute('class', 'rings-core-disc');
        disc.setAttribute('cx', String(C));
        disc.setAttribute('cy', String(C));
        disc.setAttribute('r', String(f1(geo.rc)));
        disc.setAttribute('fill', 'var(--ink, #1c1917)');
        disc.setAttribute('fill-opacity', '0.07');
        disc.setAttribute('stroke', 'var(--ink, #1c1917)');
        disc.setAttribute('stroke-opacity', '0.35');
        coreG.appendChild(disc);
        const coreLabel = document.createElementNS(svgNs, 'text');
        coreLabel.setAttribute('x', String(C));
        coreLabel.setAttribute('y', String(C));
        coreLabel.setAttribute('text-anchor', 'middle');
        coreLabel.setAttribute('dominant-baseline', 'middle');
        coreLabel.setAttribute('font-size', '11');
        coreLabel.setAttribute('font-family', 'var(--mono, monospace)');
        coreLabel.setAttribute('fill', 'var(--ink, #1c1917)');
        coreLabel.textContent = firstYear + '..' + geo.coreEnd;
        coreG.appendChild(coreLabel);
        coreG.addEventListener('click', function () {
          stopGrow();
          state.lens = firstYear;
          if (lensSlider) lensSlider.value = String(firstYear);
          render();
        });
        svg.appendChild(coreG);
      }

      const chordsG = document.createElementNS(svgNs, 'g');
      const chordEls = [];
      for (let i = 0; i < causalEdges.length; i++) {
        const ce = causalEdges[i];
        const a = itemById.get(ce.a);
        const b = itemById.get(ce.b);
        if (!a || !b) continue;
        if (!visibleSet.has(a.id) || !visibleSet.has(b.id)) continue;
        if (state.growDay != null && (a.day > state.growDay || b.day > state.growDay)) continue;
        const pa = pos[a.i];
        const pb = pos[b.i];
        if (!pa || !pb || pa.cored || pb.cored) continue;
        const p = document.createElementNS(svgNs, 'path');
        p.setAttribute('class', 'rings-chord');
        p.setAttribute('d', chord(point(pa.r, pa.a), point(pb.r, pb.a)));
        p.setAttribute('fill', 'none');
        p.setAttribute('stroke', 'var(--accent, #1d4ed8)');
        p.setAttribute('stroke-opacity', '0.24');
        p.setAttribute('stroke-width', '1.2');
        chordsG.appendChild(p);
        chordEls.push({ el: p, a: a.id, b: b.id });
      }
      svg.appendChild(chordsG);

      const scarsG = document.createElementNS(svgNs, 'g');
      for (let i = 0; i < ringItems.length; i++) {
        const it = ringItems[i];
        if (!it.rupture || !visibleSet.has(it.id)) continue;
        if (state.growDay != null && it.day > state.growDay) continue;
        const p = pos[it.i];
        if (!p) continue;
        const from = p.cored ? geo.rc : p.r + RHO + 3;
        const to = Math.min(growR, from + (p.cored ? 75 : 150));
        if (to <= from) continue;
        const aPt = point(from, p.a);
        const bPt = point(to, p.a);
        const line = document.createElementNS(svgNs, 'line');
        line.setAttribute('class', 'rings-scar');
        line.setAttribute('x1', String(f1(aPt[0])));
        line.setAttribute('y1', String(f1(aPt[1])));
        line.setAttribute('x2', String(f1(bPt[0])));
        line.setAttribute('y2', String(f1(bPt[1])));
        line.setAttribute('stroke', '#b91c1c');
        line.setAttribute('stroke-opacity', '0.55');
        line.setAttribute('stroke-width', '1.6');
        line.setAttribute('stroke-dasharray', '4 2');
        scarsG.appendChild(line);
      }
      svg.appendChild(scarsG);

      function basisColor(b) {
        if (b === 'documented') return 'var(--basis-documented, #15803d)';
        if (b === 'reported') return 'var(--basis-reported, #1d4ed8)';
        if (b === 'inferred') return 'var(--basis-inferred, #b45309)';
        return 'var(--basis-unsubstantiated, #b91c1c)';
      }

      const marksG = document.createElementNS(svgNs, 'g');
      const markEls = new Map();
      for (let i = 0; i < ringItems.length; i++) {
        const it = ringItems[i];
        if (state.growDay != null && it.day > state.growDay) continue;
        const p = pos[it.i];
        if (!p || p.cored) continue;
        const visible = visibleSet.has(it.id);
        const pt = point(p.r, p.a);
        const g = document.createElementNS(svgNs, 'g');
        g.setAttribute('class', 'rings-mark rings-mark-basis-' + it.basis + (visible ? '' : ' network-dim'));
        g.setAttribute('data-id', it.id);
        g.setAttribute('transform', 'translate(' + f1(pt[0]) + ',' + f1(pt[1]) + ')');
        g.style.cursor = 'pointer';

        const mr = RHO * (it.rupture ? 1.25 : 1);
        if (it.rupture) {
          const halo = document.createElementNS(svgNs, 'circle');
          halo.setAttribute('class', 'rings-rupture-halo');
          halo.setAttribute('r', String(f1(mr + 3.2)));
          halo.setAttribute('fill', 'none');
          halo.setAttribute('stroke', '#b91c1c');
          halo.setAttribute('stroke-width', '1.4');
          halo.setAttribute('stroke-opacity', '0.85');
          g.appendChild(halo);
        }

        const c = document.createElementNS(svgNs, 'circle');
        c.setAttribute('r', String(f1(mr)));
        const col = basisColor(it.basis);
        if (it.basis === 'documented') {
          c.style.fill = col;
          c.style.stroke = col;
          c.style.strokeWidth = '1.5';
        } else {
          c.style.fill = 'var(--card, #ffffff)';
          c.style.stroke = col;
          c.style.strokeWidth = '2';
          if (it.basis === 'reported') c.setAttribute('stroke-dasharray', '3 2');
          else if (it.basis === 'inferred') c.setAttribute('stroke-dasharray', '1.2 2');
          else c.setAttribute('stroke-dasharray', '1 3');
        }
        g.appendChild(c);

        const titleEl = document.createElementNS(svgNs, 'title');
        titleEl.textContent = formatDate(it.ms) + ' | ' + it.entry.title + ' [' + it.basis + ']';
        g.appendChild(titleEl);

        g.addEventListener('mouseenter', function () { setHot(it.id); });
        g.addEventListener('mouseleave', function () { setHot(null); });
        g.addEventListener('click', function () {
          stopGrow();
          state.selectedId = it.id;
          inspector.open(it.entry);
        });
        marksG.appendChild(g);
        markEls.set(it.id, g);
      }
      svg.appendChild(marksG);

      if (!state.growing) {
        const labelsG = document.createElementNS(svgNs, 'g');
        let lastR = Infinity;
        for (let i = years.length - 1; i >= 0; i--) {
          const y = years[i];
          const rA = geo.inner[i];
          const rB = geo.outer[i];
          const mid = (rA + rB) / 2;
          const room = rB - rA;
          if (rA < geo.rc || room < 4) continue;
          if (geo.rc > 0 && mid < geo.rc + 14) continue;
          const want = y === activeYear || y % 10 === 0 || eraStarts.has(y) || room > 18 || years.length <= 12;
          if (!want || lastR - mid < 16) continue;
          lastR = mid;
          const txt = document.createElementNS(svgNs, 'text');
          txt.setAttribute('x', String(C + 8));
          txt.setAttribute('y', String(f1(C - mid)));
          txt.setAttribute('dominant-baseline', 'middle');
          txt.setAttribute('font-size', y === activeYear || room > 32 ? '12' : '10.5');
          txt.setAttribute('font-family', 'var(--mono, monospace)');
          txt.setAttribute('fill', 'var(--ink, #1c1917)');
          txt.setAttribute('paint-order', 'stroke');
          txt.setAttribute('stroke', 'var(--card, #ffffff)');
          txt.setAttribute('stroke-width', '4');
          txt.style.cursor = 'zoom-in';
          txt.textContent = String(y);
          txt.addEventListener('click', function () {
            stopGrow();
            state.lens = y;
            if (lensSlider) lensSlider.value = String(y);
            render();
          });
          labelsG.appendChild(txt);
        }
        svg.appendChild(labelsG);
      }

      const tipEl = document.createElement('div');
      tipEl.className = 'network-tooltip';
      tipEl.textContent = 'Hover a ring mark to highlight causal chords; click to open the inspector.';

      function setHot(id) {
        state.hotId = id;
        const related = id ? (causalNeighbors.get(id) || new Set()) : null;
        for (let i = 0; i < chordEls.length; i++) {
          const ch = chordEls[i];
          const hit = id && (ch.a === id || ch.b === id);
          ch.el.setAttribute('stroke-opacity', id ? (hit ? '0.9' : '0.07') : '0.24');
          ch.el.setAttribute('stroke-width', hit ? '2.4' : '1.2');
        }
        markEls.forEach(function (el, mId) {
          if (!id) {
            el.classList.remove('network-dim');
          } else {
            const keep = mId === id || (related && related.has(mId));
            el.classList.toggle('network-dim', !keep);
          }
        });
        if (sidebar) {
          sidebar.querySelectorAll('.rings-side-item').forEach(function (btn) {
            btn.classList.toggle('active', btn.getAttribute('data-id') === id);
          });
        }
        if (id && itemById.has(id)) {
          const it = itemById.get(id);
          tipEl.textContent = (formatDate(it.ms) || '') + ' | ' + it.entry.title + ' (' + it.category + ', ' + it.basis + ')';
        } else {
          tipEl.textContent = 'Hover a ring mark to highlight causal chords; click to open the inspector.';
        }
      }

      stage.innerHTML = '';
      stage.appendChild(svg);
      stage.appendChild(tipEl);

      if (sidebar) {
        if (inLens.length === 0) {
          sidebar.innerHTML = '<div class="empty-state">No visible events in this year lens.</div>';
        } else {
          const frag = document.createDocumentFragment();
          const head = document.createElement('p');
          head.className = 'eyebrow';
          head.style.margin = '0 0 0.5rem';
          head.textContent = inLens.length + ' visible events';
          frag.appendChild(head);
          for (let i = 0; i < inLens.length; i++) {
            const it = inLens[i];
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'rings-side-item rings-event-item';
            btn.setAttribute('data-id', it.id);
            btn.innerHTML =
              '<span class="mono" style="font-size:0.75rem;color:var(--muted);">' +
                esc(formatDate(it.ms) || String(it.year)) +
                (it.rupture ? ' &middot; <strong style="color:#b91c1c;">RUPTURE</strong>' : '') +
              '</span>' +
              '<strong>' + esc(it.entry.title) + '</strong>' +
              '<span style="font-size:0.78rem;color:var(--muted);">' + esc(it.category) + ' &middot; ' + esc(it.basis) + '</span>';
            btn.addEventListener('mouseenter', function () { setHot(it.id); });
            btn.addEventListener('mouseleave', function () { setHot(null); });
            btn.addEventListener('click', function () {
              stopGrow();
              inspector.open(it.entry);
            });
            frag.appendChild(btn);
          }
          sidebar.innerHTML = '';
          sidebar.appendChild(frag);
        }
      }
    }

    function renderTimelineFace(visibleList) {
      if (controlsEl) controlsEl.hidden = true;
      if (sidebar) sidebar.hidden = true;
      if (layoutEl) layoutEl.classList.add('rings-layout-single');

      if (visibleList.length === 0) {
        stage.innerHTML = '<div class="empty-state">No events match the selected filters.</div>';
        return;
      }

      const sorted = visibleList.slice().sort(function (a, b) {
        return a.ms - b.ms || a.i - b.i;
      });
      let minT = Infinity;
      let maxT = -Infinity;
      for (let i = 0; i < sorted.length; i++) {
        const iv = sorted[i].entry.record.interval;
        const s = isObj(iv) && typeof iv.startEarliest === 'number' ? iv.startEarliest : sorted[i].ms;
        const e = isObj(iv) && typeof iv.endLatest === 'number'
          ? iv.endLatest
          : (isObj(iv) && typeof iv.lastObserved === 'number' ? iv.lastObserved : s);
        if (s < minT) minT = s;
        if (e > maxT) maxT = e;
      }
      maxT = Math.max(maxT, minT + DAY);
      const span = maxT - minT;

      const frag = document.createDocumentFragment();
      const axis = document.createElement('div');
      axis.className = 'timeline-axis';
      axis.innerHTML = [0, 0.25, 0.5, 0.75, 1].map(function (frac) {
        return '<span>' + esc(formatDate(minT + span * frac) || '') + '</span>';
      }).join('');
      frag.appendChild(axis);

      for (let i = 0; i < sorted.length; i++) {
        const it = sorted[i];
        const iv = isObj(it.entry.record.interval) ? it.entry.record.interval : {};
        const envStart = typeof iv.startEarliest === 'number' ? iv.startEarliest : it.ms;
        const envEnd = typeof iv.endLatest === 'number' ? iv.endLatest : envStart;
        const coreStart = typeof iv.startLatest === 'number' ? iv.startLatest : envStart;
        const coreEnd = typeof iv.endEarliest === 'number'
          ? iv.endEarliest
          : (typeof iv.lastObserved === 'number' ? iv.lastObserved : coreStart);

        const envLeft = Math.max(0, Math.min(100, ((envStart - minT) / span) * 100));
        const envRight = Math.max(envLeft, Math.min(100, ((envEnd - minT) / span) * 100));
        const envWidth = Math.max(1, envRight - envLeft);

        const coreLeft = Math.max(0, Math.min(100, ((coreStart - minT) / span) * 100));
        const coreRight = Math.max(coreLeft, Math.min(100, ((coreEnd - minT) / span) * 100));
        const coreWidth = Math.max(1, coreRight - coreLeft);

        const row = document.createElement('div');
        row.className = 'timeline-row';
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.innerHTML =
          '<div class="timeline-label">' +
            '<strong>' + esc(it.entry.title) + '</strong>' +
            '<div class="timeline-meta">' +
              '<span class="mono">' + esc(formatDate(it.ms) || '') + '</span>' +
              '<span class="badge badge-basis-' + esc(it.basis) + '">' + esc(it.basis) + '</span>' +
              (it.rupture ? '<span class="badge" style="color:#b91c1c;border-color:#b91c1c;">Rupture</span>' : '') +
            '</div>' +
          '</div>' +
          '<div class="timeline-track">' +
            '<div class="uncertainty-envelope" style="left:' + envLeft.toFixed(2) + '%;width:' + envWidth.toFixed(2) + '%"></div>' +
            '<div class="certainty-core certainty-core-basis-' + esc(it.basis) + '" style="left:' + coreLeft.toFixed(2) + '%;width:' + coreWidth.toFixed(2) + '%"></div>' +
            (it.rupture ? '<div class="timeline-rupture-tick" style="position:absolute;top:0;bottom:0;left:' + coreLeft.toFixed(2) + '%;width:3px;background:#b91c1c;"></div>' : '') +
          '</div>';
        row.addEventListener('click', function () { inspector.open(it.entry); });
        row.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            inspector.open(it.entry);
          }
        });
        frag.appendChild(row);
      }

      stage.innerHTML = '';
      stage.appendChild(frag);
    }

    function renderListFace(visibleList) {
      if (controlsEl) controlsEl.hidden = true;
      if (sidebar) sidebar.hidden = true;
      if (layoutEl) layoutEl.classList.add('rings-layout-single');

      if (visibleList.length === 0) {
        stage.innerHTML = '<div class="empty-state">No events match the selected filters.</div>';
        return;
      }

      const sorted = visibleList.slice().sort(function (a, b) {
        return b.ms - a.ms || a.i - b.i;
      });
      const grid = document.createElement('div');
      grid.className = 'record-grid records-grid events-list-grid';
      for (let i = 0; i < sorted.length; i++) {
        const it = sorted[i];
        const rec = it.entry.record || {};
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'record-card card record-card-btn';
        const summary = rec.summary || rec.description || '';
        btn.innerHTML =
          '<span class="record-kind">' + esc(formatDate(it.ms) || String(it.year)) + ' &middot; ' + esc(it.category) + '</span>' +
          '<h3 class="record-title">' + esc(it.entry.title) + '</h3>' +
          (summary ? '<p class="summary">' + esc(String(summary).slice(0, 180)) + '</p>' : '') +
          '<div class="record-meta">' +
            '<span class="badge badge-basis-' + esc(it.basis) + '"><span class="dot dot-' + esc(it.basis) + '" aria-hidden="true"></span>' + esc(it.basis) + '</span>' +
            (it.rupture ? '<span class="badge" style="color:#b91c1c;border-color:#b91c1c;">Rupture</span>' : '') +
          '</div>';
        btn.addEventListener('click', function () { inspector.open(it.entry); });
        grid.appendChild(btn);
      }
      stage.innerHTML = '';
      stage.appendChild(grid);
    }

    function render() {
      syncButtons();
      syncUrl();
      const visibleList = filteredItems();
      if (statusEl) {
        statusEl.textContent = visibleList.length + ' of ' + ringItems.length + ' events';
      }
      if (state.face === 'timeline') renderTimelineFace(visibleList);
      else if (state.face === 'list') renderListFace(visibleList);
      else renderRingsFace(visibleList);
    }

    document.querySelectorAll('[data-events-face]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const nextFace = btn.getAttribute('data-events-face') || 'rings';
        if (nextFace !== 'rings') stopGrow();
        state.face = nextFace;
        render();
      });
    });

    document.querySelectorAll('[data-events-category]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.category = btn.getAttribute('data-events-category') || '';
        render();
      });
    });

    document.querySelectorAll('[data-events-basis]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.basis = btn.getAttribute('data-events-basis') || '';
        render();
      });
    });

    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.q = searchEl.value;
        render();
      });
    }

    if (lensSlider) {
      lensSlider.addEventListener('input', function () {
        stopGrow();
        state.lens = Number(lensSlider.value);
        render();
      });
    }

    if (playBtn) {
      const clock = growthClock(firstYear, cutoffDay, ringItems.map(function (it) { return it.day; }));
      playBtn.addEventListener('click', function () {
        if (state.growing) {
          stopGrow();
          render();
          return;
        }
        state.face = 'rings';
        state.lens = firstYear;
        if (lensSlider) lensSlider.value = String(firstYear);
        state.growing = true;
        playBtn.textContent = 'Stop';
        playBtn.setAttribute('aria-pressed', 'true');
        const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
          state.growDay = cutoffDay;
          render();
          stopGrow();
          render();
          return;
        }
        const t0 = performance.now();
        const duration = 6000;
        function step(now) {
          if (!state.growing) return;
          const p = Math.min(1, (now - t0) / duration);
          state.growDay = clock(p);
          render();
          if (p < 1) {
            state.rafId = requestAnimationFrame(step);
          } else {
            stopGrow();
            render();
          }
        }
        state.rafId = requestAnimationFrame(step);
      });
    }

    render();
  }

  function initNetwork(idx, inspector, dataset) {
    const stageEl = document.getElementById('network-stage');
    const statusEl = document.getElementById('network-status');
    const tooltipEl = document.getElementById('network-tooltip');
    const searchEl = document.getElementById('network-search');
    const compareBannerEl = document.getElementById('network-compare-banner');
    const zoomControlsEl = document.getElementById('network-zoom-controls');
    if (!stageEl) return;

    const nodeMap = new Map();
    const edges = [];
    const roleInstitution = new Map();

    for (let i = 0; i < idx.entries.length; i++) {
      const entry = idx.entries[i];
      if (entry.kind === 'role' && isObj(entry.record) && typeof entry.record.institution === 'string') {
        roleInstitution.set(entry.id, entry.record.institution);
      }
    }

    function ensureNode(id, preferredEntry) {
      if (!id) return null;
      const existing = nodeMap.get(id);
      if (existing) {
        if (!existing.entry && preferredEntry) {
          existing.entry = preferredEntry;
          existing.kind = preferredEntry.kind;
          existing.label = preferredEntry.title;
          if (!existing.layer && typeof preferredEntry.record.layer === 'string') {
            existing.layer = preferredEntry.record.layer;
          }
        }
        return existing;
      }
      const candidates = idx.byId.get(id) || [];
      const chosen = preferredEntry || candidates[0] || null;
      const rec = chosen && isObj(chosen.record) ? chosen.record : {};
      let layer = typeof rec.layer === 'string' && rec.layer.trim() ? rec.layer.trim() : '';
      if (!layer && chosen && chosen.kind === 'role' && typeof rec.institution === 'string') {
        const instEntries = idx.byId.get(rec.institution) || [];
        for (let j = 0; j < instEntries.length; j++) {
          if (typeof instEntries[j].record.layer === 'string' && instEntries[j].record.layer.trim()) {
            layer = instEntries[j].record.layer.trim();
            break;
          }
        }
      }
      const node = {
        id: id,
        kind: chosen ? chosen.kind : 'entity',
        label: chosen ? chosen.title : id,
        layer: layer,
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
      if (entry.kind === 'person' || entry.kind === 'institution' || entry.kind === 'company' || entry.kind === 'role') {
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

    const nodeById = new Map(nodes.map(function (n) { return [n.id, n]; }));

    // Infer layers for person or unlayered nodes from connected institutions/roles.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < edges.length; i++) {
        const u = nodeById.get(edges[i].source);
        const v = nodeById.get(edges[i].target);
        if (!u || !v) continue;
        if (!u.layer && v.layer) u.layer = v.layer;
        else if (!v.layer && u.layer) v.layer = u.layer;
      }
    }

    const metaLayers = isObj(dataset) && isObj(dataset.meta) && Array.isArray(dataset.meta.layers)
      ? dataset.meta.layers.filter(function (l) { return typeof l === 'string' && l.trim().length > 0; })
      : [];
    const layerSet = new Set(metaLayers);
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].layer) layerSet.add(nodes[i].layer);
    }
    const layers = Array.from(layerSet);
    if (layers.length === 0) layers.push('general');

    const fallbackLayer = layers[0];
    for (let i = 0; i < nodes.length; i++) {
      if (!nodes[i].layer) nodes[i].layer = fallbackLayer;
    }

    const layerColor = new Map();
    for (let i = 0; i < layers.length; i++) {
      const hue = (32 + i * (360 / Math.max(1, layers.length))) % 360;
      layerColor.set(layers[i], 'oklch(68% 0.105 ' + hue.toFixed(1) + ')');
    }

    const params = new URLSearchParams(window.location.search);
    const initialView = params.get('view');
    const activeBases = new Set(BASIS_ORDER);
    const state = {
      view: initialView === 'dots' || initialView === 'matrix' ? initialView : 'map',
      q: '',
      selectedId: null,
      compareA: null,
      compareB: null,
      pickingCompareFrom: null,
      focusPair: null,
      pickedCellKey: null,
      zoom: { scale: 1, tx: 0, ty: 0 }
    };

    inspector.setCompareHandler(function (nodeId) {
      state.pickingCompareFrom = nodeId;
      state.compareA = null;
      state.compareB = null;
      state.focusPair = null;
      render();
    });

    function syncUrl() {
      const next = new URLSearchParams(window.location.search);
      if (state.view === 'map') next.delete('view');
      else next.set('view', state.view);
      const qs = next.toString();
      const target = window.location.pathname + (qs ? '?' + qs : '');
      try {
        window.history.replaceState(null, '', target);
      } catch {}
    }

    function syncViewButtons() {
      document.querySelectorAll('[data-network-view]').forEach(function (btn) {
        const active = btn.getAttribute('data-network-view') === state.view;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      if (zoomControlsEl) {
        zoomControlsEl.hidden = state.view === 'matrix';
        zoomControlsEl.style.display = state.view === 'matrix' ? 'none' : '';
      }
    }

    function dashFor(basis) {
      if (basis === 'documented') return '';
      if (basis === 'reported') return '6 3';
      if (basis === 'inferred') return '2 3';
      return '1 4';
    }

    function visibleEdgesList() {
      return edges.filter(function (e) {
        return activeBases.has(e.basis);
      });
    }

    function renderCompareBanner(visibleEdges) {
      if (!compareBannerEl) return;
      if (state.pickingCompareFrom) {
        const srcNode = nodeById.get(state.pickingCompareFrom);
        compareBannerEl.hidden = false;
        compareBannerEl.innerHTML =
          '<span>Select a second node to compare with <strong>' + esc(srcNode ? srcNode.label : state.pickingCompareFrom) + '</strong>.</span>' +
          '<button type="button" class="chip" id="network-compare-clear">Cancel</button>';
        const cancelBtn = document.getElementById('network-compare-clear');
        if (cancelBtn) {
          cancelBtn.addEventListener('click', function () {
            state.pickingCompareFrom = null;
            render();
          });
        }
        return null;
      }

      if (state.compareA && state.compareB && state.compareA !== state.compareB) {
        const egoA = new Set();
        const egoB = new Set();
        for (let i = 0; i < visibleEdges.length; i++) {
          const e = visibleEdges[i];
          if (e.source === state.compareA) egoA.add(e.target);
          else if (e.target === state.compareA) egoA.add(e.source);
          if (e.source === state.compareB) egoB.add(e.target);
          else if (e.target === state.compareB) egoB.add(e.source);
        }
        const common = new Set();
        egoA.forEach(function (id) {
          if (id !== state.compareA && id !== state.compareB && egoB.has(id)) common.add(id);
        });
        const keep = new Set([state.compareA, state.compareB]);
        common.forEach(function (id) { keep.add(id); });
        const nodeA = nodeById.get(state.compareA);
        const nodeB = nodeById.get(state.compareB);
        compareBannerEl.hidden = false;
        compareBannerEl.innerHTML =
          '<span>Comparing <strong>' + esc(nodeA ? nodeA.label : state.compareA) + '</strong> &amp; <strong>' +
          esc(nodeB ? nodeB.label : state.compareB) + '</strong>: <strong>' + common.size + '</strong> shared ' +
          (common.size === 1 ? 'connection' : 'connections') + '</span>' +
          '<button type="button" class="chip" id="network-compare-clear">Clear</button>';
        const clearBtn = document.getElementById('network-compare-clear');
        if (clearBtn) {
          clearBtn.addEventListener('click', function () {
            state.compareA = null;
            state.compareB = null;
            render();
          });
        }
        return { a: state.compareA, b: state.compareB, common: common, keep: keep };
      }

      compareBannerEl.hidden = true;
      compareBannerEl.innerHTML = '';
      return null;
    }

    function renderGraphSvg(mode, visibleEdges) {
      const degree = new Map();
      for (let i = 0; i < visibleEdges.length; i++) {
        degree.set(visibleEdges[i].source, (degree.get(visibleEdges[i].source) || 0) + 1);
        degree.set(visibleEdges[i].target, (degree.get(visibleEdges[i].target) || 0) + 1);
      }

      let width = 960;
      let height = 560;
      const posMap = new Map();
      const laneBoxes = [];
      const clusterHalos = [];

      if (mode === 'map') {
        const padX = 24;
        const padTop = 58;
        const laneGap = 18;
        const colW = Math.max(190, Math.floor((960 - padX * 2 - laneGap * Math.max(0, layers.length - 1)) / Math.max(1, layers.length)));
        width = Math.max(960, padX * 2 + layers.length * colW + Math.max(0, layers.length - 1) * laneGap);
        const grouped = new Map(layers.map(function (l) { return [l, []]; }));
        for (let i = 0; i < nodes.length; i++) {
          const list = grouped.get(nodes[i].layer) || grouped.get(fallbackLayer);
          list.push(nodes[i]);
        }
        let maxCount = 1;
        grouped.forEach(function (list) {
          list.sort(function (a, b) {
            const da = degree.get(a.id) || 0;
            const db = degree.get(b.id) || 0;
            if (db !== da) return db - da;
            return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
          });
          if (list.length > maxCount) maxCount = list.length;
        });
        const rowH = 52;
        height = Math.max(540, padTop + maxCount * rowH + 46);
        for (let li = 0; li < layers.length; li++) {
          const layer = layers[li];
          const lx = padX + li * (colW + laneGap);
          const list = grouped.get(layer) || [];
          laneBoxes.push({ layer: layer, x: lx, y: 18, w: colW, h: height - 36, count: list.length, color: layerColor.get(layer) });
          for (let ni = 0; ni < list.length; ni++) {
            posMap.set(list[ni].id, {
              x: lx + colW / 2,
              y: padTop + 34 + ni * rowH
            });
          }
        }
      } else {
        width = 960;
        height = 560;
        const cx = width / 2;
        const cy = height / 2;
        const clusterCenters = new Map();
        for (let li = 0; li < layers.length; li++) {
          const a = (2 * Math.PI * li) / Math.max(1, layers.length) - Math.PI / 2;
          const rx = layers.length === 1 ? 0 : 250;
          const ry = layers.length === 1 ? 0 : 155;
          clusterCenters.set(layers[li], { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
        }
        for (let i = 0; i < nodes.length; i++) {
          const c = clusterCenters.get(nodes[i].layer) || { x: cx, y: cy };
          const a = (2 * Math.PI * i) / Math.max(1, nodes.length);
          const r = 45 + (i % 4) * 20;
          nodes[i].x = c.x + r * Math.cos(a);
          nodes[i].y = c.y + r * Math.sin(a);
        }
        if (nodes.length > 1) {
          for (let iter = 0; iter < 85; iter++) {
            for (let i = 0; i < nodes.length; i++) {
              const c = clusterCenters.get(nodes[i].layer) || { x: cx, y: cy };
              nodes[i].vx = (c.x - nodes[i].x) * 0.045;
              nodes[i].vy = (c.y - nodes[i].y) * 0.045;
            }
            for (let i = 0; i < nodes.length; i++) {
              for (let j = i + 1; j < nodes.length; j++) {
                const dx = nodes[i].x - nodes[j].x;
                const dy = nodes[i].y - nodes[j].y;
                const d2 = Math.max(dx * dx + dy * dy, 64);
                const dist = Math.sqrt(d2);
                const force = 1900 / d2;
                const fx = (dx / dist) * force;
                const fy = (dy / dist) * force;
                nodes[i].vx += fx;
                nodes[i].vy += fy;
                nodes[j].vx -= fx;
                nodes[j].vy -= fy;
              }
            }
            for (let i = 0; i < visibleEdges.length; i++) {
              const u = nodeById.get(visibleEdges[i].source);
              const v = nodeById.get(visibleEdges[i].target);
              if (!u || !v || u === v) continue;
              const dx = v.x - u.x;
              const dy = v.y - u.y;
              const dist = Math.max(Math.sqrt(dx * dx + dy * dy), 1);
              const pull = (dist - 105) * 0.035;
              const fx = (dx / dist) * pull;
              const fy = (dy / dist) * pull;
              u.vx += fx;
              u.vy += fy;
              v.vx -= fx;
              v.vy -= fy;
            }
            for (let i = 0; i < nodes.length; i++) {
              nodes[i].x = Math.max(55, Math.min(width - 55, nodes[i].x + Math.max(-16, Math.min(16, nodes[i].vx))));
              nodes[i].y = Math.max(45, Math.min(height - 45, nodes[i].y + Math.max(-16, Math.min(16, nodes[i].vy))));
            }
          }
        }
        for (let i = 0; i < nodes.length; i++) {
          posMap.set(nodes[i].id, { x: nodes[i].x, y: nodes[i].y });
        }
        clusterCenters.forEach(function (c, layer) {
          clusterHalos.push({ layer: layer, x: c.x, y: c.y, color: layerColor.get(layer) });
        });
      }

      const needle = state.q.trim().toLowerCase();
      const compare = renderCompareBanner(visibleEdges);
      const svgNs = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNs, 'svg');
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', mode === 'map' ? 'Layered network map' : 'Clustered dot constellation');
      svg.style.touchAction = 'none';

      const viewport = document.createElementNS(svgNs, 'g');
      viewport.setAttribute('class', 'network-viewport');
      function applyTransform() {
        viewport.setAttribute('transform', 'translate(' + state.zoom.tx.toFixed(1) + ',' + state.zoom.ty.toFixed(1) + ') scale(' + state.zoom.scale.toFixed(3) + ')');
      }
      applyTransform();
      svg.appendChild(viewport);

      const bgGroup = document.createElementNS(svgNs, 'g');
      const edgeGroup = document.createElementNS(svgNs, 'g');
      const nodeGroup = document.createElementNS(svgNs, 'g');
      viewport.appendChild(bgGroup);
      viewport.appendChild(edgeGroup);
      viewport.appendChild(nodeGroup);

      if (mode === 'map') {
        for (let i = 0; i < laneBoxes.length; i++) {
          const lb = laneBoxes[i];
          const rect = document.createElementNS(svgNs, 'rect');
          rect.setAttribute('class', 'network-lane-bg');
          rect.setAttribute('x', String(lb.x));
          rect.setAttribute('y', String(lb.y));
          rect.setAttribute('width', String(lb.w));
          rect.setAttribute('height', String(lb.h));
          rect.setAttribute('rx', '10');
          rect.setAttribute('fill', 'var(--card, #ffffff)');
          rect.setAttribute('fill-opacity', '0.55');
          rect.setAttribute('stroke', lb.color);
          rect.setAttribute('stroke-opacity', '0.45');
          rect.setAttribute('stroke-width', '1.2');
          bgGroup.appendChild(rect);

          const bar = document.createElementNS(svgNs, 'rect');
          bar.setAttribute('x', String(lb.x));
          bar.setAttribute('y', String(lb.y));
          bar.setAttribute('width', String(lb.w));
          bar.setAttribute('height', '4');
          bar.setAttribute('rx', '2');
          bar.setAttribute('fill', lb.color);
          bgGroup.appendChild(bar);

          const lbl = document.createElementNS(svgNs, 'text');
          lbl.setAttribute('class', 'network-lane-label');
          lbl.setAttribute('x', String(lb.x + 12));
          lbl.setAttribute('y', String(lb.y + 24));
          lbl.setAttribute('fill', 'var(--ink, #1c1917)');
          lbl.setAttribute('font-size', '12');
          lbl.setAttribute('font-weight', '700');
          lbl.setAttribute('font-family', 'var(--mono, monospace)');
          lbl.textContent = lb.layer.toUpperCase() + ' (' + lb.count + ')';
          bgGroup.appendChild(lbl);
        }
      } else {
        for (let i = 0; i < clusterHalos.length; i++) {
          const ch = clusterHalos[i];
          const c = document.createElementNS(svgNs, 'circle');
          c.setAttribute('cx', String(ch.x.toFixed(1)));
          c.setAttribute('cy', String(ch.y.toFixed(1)));
          c.setAttribute('r', '95');
          c.setAttribute('fill', ch.color);
          c.setAttribute('fill-opacity', '0.07');
          c.setAttribute('stroke', ch.color);
          c.setAttribute('stroke-opacity', '0.28');
          c.setAttribute('stroke-dasharray', '4 4');
          bgGroup.appendChild(c);

          const lbl = document.createElementNS(svgNs, 'text');
          lbl.setAttribute('x', String(ch.x.toFixed(1)));
          lbl.setAttribute('y', String((ch.y - 102).toFixed(1)));
          lbl.setAttribute('text-anchor', 'middle');
          lbl.setAttribute('fill', 'var(--muted, #57534e)');
          lbl.setAttribute('font-size', '11');
          lbl.setAttribute('font-family', 'var(--mono, monospace)');
          lbl.textContent = ch.layer;
          bgGroup.appendChild(lbl);
        }
      }

      const pairCounts = new Map();
      const edgeEls = [];
      for (let i = 0; i < visibleEdges.length; i++) {
        const edge = visibleEdges[i];
        const u = posMap.get(edge.source);
        const v = posMap.get(edge.target);
        if (!u || !v) continue;

        const pairKey = edge.source < edge.target ? edge.source + '|' + edge.target : edge.target + '|' + edge.source;
        const count = pairCounts.get(pairKey) || 0;
        pairCounts.set(pairKey, count + 1);
        const sameLane = mode === 'map' && Math.abs(u.x - v.x) < 1;
        const baseCurve = sameLane ? 44 : 0;
        const curveOffset = count === 0 ? baseCurve : (count % 2 === 1 ? 1 : -1) * Math.ceil(count / 2) * 28 + baseCurve;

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
        path.style.pointerEvents = 'stroke';
        path.style.cursor = 'pointer';
        const dash = dashFor(edge.basis);
        if (dash) path.setAttribute('stroke-dasharray', dash);
        if (edge.basis === 'unsubstantiated') path.setAttribute('stroke-opacity', '0.45');

        if (compare) {
          const inCompare =
            (edge.source === compare.a || edge.source === compare.b || edge.target === compare.a || edge.target === compare.b) &&
            compare.keep.has(edge.source) && compare.keep.has(edge.target);
          if (!inCompare) path.classList.add('network-dim');
        } else if (state.focusPair) {
          const hit = edge.id === state.focusPair.edgeId ||
            (edge.source === state.focusPair.source && edge.target === state.focusPair.target) ||
            (edge.source === state.focusPair.target && edge.target === state.focusPair.source);
          if (!hit) path.classList.add('network-dim');
          else path.setAttribute('stroke-width', '3.2');
        }

        const titleEl = document.createElementNS(svgNs, 'title');
        titleEl.textContent = edge.label + ' [' + edge.basis + ']: ' + edge.source + ' -> ' + edge.target;
        path.appendChild(titleEl);

        path.addEventListener('mouseenter', function () {
          if (!compare) highlightEndpoints(edge.source, edge.target, edge);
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
        const pt = posMap.get(node.id);
        if (!pt) continue;
        const g = document.createElementNS(svgNs, 'g');
        const isCommon = compare && compare.common.has(node.id);
        g.setAttribute('class', 'network-node' + (isCommon ? ' network-common' : ''));
        g.setAttribute('transform', 'translate(' + pt.x.toFixed(1) + ',' + pt.y.toFixed(1) + ')');

        const matchesSearch = !needle ||
          node.label.toLowerCase().indexOf(needle) !== -1 ||
          node.id.toLowerCase().indexOf(needle) !== -1;

        const col = layerColor.get(node.layer) || 'var(--accent)';
        const circle = document.createElementNS(svgNs, 'circle');
        circle.setAttribute('r', node.kind === 'institution' ? '10' : '8');
        circle.setAttribute('fill', col);
        circle.setAttribute('stroke', 'var(--bg, #faf9f6)');
        circle.setAttribute('stroke-width', '2');

        if (compare) {
          if (!compare.keep.has(node.id)) g.classList.add('network-dim');
        } else if (state.focusPair) {
          if (node.id !== state.focusPair.source && node.id !== state.focusPair.target) g.classList.add('network-dim');
        } else if (!matchesSearch) {
          g.classList.add('network-dim');
        }

        const lbl = document.createElementNS(svgNs, 'text');
        lbl.setAttribute('y', '20');
        lbl.setAttribute('text-anchor', 'middle');
        lbl.textContent = node.label.length > 22 ? node.label.slice(0, 20) + '..' : node.label;

        const titleEl = document.createElementNS(svgNs, 'title');
        titleEl.textContent = node.label + ' (' + node.kind + ', ' + node.layer + ': ' + node.id + ')';

        g.appendChild(titleEl);
        g.appendChild(circle);
        g.appendChild(lbl);

        g.addEventListener('mouseenter', function () {
          if (!compare) highlightNode(node);
        });
        g.addEventListener('mouseleave', clearHighlight);
        g.addEventListener('click', function (ev) {
          state.focusPair = null;
          if (state.pickingCompareFrom) {
            if (state.pickingCompareFrom !== node.id) {
              state.compareA = state.pickingCompareFrom;
              state.compareB = node.id;
              state.pickingCompareFrom = null;
              render();
              return;
            }
          }
          if (ev.shiftKey && state.selectedId && state.selectedId !== node.id) {
            state.compareA = state.selectedId;
            state.compareB = node.id;
            render();
            return;
          }
          state.selectedId = node.id;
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
          tooltipEl.textContent = targetNode.label + ' (' + targetNode.kind + ', ' + targetNode.layer + ') - ' + (neighbors.size - 1) + ' visible connections';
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
        if (compare) return;
        for (let i = 0; i < edgeEls.length; i++) {
          if (state.focusPair) {
            const e = edgeEls[i].edge;
            const hit = e.id === state.focusPair.edgeId ||
              (e.source === state.focusPair.source && e.target === state.focusPair.target) ||
              (e.source === state.focusPair.target && e.target === state.focusPair.source);
            edgeEls[i].el.classList.toggle('network-dim', !hit);
          } else {
            edgeEls[i].el.classList.remove('network-dim');
          }
        }
        for (let i = 0; i < nodeEls.length; i++) {
          const id = nodeEls[i].node.id;
          if (state.focusPair) {
            nodeEls[i].el.classList.toggle('network-dim', id !== state.focusPair.source && id !== state.focusPair.target);
          } else {
            const matchesSearch = !needle ||
              nodeEls[i].node.label.toLowerCase().indexOf(needle) !== -1 ||
              id.toLowerCase().indexOf(needle) !== -1;
            nodeEls[i].el.classList.toggle('network-dim', !matchesSearch);
          }
        }
        if (tooltipEl) {
          tooltipEl.textContent = 'Hover a node or edge to inspect connections; click to open the inspector, or Shift+click to compare two nodes.';
        }
      }

      let dragging = false;
      let dragStartX = 0;
      let dragStartY = 0;
      let startTx = 0;
      let startTy = 0;
      svg.addEventListener('pointerdown', function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest('.network-node, .network-edge')) return;
        dragging = true;
        dragStartX = ev.clientX;
        dragStartY = ev.clientY;
        startTx = state.zoom.tx;
        startTy = state.zoom.ty;
      });
      svg.addEventListener('pointermove', function (ev) {
        if (!dragging) return;
        const rect = svg.getBoundingClientRect();
        const scaleX = rect.width ? width / rect.width : 1;
        const scaleY = rect.height ? height / rect.height : 1;
        state.zoom.tx = startTx + (ev.clientX - dragStartX) * scaleX;
        state.zoom.ty = startTy + (ev.clientY - dragStartY) * scaleY;
        applyTransform();
      });
      svg.addEventListener('pointerup', function () { dragging = false; });
      svg.addEventListener('pointerleave', function () { dragging = false; });
      svg.addEventListener('wheel', function (ev) {
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
        const nextScale = Math.max(0.4, Math.min(4, state.zoom.scale * factor));
        const cx = width / 2;
        const cy = height / 2;
        const ratio = nextScale / state.zoom.scale;
        state.zoom.tx = cx - (cx - state.zoom.tx) * ratio;
        state.zoom.ty = cy - (cy - state.zoom.ty) * ratio;
        state.zoom.scale = nextScale;
        applyTransform();
      }, { passive: false });

      stageEl.innerHTML = '';
      stageEl.appendChild(svg);
    }

    function renderMatrix(visibleEdges) {
      if (compareBannerEl) {
        compareBannerEl.hidden = true;
        compareBannerEl.innerHTML = '';
      }

      const cells = new Map();
      for (let i = 0; i < layers.length; i++) {
        for (let j = 0; j < layers.length; j++) {
          cells.set(layers[i] + '|' + layers[j], { row: layers[i], col: layers[j], ties: [] });
        }
      }

      for (let i = 0; i < visibleEdges.length; i++) {
        const edge = visibleEdges[i];
        const u = nodeById.get(edge.source);
        const v = nodeById.get(edge.target);
        if (!u || !v) continue;
        const la = u.layer || fallbackLayer;
        const lb = v.layer || fallbackLayer;
        const c1 = cells.get(la + '|' + lb);
        if (c1) c1.ties.push(edge);
        if (la !== lb) {
          const c2 = cells.get(lb + '|' + la);
          if (c2) c2.ties.push(edge);
        }
      }

      let crossMax = 1;
      let busiestCross = null;
      let busiestAny = null;
      cells.forEach(function (cell) {
        const count = cell.ties.length;
        if (count > 0 && (!busiestAny || count > busiestAny.ties.length)) busiestAny = cell;
        if (cell.row !== cell.col && count > 0) {
          if (count > crossMax) crossMax = count;
          if (!busiestCross || count > busiestCross.ties.length) busiestCross = cell;
        }
      });

      function heatStep(n) {
        if (n <= 0) return 0;
        return Math.max(1, Math.min(5, Math.ceil(Math.sqrt(n / crossMax) * 5)));
      }

      let currentCell = state.pickedCellKey ? cells.get(state.pickedCellKey) : null;
      if (!currentCell || currentCell.ties.length === 0) {
        currentCell = busiestCross || busiestAny || null;
      }

      const wrap = document.createElement('div');
      wrap.className = 'matrix-wrap matrix-layout';

      const tableBox = document.createElement('div');
      const table = document.createElement('table');
      table.className = 'matrix-table';
      const caption = document.createElement('caption');
      caption.className = 'sr-only';
      caption.textContent = 'Symmetric layer-by-layer tie matrix';
      table.appendChild(caption);

      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      const corner = document.createElement('td');
      headRow.appendChild(corner);
      for (let j = 0; j < layers.length; j++) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.innerHTML = '<span style="border-bottom:2px solid ' + layerColor.get(layers[j]) + ';padding-bottom:2px;">' + esc(layers[j]) + '</span>';
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (let i = 0; i < layers.length; i++) {
        const tr = document.createElement('tr');
        const th = document.createElement('th');
        th.scope = 'row';
        th.innerHTML = '<span style="display:inline-block;width:8px;height:8px;border-radius:2px;background:' + layerColor.get(layers[i]) + ';margin-right:6px;"></span>' + esc(layers[i]);
        tr.appendChild(th);

        for (let j = 0; j < layers.length; j++) {
          const td = document.createElement('td');
          const key = layers[i] + '|' + layers[j];
          const cell = cells.get(key);
          const count = cell ? cell.ties.length : 0;
          const step = heatStep(count);
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'matrix-cell' + (i === j ? ' matrix-diag' : '') + (currentCell === cell ? ' active' : '');
          btn.setAttribute('data-step', String(step));
          btn.disabled = count === 0;
          btn.setAttribute('aria-pressed', currentCell === cell ? 'true' : 'false');
          btn.setAttribute('aria-label', layers[i] + ' and ' + layers[j] + ': ' + count + ' ties');
          btn.textContent = count > 0 ? String(count) : '';
          btn.addEventListener('click', function () {
            state.pickedCellKey = key;
            render();
          });
          td.appendChild(btn);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      tableBox.appendChild(table);
      wrap.appendChild(tableBox);

      const detail = document.createElement('div');
      detail.className = 'matrix-detail';
      if (!currentCell || currentCell.ties.length === 0) {
        detail.innerHTML = '<p class="muted">No ties match the currently active edge filters.</p>';
      } else {
        const heading = currentCell.row === currentCell.col
          ? 'Within ' + currentCell.row
          : currentCell.row + ' &harr; ' + currentCell.col;
        const mixCounts = {};
        for (let i = 0; i < currentCell.ties.length; i++) {
          const b = currentCell.ties[i].basis;
          mixCounts[b] = (mixCounts[b] || 0) + 1;
        }
        const mixHtml = BASIS_ORDER.filter(function (b) { return mixCounts[b] > 0; }).map(function (b) {
          return '<span class="badge badge-basis-' + esc(b) + '">' + esc(b) + ': ' + mixCounts[b] + '</span>';
        }).join(' ');

        const sortedTies = currentCell.ties.slice().sort(function (a, b) {
          const ba = a.basis in BASIS_RANK ? BASIS_RANK[a.basis] : 99;
          const bb = b.basis in BASIS_RANK ? BASIS_RANK[b.basis] : 99;
          if (ba !== bb) return ba - bb;
          if (a.label !== b.label) return a.label < b.label ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });

        detail.innerHTML =
          '<h3 style="margin-top:0;">' + heading + ' <span class="mono" style="font-size:0.85rem;color:var(--muted);">(' + sortedTies.length + ')</span></h3>' +
          '<div class="badges" style="margin-bottom:0.75rem;">' + mixHtml + '</div>' +
          '<div class="matrix-ties-list"></div>';

        const listEl = detail.querySelector('.matrix-ties-list');
        for (let i = 0; i < sortedTies.length; i++) {
          const tie = sortedTies[i];
          const u = nodeById.get(tie.source);
          const v = nodeById.get(tie.target);
          const row = document.createElement('div');
          row.className = 'matrix-tie-row matrix-tie-card';

          const infoBtn = document.createElement('button');
          infoBtn.type = 'button';
          infoBtn.className = 'matrix-tie-btn';
          infoBtn.innerHTML =
            '<strong>' + esc(u ? u.label : tie.source) + '</strong> &rarr; <strong>' + esc(v ? v.label : tie.target) + '</strong><br>' +
            '<span style="font-size:0.8rem;color:var(--muted);">' + esc(tie.label) + ' &middot; ' + esc(tie.basis) + '</span>';
          infoBtn.addEventListener('click', function () {
            inspector.open(tie.entry);
          });

          const showBtn = document.createElement('button');
          showBtn.type = 'button';
          showBtn.className = 'matrix-show-btn';
          showBtn.textContent = 'Show on Map';
          showBtn.addEventListener('click', function () {
            activeBases.add(tie.basis);
            document.querySelectorAll('[data-network-basis]').forEach(function (b) {
              const basisName = b.getAttribute('data-network-basis') || '';
              const active = activeBases.has(basisName);
              b.classList.toggle('active', active);
              b.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
            state.view = 'map';
            state.compareA = null;
            state.compareB = null;
            state.pickingCompareFrom = null;
            state.focusPair = { source: tie.source, target: tie.target, edgeId: tie.id };
            state.zoom = { scale: 1, tx: 0, ty: 0 };
            render();
            if (tooltipEl) {
              tooltipEl.textContent = 'Focused tie: ' + (u ? u.label : tie.source) + ' -> ' + (v ? v.label : tie.target) + ' (' + tie.label + ', ' + tie.basis + ')';
            }
          });

          row.appendChild(infoBtn);
          row.appendChild(showBtn);
          listEl.appendChild(row);
        }
      }
      wrap.appendChild(detail);

      stageEl.innerHTML = '';
      stageEl.appendChild(wrap);
      if (tooltipEl) {
        tooltipEl.textContent = 'Click any matrix cell to inspect ties between layers, or click Show on Map to jump to that tie.';
      }
    }

    function render() {
      syncViewButtons();
      syncUrl();
      const visibleEdges = visibleEdgesList();
      if (statusEl) {
        statusEl.textContent = nodes.length + ' nodes, ' + visibleEdges.length + ' edges (' + layers.length + ' layers)';
      }
      if (state.view === 'matrix') {
        renderMatrix(visibleEdges);
      } else {
        renderGraphSvg(state.view, visibleEdges);
      }
    }

    document.querySelectorAll('[data-network-view]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.view = btn.getAttribute('data-network-view') || 'map';
        state.zoom = { scale: 1, tx: 0, ty: 0 };
        render();
      });
    });

    document.querySelectorAll('[data-zoom]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const action = btn.getAttribute('data-zoom');
        if (action === 'reset') {
          state.zoom = { scale: 1, tx: 0, ty: 0 };
        } else {
          const factor = action === 'in' ? 1.25 : 1 / 1.25;
          const nextScale = Math.max(0.4, Math.min(4, state.zoom.scale * factor));
          const cx = 480;
          const cy = 280;
          const ratio = nextScale / state.zoom.scale;
          state.zoom.tx = cx - (cx - state.zoom.tx) * ratio;
          state.zoom.ty = cy - (cy - state.zoom.ty) * ratio;
          state.zoom.scale = nextScale;
        }
        const vp = stageEl.querySelector('.network-viewport');
        if (vp) {
          vp.setAttribute('transform', 'translate(' + state.zoom.tx.toFixed(1) + ',' + state.zoom.ty.toFixed(1) + ') scale(' + state.zoom.scale.toFixed(3) + ')');
        }
      });
    });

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
        state.q = searchEl.value;
        state.focusPair = null;
        render();
      });
    }

    render();
  }

  function initSearchPalette(idx, inspector) {
    const backdrop = document.getElementById('search-palette');
    const trigger = document.getElementById('palette-trigger');
    const input = document.getElementById('palette-input');
    const listEl = document.getElementById('palette-list');
    const statusEl = document.getElementById('palette-status');
    const closeBtn = document.getElementById('palette-close');
    if (!backdrop || !input || !listEl) return { open: function () {}, close: function () {} };

    const root = document.body.getAttribute('data-root') || '';
    const basisOrderMap = { documented: 0, reported: 1, inferred: 2, unsubstantiated: 3 };
    const state = { hits: [], activeIndex: 0, readyIdx: idx, readyInspector: inspector };

    function layersText(rec) {
      if (!isObj(rec)) return '';
      if (Array.isArray(rec.layers)) return rec.layers.join(' ');
      if (typeof rec.layer === 'string') return rec.layer;
      return '';
    }

    function scoreEntry(entry, needle, tokens) {
      const title = entry.title.toLowerCase();
      const id = entry.id.toLowerCase();
      const kind = entry.kind.toLowerCase();
      const basis = entry.basis.toLowerCase();
      const layers = layersText(entry.record).toLowerCase();
      const summary = String(
        (isObj(entry.record) && (entry.record.summary || entry.record.description || entry.record.claim)) || ''
      ).toLowerCase();

      if (!needle) return entry.kind === 'source' ? 1 : 10;

      let score = 0;
      if (id === needle || title === needle) score += 1000;
      if (title.indexOf(needle) === 0 || id.indexOf(needle) === 0) score += 450;
      else if (title.indexOf(needle) !== -1) score += 220;
      if (id.indexOf(needle) !== -1) score += 160;
      if (kind.indexOf(needle) !== -1 || layers.indexOf(needle) !== -1 || basis.indexOf(needle) !== -1) score += 90;
      if (summary.indexOf(needle) !== -1) score += 45;
      if (score === 0 && searchTextOf(entry).indexOf(needle) !== -1) score += 25;

      if (tokens.length > 1) {
        const hay = searchTextOf(entry);
        let allMatch = true;
        for (let i = 0; i < tokens.length; i++) {
          if (hay.indexOf(tokens[i]) === -1) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) score += 60;
      }
      return score;
    }

    function selectEntry(entry) {
      if (!entry) return;
      close();
      if (state.readyInspector && document.getElementById('inspector')) {
        state.readyInspector.open(entry);
      } else {
        window.location.href = root + 'e/' + encodeURIComponent(entry.slug) + '/';
      }
    }

    function syncActive() {
      const items = listEl.querySelectorAll('.palette-item');
      items.forEach(function (btn, i) {
        const active = i === state.activeIndex;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        if (active && typeof btn.scrollIntoView === 'function') {
          btn.scrollIntoView({ block: 'nearest' });
        }
      });
    }

    function renderHits() {
      const activeIdx = state.readyIdx;
      if (!activeIdx || !Array.isArray(activeIdx.all)) {
        if (statusEl) statusEl.textContent = 'Loading corpus...';
        listEl.innerHTML = '';
        return;
      }

      const rawQ = input.value || '';
      const needle = rawQ.trim().toLowerCase();
      const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];

      const scored = [];
      for (let i = 0; i < activeIdx.all.length; i++) {
        const entry = activeIdx.all[i];
        const s = scoreEntry(entry, needle, tokens);
        if (s > 0) scored.push({ entry: entry, score: s });
      }

      scored.sort(function (a, b) {
        if (b.score !== a.score) return b.score - a.score;
        const ba = basisOrderMap[a.entry.basis] != null ? basisOrderMap[a.entry.basis] : 9;
        const bb = basisOrderMap[b.entry.basis] != null ? basisOrderMap[b.entry.basis] : 9;
        if (ba !== bb) return ba - bb;
        return a.entry.title < b.entry.title ? -1 : a.entry.title > b.entry.title ? 1 : 0;
      });

      const hits = scored.slice(0, 20).map(function (item) { return item.entry; });
      state.hits = hits;
      if (state.activeIndex >= hits.length) state.activeIndex = 0;

      if (statusEl) {
        statusEl.textContent = needle
          ? hits.length + (scored.length > 20 ? ' of ' + scored.length : '') + ' matches'
          : 'Showing ' + hits.length + ' of ' + activeIdx.all.length + ' records';
      }

      if (hits.length === 0) {
        listEl.innerHTML = '<div class="empty-state" style="margin:0.5rem;">No matching records or sources.</div>';
        return;
      }

      const frag = document.createDocumentFragment();
      for (let i = 0; i < hits.length; i++) {
        const entry = hits[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'palette-item' + (i === state.activeIndex ? ' active' : '');
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', i === state.activeIndex ? 'true' : 'false');
        const layers = layersText(entry.record);
        const sub = [entry.kind, entry.id, layers].filter(Boolean).join(' · ');
        const basisBadge = entry.basis
          ? '<span class="badge badge-basis-' + esc(entry.basis) + '">' + esc(entry.basis) + '</span>'
          : '';
        btn.innerHTML =
          '<span class="palette-item-main">' +
            '<span class="palette-item-title">' + esc(entry.title) + '</span>' +
            '<span class="palette-item-sub mono">' + esc(sub) + '</span>' +
          '</span>' +
          '<span class="palette-item-badges">' +
            '<span class="badge">' + esc(entry.kind) + '</span>' +
            basisBadge +
          '</span>';
        btn.addEventListener('mouseenter', function () {
          state.activeIndex = i;
          syncActive();
        });
        btn.addEventListener('click', function () {
          selectEntry(entry);
        });
        frag.appendChild(btn);
      }
      listEl.innerHTML = '';
      listEl.appendChild(frag);
    }

    function open() {
      backdrop.hidden = false;
      state.activeIndex = 0;
      renderHits();
      input.focus();
      input.select();
    }

    function close() {
      backdrop.hidden = true;
    }

    if (trigger && !trigger.dataset.paletteBound) {
      trigger.dataset.paletteBound = '1';
      trigger.addEventListener('click', open);
    }
    if (closeBtn && !closeBtn.dataset.paletteBound) {
      closeBtn.dataset.paletteBound = '1';
      closeBtn.addEventListener('click', close);
    }
    if (!backdrop.dataset.paletteBound) {
      backdrop.dataset.paletteBound = '1';
      backdrop.addEventListener('click', function (ev) {
        if (ev.target === backdrop) close();
      });
      input.addEventListener('input', function () {
        state.activeIndex = 0;
        renderHits();
      });
      input.addEventListener('keydown', function (ev) {
        if (ev.key === 'ArrowDown') {
          ev.preventDefault();
          if (state.hits.length > 0) {
            state.activeIndex = (state.activeIndex + 1) % state.hits.length;
            syncActive();
          }
        } else if (ev.key === 'ArrowUp') {
          ev.preventDefault();
          if (state.hits.length > 0) {
            state.activeIndex = (state.activeIndex - 1 + state.hits.length) % state.hits.length;
            syncActive();
          }
        } else if (ev.key === 'Enter') {
          if (state.hits[state.activeIndex]) {
            ev.preventDefault();
            selectEntry(state.hits[state.activeIndex]);
          }
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          close();
        }
      });
      document.addEventListener('keydown', function (ev) {
        const k = ev.key ? ev.key.toLowerCase() : '';
        if ((ev.metaKey || ev.ctrlKey) && k === 'k') {
          ev.preventDefault();
          if (backdrop.hidden) open();
          else close();
          return;
        }
        if (ev.key === '/' && !ev.metaKey && !ev.ctrlKey && !ev.altKey && backdrop.hidden) {
          const t = ev.target;
          const tag = t && t.tagName ? t.tagName.toLowerCase() : '';
          if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return;
          ev.preventDefault();
          open();
          return;
        }
        if (ev.key === 'Escape' && !backdrop.hidden) {
          ev.preventDefault();
          close();
        }
      });
    }

    return {
      open: open,
      close: close,
      setContext: function (nextIdx, nextInspector) {
        state.readyIdx = nextIdx;
        state.readyInspector = nextInspector;
        if (!backdrop.hidden) renderHits();
      }
    };
  }

  function initGlobe(idx, inspector, dataset) {
    const stageEl = document.getElementById('globe-stage');
    const sidebarEl = document.getElementById('globe-sidebar');
    const statusEl = document.getElementById('globe-status');
    const spinBtn = document.getElementById('globe-spin');
    if (!stageEl) return;

    const DEG = Math.PI / 180;
    const RAD = 180 / Math.PI;

    const COUNTRY_CENTROIDS = {
      US: [-98, 39],
      GB: [-2, 53],
      FR: [2, 47],
      DE: [10, 51],
      CN: [104, 35],
      JP: [138, 37],
      IN: [79, 22],
      CA: [-102, 56],
      CH: [8, 47],
      AE: [54, 24],
      SG: [104, 1],
      KR: [128, 36],
      AU: [134, -25],
      BR: [-53, -10],
      TN: [10, 34],
      MA: [-6, 32],
      EG: [31, 27],
      SA: [45, 24],
      QA: [51, 25],
      IL: [35, 31],
      TR: [35, 39],
      IT: [13, 42],
      ES: [-4, 40],
      NL: [5, 52],
      SE: [15, 62],
      BE: [4, 51],
      RU: [90, 60],
      UA: [32, 49],
      MX: [-102, 23],
      ZA: [25, -29],
      NG: [8, 9],
      KE: [38, 1],
      ID: [107, -6],
      TW: [121, 24],
      IE: [-8, 53],
      NO: [8, 62],
      PL: [19, 52],
      AT: [14, 47],
      GR: [22, 39],
      PT: [-8, 39]
    };

    const WORLD_CONTINENTS = [
      // North America
      [
        [-168, 66], [-145, 70], [-125, 70], [-90, 66], [-80, 60], [-68, 52], [-61, 46],
        [-68, 43], [-73, 39], [-77, 34], [-81, 26], [-87, 29], [-95, 29], [-97, 23],
        [-94, 17], [-87, 13], [-81, 9], [-92, 15], [-102, 19], [-110, 24], [-117, 33],
        [-124, 45], [-158, 62], [-168, 66]
      ],
      // South America
      [
        [-79, 9], [-68, 11], [-58, 7], [-49, -1], [-35, -8], [-40, -21], [-49, -29],
        [-57, -36], [-65, -43], [-68, -51], [-72, -53], [-74, -45], [-71, -30],
        [-74, -16], [-79, -6], [-79, 9]
      ],
      // Europe
      [
        [-9, 37], [-9, 43], [-4, 48], [1, 51], [7, 54], [9, 57], [7, 63], [14, 67],
        [24, 71], [34, 68], [38, 60], [32, 48], [24, 40], [13, 45], [3, 43],
        [-2, 38], [-9, 37]
      ],
      // Africa
      [
        [-17, 19], [-14, 28], [-7, 34], [1, 36], [9, 37], [18, 33], [27, 31],
        [34, 26], [39, 18], [44, 11], [50, 12], [46, 3], [40, -6], [38, -16],
        [34, -23], [29, -31], [21, -34], [17, -29], [12, -9], [8, 3], [-9, 7],
        [-15, 12], [-17, 19]
      ],
      // Asia
      [
        [28, 41], [36, 34], [41, 20], [47, 13], [55, 17], [59, 23], [63, 25],
        [74, 14], [79, 8], [85, 19], [91, 22], [96, 16], [100, 8], [103, 2],
        [108, 13], [114, 23], [121, 30], [124, 37], [130, 42], [140, 48],
        [152, 55], [163, 61], [176, 67], [158, 70], [136, 72], [92, 77], [70, 71],
        [50, 68], [35, 57], [28, 41]
      ],
      // Australia
      [
        [114, -22], [115, -33], [130, -32], [137, -35], [142, -38], [148, -38],
        [152, -32], [152, -24], [147, -18], [143, -12], [141, -17], [135, -15],
        [121, -17], [116, -20], [114, -22]
      ],
      // Greenland
      [[-44, 60], [-32, 67], [-22, 70], [-24, 77], [-42, 81], [-57, 76], [-54, 66], [-44, 60]]
    ];

    function clampLat(lat) {
      return Math.max(-78, Math.min(78, lat));
    }

    function normaliseLon(lon) {
      return ((((lon + 180) % 360) + 360) % 360) - 180;
    }

    function applyGlobeDrag(lon, lat, dx, dy, radius) {
      if (!Number.isFinite(radius) || radius <= 0) {
        return { lon: normaliseLon(lon), lat: clampLat(lat) };
      }
      const scale = 1 / (radius * DEG);
      return {
        lon: normaliseLon(lon - dx * scale),
        lat: clampLat(lat + dy * scale)
      };
    }

    function projectOrtho(lon, lat, centerLon, centerLat, radius, cx, cy) {
      const lam = lon * DEG;
      const phi = lat * DEG;
      const lam0 = centerLon * DEG;
      const phi0 = centerLat * DEG;
      const dLam = lam - lam0;
      const sinPhi0 = Math.sin(phi0);
      const cosPhi0 = Math.cos(phi0);
      const sinPhi = Math.sin(phi);
      const cosPhi = Math.cos(phi);
      const cosDLam = Math.cos(dLam);
      const cosC = sinPhi0 * sinPhi + cosPhi0 * cosPhi * cosDLam;
      const x = cx + radius * cosPhi * Math.sin(dLam);
      const y = cy - radius * (cosPhi0 * sinPhi - sinPhi0 * cosPhi * cosDLam);
      return { x: x, y: y, visible: cosC >= 0, cosC: cosC };
    }

    function greatCircleArc(lon1, lat1, lon2, lat2, steps) {
      const n = steps || 32;
      const la1 = lon1 * DEG;
      const ph1 = lat1 * DEG;
      const la2 = lon2 * DEG;
      const ph2 = lat2 * DEG;
      const v1 = [Math.cos(ph1) * Math.cos(la1), Math.cos(ph1) * Math.sin(la1), Math.sin(ph1)];
      const v2 = [Math.cos(ph2) * Math.cos(la2), Math.cos(ph2) * Math.sin(la2), Math.sin(ph2)];
      const dot = Math.max(-1, Math.min(1, v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2]));
      const omega = Math.acos(dot);
      if (omega < 1e-4) return [[lon1, lat1], [lon2, lat2]];
      const sinO = Math.sin(omega);
      const pts = [];
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const a = Math.sin((1 - t) * omega) / sinO;
        const b = Math.sin(t * omega) / sinO;
        const x = a * v1[0] + b * v2[0];
        const y = a * v1[1] + b * v2[1];
        const z = a * v1[2] + b * v2[2];
        const lat = Math.atan2(z, Math.sqrt(x * x + y * y)) * RAD;
        const lon = Math.atan2(y, x) * RAD;
        pts.push([lon, lat]);
      }
      return pts;
    }

    function subdivideRing(ring, maxStepDeg) {
      const out = [];
      for (let i = 0; i < ring.length - 1; i++) {
        const p0 = ring[i];
        const p1 = ring[i + 1];
        const dLon = p1[0] - p0[0];
        const dLat = p1[1] - p0[1];
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dLon), Math.abs(dLat)) / maxStepDeg));
        for (let s = 0; s < steps; s++) {
          const t = s / steps;
          out.push([p0[0] + dLon * t, p0[1] + dLat * t]);
        }
      }
      out.push(ring[ring.length - 1]);
      return out;
    }

    const SUBDIVIDED_CONTINENTS = WORLD_CONTINENTS.map(function (poly) {
      return subdivideRing(poly, 5);
    });

    const pins = [];
    const pinById = new Map();
    const coordByRecordId = new Map();

    function addPin(id, label, lon, lat, kind, basis, entry) {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
      const key = id + '|' + lon.toFixed(3) + '|' + lat.toFixed(3);
      if (pinById.has(key)) return;
      const pin = {
        id: id,
        label: label,
        lon: lon,
        lat: lat,
        kind: kind,
        basis: basis || 'reported',
        entry: entry || null
      };
      pinById.set(key, pin);
      pins.push(pin);
      if (!coordByRecordId.has(id)) {
        coordByRecordId.set(id, { lon: lon, lat: lat, label: label, entry: entry || null });
      }
    }

    let hubCoord = null;
    const metaBbox = isObj(dataset) && isObj(dataset.meta) && isObj(dataset.meta.bbox) ? dataset.meta.bbox : null;
    if (metaBbox &&
      typeof metaBbox.lonMin === 'number' && typeof metaBbox.lonMax === 'number' &&
      typeof metaBbox.latMin === 'number' && typeof metaBbox.latMax === 'number') {
      const hubLon = (metaBbox.lonMin + metaBbox.lonMax) / 2;
      const hubLat = (metaBbox.latMin + metaBbox.latMax) / 2;
      const hubName = (dataset.meta && dataset.meta.jurisdiction) || 'Deployment hub';
      hubCoord = { lon: hubLon, lat: hubLat, label: hubName };
      addPin('__hub__', hubName + ' (hub)', hubLon, hubLat, 'hub', 'documented', null);
    }

    function coordsFromRecord(rec) {
      if (!isObj(rec)) return null;
      if (Array.isArray(rec.coordinates) && rec.coordinates.length >= 2 &&
        typeof rec.coordinates[0] === 'number' && typeof rec.coordinates[1] === 'number' &&
        Number.isFinite(rec.coordinates[0]) && Number.isFinite(rec.coordinates[1])) {
        return { lon: rec.coordinates[0], lat: rec.coordinates[1] };
      }
      if (isObj(rec.coordinates)) {
        const c = rec.coordinates;
        const clon = typeof c.lon === 'number' ? c.lon : (typeof c.longitude === 'number' ? c.longitude : (typeof c.lng === 'number' ? c.lng : null));
        const clat = typeof c.lat === 'number' ? c.lat : (typeof c.latitude === 'number' ? c.latitude : null);
        if (clon !== null && clat !== null && Number.isFinite(clon) && Number.isFinite(clat)) {
          return { lon: clon, lat: clat };
        }
      }
      const lonVal = typeof rec.lon === 'number' ? rec.lon : (typeof rec.longitude === 'number' ? rec.longitude : (typeof rec.lng === 'number' ? rec.lng : null));
      const latVal = typeof rec.lat === 'number' ? rec.lat : (typeof rec.latitude === 'number' ? rec.latitude : null);
      if (lonVal !== null && latVal !== null && Number.isFinite(lonVal) && Number.isFinite(latVal)) {
        return { lon: lonVal, lat: latVal };
      }
      return null;
    }

    function isoCentroid(code) {
      if (typeof code !== 'string') return null;
      const norm = code.trim().toUpperCase();
      const pair = COUNTRY_CENTROIDS[norm];
      if (!pair) return null;
      return { lon: pair[0], lat: pair[1], name: norm, code: norm };
    }

    function collectCountryPoints(rec) {
      const out = [];
      const seenCodes = new Set();
      function pushCode(value) {
        const pt = isoCentroid(value);
        if (pt && !seenCodes.has(pt.code)) {
          seenCodes.add(pt.code);
          out.push(pt);
        }
      }
      function scan(value) {
        if (typeof value === 'string') pushCode(value);
        else if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i++) scan(value[i]);
        } else if (isObj(value)) {
          pushCode(value.id);
          pushCode(value.code);
          pushCode(value.iso2);
          pushCode(value.country);
        }
      }
      if (!isObj(rec)) return out;
      const fields = ['country', 'iso2', 'country_code', 'countryCode', 'seat', 'seat_country', 'headquarters_country', 'location_country', 'headquarters', 'location', 'parties', 'party', 'countries', 'signatories'];
      for (let i = 0; i < fields.length; i++) scan(rec[fields[i]]);
      return out;
    }

    // 1. Places with numeric coordinates
    for (let i = 0; i < idx.entries.length; i++) {
      const entry = idx.entries[i];
      if (entry.kind === 'place') {
        const c = coordsFromRecord(entry.record);
        if (c) addPin(entry.id, entry.title, c.lon, c.lat, 'place', entry.basis || 'documented', entry);
      }
    }

    // 2. Institutions, companies, world-claims, agreements matching COUNTRY_CENTROIDS or place refs
    for (let i = 0; i < idx.entries.length; i++) {
      const entry = idx.entries[i];
      const rec = entry.record;
      if (!isObj(rec)) continue;
      if (entry.kind === 'institution' || entry.kind === 'company' || entry.kind === 'world-claim' || entry.kind === 'agreement') {
        const direct = coordsFromRecord(rec);
        if (direct) {
          addPin(entry.id, entry.title, direct.lon, direct.lat, entry.kind, entry.basis || 'reported', entry);
          continue;
        }
        const iso = collectCountryPoints(rec)[0] || null;
        if (iso) {
          addPin(entry.id, entry.title + ' (' + iso.name + ')', iso.lon, iso.lat, entry.kind, entry.basis || 'reported', entry);
        } else if (typeof rec.headquarters === 'string' && coordByRecordId.has(rec.headquarters)) {
          const hq = coordByRecordId.get(rec.headquarters);
          addPin(entry.id, entry.title, hq.lon, hq.lat, entry.kind, entry.basis || 'reported', entry);
        }
      }
    }

    const arcs = [];
    const seenArcs = new Set();
    function addArc(id, label, fromCoord, toCoord, basis, entry) {
      if (!fromCoord || !toCoord) return;
      if (Math.abs(fromCoord.lon - toCoord.lon) < 0.01 && Math.abs(fromCoord.lat - toCoord.lat) < 0.01) return;
      const key = id + '|' + fromCoord.lon.toFixed(2) + ',' + fromCoord.lat.toFixed(2) + '->' + toCoord.lon.toFixed(2) + ',' + toCoord.lat.toFixed(2);
      if (seenArcs.has(key)) return;
      seenArcs.add(key);
      arcs.push({
        id: id,
        label: label,
        from: fromCoord,
        to: toCoord,
        basis: basis || 'reported',
        entry: entry || null,
        points: greatCircleArc(fromCoord.lon, fromCoord.lat, toCoord.lon, toCoord.lat, 30)
      });
    }

    for (let i = 0; i < idx.entries.length; i++) {
      const entry = idx.entries[i];
      const rec = entry.record;
      if (!isObj(rec)) continue;

      if (entry.kind === 'agreement') {
        const partyPoints = [];
        const direct = coordsFromRecord(rec);
        if (direct) {
          addPin(entry.id, entry.title, direct.lon, direct.lat, entry.kind, entry.basis || 'reported', entry);
          partyPoints.push({ lon: direct.lon, lat: direct.lat, name: entry.title });
        }
        const countryPoints = collectCountryPoints(rec);
        for (let k = 0; k < countryPoints.length; k++) {
          const cp = countryPoints[k];
          addPin('country:' + cp.code, cp.name + ' (' + cp.code + ')', cp.lon, cp.lat, 'country', entry.basis || 'reported', entry);
          partyPoints.push(cp);
        }
        const list = Array.isArray(rec.parties) ? rec.parties : [];
        for (let j2 = 0; j2 < list.length; j2++) {
          const p = list[j2];
          if (typeof p === 'string') {
            const iso = isoCentroid(p);
            if (iso) {
              if (!partyPoints.some(function (pt) { return pt.code === iso.code; })) partyPoints.push(iso);
            } else if (coordByRecordId.has(p)) {
              partyPoints.push(coordByRecordId.get(p));
            }
          } else if (isObj(p) && typeof p.id === 'string' && coordByRecordId.has(p.id)) {
            partyPoints.push(coordByRecordId.get(p.id));
          }
        }
        if (hubCoord && partyPoints.length > 0) {
          for (let j = 0; j < partyPoints.length; j++) {
            addArc(entry.id, entry.title + ' -> ' + (partyPoints[j].name || partyPoints[j].label || ''), hubCoord, partyPoints[j], entry.basis || 'reported', entry);
          }
        } else if (partyPoints.length > 1) {
          for (let j = 0; j < partyPoints.length - 1; j++) {
            addArc(entry.id, entry.title, partyPoints[j], partyPoints[j + 1], entry.basis || 'reported', entry);
          }
        }
      } else if (entry.kind === 'world-claim') {
        const iso = collectCountryPoints(rec)[0] || null;
        const targetCoord = typeof rec.entity === 'string' ? coordByRecordId.get(rec.entity) : null;
        if (iso && (targetCoord || hubCoord)) {
          addPin('country:' + iso.code, iso.name, iso.lon, iso.lat, 'country', entry.basis || 'reported', entry);
          addArc(entry.id, entry.title, targetCoord || hubCoord, iso, entry.basis || 'reported', entry);
        }
      } else if (entry.kind === 'relationship' && typeof rec.from === 'string' && typeof rec.to === 'string') {
        const cFrom = coordByRecordId.get(rec.from) || null;
        const cTo = coordByRecordId.get(rec.to) || null;
        if (cFrom && cTo) {
          addArc(entry.id, entry.title, cFrom, cTo, entry.basis || 'reported', entry);
        } else if (hubCoord && (cFrom || cTo)) {
          addArc(entry.id, entry.title, cFrom || hubCoord, cTo || hubCoord, entry.basis || 'reported', entry);
        }
      }
    }

    let initialLon = 10;
    let initialLat = 28;
    if (metaBbox) {
      initialLon = normaliseLon((metaBbox.lonMin + metaBbox.lonMax) / 2);
      initialLat = clampLat((metaBbox.latMin + metaBbox.latMax) / 2);
    } else if (pins.length > 0) {
      let lonSum = 0;
      let latSum = 0;
      for (let i = 0; i < pins.length; i++) {
        lonSum += pins[i].lon;
        latSum += pins[i].lat;
      }
      initialLon = normaliseLon(lonSum / pins.length);
      initialLat = clampLat(latSum / pins.length);
    }

    const reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const state = {
      centerLon: initialLon,
      centerLat: initialLat,
      zoom: 1,
      basis: '',
      spinning: !reducedMotion,
      selectedKey: null,
      dragging: false,
      dragX: 0,
      dragY: 0,
      dragLon: initialLon,
      dragLat: initialLat,
      spinRaf: 0,
      tweenRaf: 0,
      lastTick: 0
    };

    const W = 720;
    const H = 520;
    const CX = W / 2;
    const CY = H / 2;
    const BASE_R = 220;
    const svgNs = 'http://www.w3.org/2000/svg';

    const svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('class', 'globe-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Interactive 3D orthographic globe');

    const defs = document.createElementNS(svgNs, 'defs');
    const clip = document.createElementNS(svgNs, 'clipPath');
    clip.setAttribute('id', 'globe-sphere-clip');
    const clipCircle = document.createElementNS(svgNs, 'circle');
    clipCircle.setAttribute('cx', String(CX));
    clipCircle.setAttribute('cy', String(CY));
    clipCircle.setAttribute('r', String(BASE_R));
    clip.appendChild(clipCircle);
    defs.appendChild(clip);
    svg.appendChild(defs);

    const sphereBg = document.createElementNS(svgNs, 'circle');
    sphereBg.setAttribute('cx', String(CX));
    sphereBg.setAttribute('cy', String(CY));
    sphereBg.setAttribute('r', String(BASE_R));
    sphereBg.setAttribute('fill', 'var(--surface-sunken, #f3f1ed)');
    sphereBg.setAttribute('stroke', 'var(--border-strong, #a8a29e)');
    sphereBg.setAttribute('stroke-width', '1.6');
    svg.appendChild(sphereBg);

    const clippedLayer = document.createElementNS(svgNs, 'g');
    clippedLayer.setAttribute('clip-path', 'url(#globe-sphere-clip)');
    svg.appendChild(clippedLayer);

    const graticuleG = document.createElementNS(svgNs, 'g');
    const landG = document.createElementNS(svgNs, 'g');
    const arcsG = document.createElementNS(svgNs, 'g');
    const pinsG = document.createElementNS(svgNs, 'g');
    clippedLayer.appendChild(graticuleG);
    clippedLayer.appendChild(landG);
    clippedLayer.appendChild(arcsG);
    svg.appendChild(pinsG);

    const tooltipEl = document.createElement('div');
    tooltipEl.className = 'globe-tooltip';
    tooltipEl.textContent = pins.length > 0
      ? 'Drag to rotate the globe, scroll to zoom, or click any pin or arc to inspect its record.'
      : 'Drag to rotate the globe or scroll to zoom.';

    stageEl.innerHTML = '';
    stageEl.appendChild(svg);
    stageEl.appendChild(tooltipEl);
    if (pins.length === 0 && arcs.length === 0) {
      const note = document.createElement('div');
      note.className = 'globe-empty-note';
      note.textContent = 'No geographic coordinates or country codes are attached to records in this deployment. Add place records with coordinates or country/iso2 fields on institutions, companies, agreements, or world-claims to populate pins and great-circle arcs.';
      stageEl.appendChild(note);
    }

    function basisColor(basis) {
      if (basis === 'documented') return 'var(--basis-documented, #15803d)';
      if (basis === 'reported') return 'var(--basis-reported, #4d7c0f)';
      if (basis === 'inferred') return 'var(--basis-inferred, #b45309)';
      return 'var(--basis-unsubstantiated, #b91c1c)';
    }

    function basisDash(basis) {
      if (basis === 'documented') return '';
      if (basis === 'reported') return '6 4';
      if (basis === 'inferred') return '2 4';
      return '1 4';
    }

    function filteredPins() {
      if (!state.basis) return pins;
      return pins.filter(function (p) { return p.basis === state.basis; });
    }

    function filteredArcs() {
      if (!state.basis) return arcs;
      return arcs.filter(function (a) { return a.basis === state.basis; });
    }

    function syncSpinButton() {
      if (!spinBtn) return;
      spinBtn.textContent = state.spinning ? 'Pause spin' : 'Auto-spin';
      spinBtn.setAttribute('aria-pressed', state.spinning ? 'true' : 'false');
    }

    function renderSidebar(visiblePins, visibleArcs) {
      if (!sidebarEl) return;
      if (visiblePins.length === 0 && visibleArcs.length === 0) {
        sidebarEl.innerHTML = '<div class="empty-state">No plotted locations or arcs match the active basis filter. Add place records with coordinates (lat/lon or a coordinates pair) or country/ISO2 codes (country, iso2, or seat) on institutions, companies, agreements, or world-claims to populate pins and great-circle arcs.</div>';
        return;
      }
      const frag = document.createDocumentFragment();
      const head = document.createElement('p');
      head.className = 'eyebrow';
      head.style.margin = '0 0 0.25rem';
      head.textContent = visiblePins.length + ' locations, ' + visibleArcs.length + ' arcs';
      frag.appendChild(head);

      for (let i = 0; i < visiblePins.length; i++) {
        const pin = visiblePins[i];
        const key = 'pin:' + pin.id + ':' + i;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'globe-side-item' + (state.selectedKey === key ? ' active' : '');
        btn.innerHTML =
          '<span class="mono" style="font-size:0.74rem;color:var(--muted);">' +
            esc(pin.kind) + ' &middot; ' + esc(pin.lat.toFixed(1) + ', ' + pin.lon.toFixed(1)) +
          '</span>' +
          '<strong>' + esc(pin.label) + '</strong>' +
          '<span class="badge badge-basis-' + esc(pin.basis) + '" style="align-self:flex-start;">' + esc(pin.basis) + '</span>';
        btn.addEventListener('click', function () {
          state.selectedKey = key;
          focusLocation(pin.lon, pin.lat);
          if (pin.entry) inspector.open(pin.entry);
          renderSidebar(filteredPins(), filteredArcs());
        });
        frag.appendChild(btn);
      }

      for (let i = 0; i < visibleArcs.length; i++) {
        const arcItem = visibleArcs[i];
        const key = 'arc:' + arcItem.id + ':' + i;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'globe-side-item' + (state.selectedKey === key ? ' active' : '');
        const mid = arcItem.points[Math.floor(arcItem.points.length / 2)] || [arcItem.to.lon, arcItem.to.lat];
        btn.innerHTML =
          '<span class="mono" style="font-size:0.74rem;color:var(--muted);">arc &middot; ' + esc(arcItem.basis) + '</span>' +
          '<strong>' + esc(arcItem.label) + '</strong>';
        btn.addEventListener('click', function () {
          state.selectedKey = key;
          focusLocation(mid[0], mid[1]);
          if (arcItem.entry) inspector.open(arcItem.entry);
          renderSidebar(filteredPins(), filteredArcs());
        });
        frag.appendChild(btn);
      }

      sidebarEl.innerHTML = '';
      sidebarEl.appendChild(frag);
    }

    function renderScene() {
      const R = BASE_R * state.zoom;
      clipCircle.setAttribute('r', R.toFixed(1));
      sphereBg.setAttribute('r', R.toFixed(1));

      // Graticule lines every 30 deg
      let gratD = '';
      for (let lon = -150; lon <= 180; lon += 30) {
        let open = false;
        for (let lat = -80; lat <= 80; lat += 6) {
          const p = projectOrtho(lon, lat, state.centerLon, state.centerLat, R, CX, CY);
          if (p.visible) {
            gratD += (open ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1);
            open = true;
          } else {
            open = false;
          }
        }
      }
      for (let lat = -60; lat <= 60; lat += 30) {
        let open = false;
        for (let lon = -180; lon <= 180; lon += 6) {
          const p = projectOrtho(lon, lat, state.centerLon, state.centerLat, R, CX, CY);
          if (p.visible) {
            gratD += (open ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1);
            open = true;
          } else {
            open = false;
          }
        }
      }
      graticuleG.innerHTML = gratD
        ? '<path d="' + gratD + '" fill="none" stroke="var(--border-subtle, rgba(0,0,0,0.08))" stroke-width="0.9"></path>'
        : '';

      // Continents
      let landHtml = '';
      for (let c = 0; c < SUBDIVIDED_CONTINENTS.length; c++) {
        const ring = SUBDIVIDED_CONTINENTS[c];
        let anyVisible = false;
        const pts = [];
        for (let i = 0; i < ring.length; i++) {
          const pr = projectOrtho(ring[i][0], ring[i][1], state.centerLon, state.centerLat, R, CX, CY);
          if (pr.visible) {
            anyVisible = true;
            pts.push([pr.x, pr.y]);
          } else {
            const dx = pr.x - CX;
            const dy = pr.y - CY;
            const d = Math.hypot(dx, dy);
            if (d > 1e-3) {
              pts.push([CX + (dx / d) * R, CY + (dy / d) * R]);
            }
          }
        }
        if (!anyVisible || pts.length < 3) continue;
        let dStr = 'M' + pts[0][0].toFixed(1) + ',' + pts[0][1].toFixed(1);
        for (let i = 1; i < pts.length; i++) {
          dStr += 'L' + pts[i][0].toFixed(1) + ',' + pts[i][1].toFixed(1);
        }
        dStr += 'Z';
        landHtml += '<path d="' + dStr + '" fill="var(--card, #ffffff)" fill-opacity="0.72" stroke="var(--border-strong, #a8a29e)" stroke-width="1"></path>';
      }
      landG.innerHTML = landHtml;

      // Great-circle arcs
      const visibleArcs = filteredArcs();
      arcsG.innerHTML = '';
      for (let i = 0; i < visibleArcs.length; i++) {
        const arcObj = visibleArcs[i];
        let dStr = '';
        let open = false;
        for (let k = 0; k < arcObj.points.length; k++) {
          const p = projectOrtho(arcObj.points[k][0], arcObj.points[k][1], state.centerLon, state.centerLat, R, CX, CY);
          if (p.visible) {
            dStr += (open ? 'L' : 'M') + p.x.toFixed(1) + ',' + p.y.toFixed(1);
            open = true;
          } else {
            open = false;
          }
        }
        if (!dStr) continue;
        const path = document.createElementNS(svgNs, 'path');
        path.setAttribute('d', dStr);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', basisColor(arcObj.basis));
        path.setAttribute('stroke-width', arcObj.basis === 'unsubstantiated' ? '1.6' : '2.2');
        path.setAttribute('stroke-opacity', arcObj.basis === 'unsubstantiated' ? '0.45' : '0.85');
        const dash = basisDash(arcObj.basis);
        if (dash) path.setAttribute('stroke-dasharray', dash);
        path.style.cursor = 'pointer';
        const titleEl = document.createElementNS(svgNs, 'title');
        titleEl.textContent = arcObj.label + ' [' + arcObj.basis + ']';
        path.appendChild(titleEl);
        path.addEventListener('mouseenter', function () {
          tooltipEl.textContent = arcObj.label + ' [' + arcObj.basis + ']';
        });
        path.addEventListener('click', function () {
          if (arcObj.entry) inspector.open(arcObj.entry);
        });
        arcsG.appendChild(path);
      }

      // Pins
      const visiblePins = filteredPins();
      pinsG.innerHTML = '';
      for (let i = 0; i < visiblePins.length; i++) {
        const pin = visiblePins[i];
        const pr = projectOrtho(pin.lon, pin.lat, state.centerLon, state.centerLat, R, CX, CY);
        if (!pr.visible) continue;
        const g = document.createElementNS(svgNs, 'g');
        g.setAttribute('class', 'globe-pin');
        g.setAttribute('transform', 'translate(' + pr.x.toFixed(1) + ',' + pr.y.toFixed(1) + ')');
        g.style.cursor = 'pointer';

        const dot = document.createElementNS(svgNs, 'circle');
        dot.setAttribute('r', pin.kind === 'hub' ? '6.5' : '5');
        dot.setAttribute('fill', pin.kind === 'hub' ? 'var(--accent, #1d4ed8)' : basisColor(pin.basis));
        dot.setAttribute('stroke', 'var(--bg, #faf9f6)');
        dot.setAttribute('stroke-width', '1.8');
        g.appendChild(dot);

        const lbl = document.createElementNS(svgNs, 'text');
        lbl.setAttribute('x', '8');
        lbl.setAttribute('y', '4');
        lbl.setAttribute('font-size', '11');
        lbl.setAttribute('font-family', 'var(--sans, system-ui, sans-serif)');
        lbl.setAttribute('fill', 'var(--ink, #1c1917)');
        lbl.setAttribute('paint-order', 'stroke');
        lbl.setAttribute('stroke', 'var(--bg, #faf9f6)');
        lbl.setAttribute('stroke-width', '3');
        lbl.textContent = pin.label.length > 24 ? pin.label.slice(0, 22) + '..' : pin.label;
        g.appendChild(lbl);

        const titleEl = document.createElementNS(svgNs, 'title');
        titleEl.textContent = pin.label + ' (' + pin.lat.toFixed(2) + ', ' + pin.lon.toFixed(2) + ') [' + pin.basis + ']';
        g.appendChild(titleEl);

        g.addEventListener('mouseenter', function () {
          tooltipEl.textContent = pin.label + ' (' + pin.kind + ', ' + pin.lat.toFixed(2) + ', ' + pin.lon.toFixed(2) + ') [' + pin.basis + ']';
        });
        g.addEventListener('click', function (ev) {
          ev.stopPropagation();
          focusLocation(pin.lon, pin.lat);
          if (pin.entry) inspector.open(pin.entry);
        });
        pinsG.appendChild(g);
      }

      if (statusEl) {
        statusEl.textContent = visiblePins.length + ' locations, ' + visibleArcs.length + ' arcs';
      }
    }

    function stopSpin() {
      state.spinning = false;
      if (state.spinRaf) {
        cancelAnimationFrame(state.spinRaf);
        state.spinRaf = 0;
      }
      syncSpinButton();
    }

    function startSpin() {
      if (state.spinRaf) cancelAnimationFrame(state.spinRaf);
      state.spinning = true;
      state.lastTick = performance.now();
      syncSpinButton();
      function frame(now) {
        if (!state.spinning) return;
        const dt = Math.min(0.1, (now - state.lastTick) / 1000);
        state.lastTick = now;
        state.centerLon = ((state.centerLon + dt * 10 + 540) % 360) - 180;
        renderScene();
        state.spinRaf = requestAnimationFrame(frame);
      }
      state.spinRaf = requestAnimationFrame(frame);
    }

    function focusLocation(targetLon, targetLat) {
      stopSpin();
      if (state.tweenRaf) cancelAnimationFrame(state.tweenRaf);
      const startLon = state.centerLon;
      const startLat = state.centerLat;
      const clampedTargetLat = Math.max(-78, Math.min(78, targetLat));
      let dLon = ((targetLon - startLon + 540) % 360) - 180;
      const dLat = clampedTargetLat - startLat;
      const t0 = performance.now();
      const duration = 420;
      function step(now) {
        const p = Math.min(1, (now - t0) / duration);
        const ease = 1 - Math.pow(1 - p, 3);
        state.centerLon = ((startLon + dLon * ease + 540) % 360) - 180;
        state.centerLat = Math.max(-78, Math.min(78, startLat + dLat * ease));
        renderScene();
        if (p < 1) state.tweenRaf = requestAnimationFrame(step);
        else state.tweenRaf = 0;
      }
      state.tweenRaf = requestAnimationFrame(step);
    }

    svg.addEventListener('pointerdown', function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest('.globe-pin')) return;
      stopSpin();
      state.dragging = true;
      state.dragX = ev.clientX;
      state.dragY = ev.clientY;
      state.dragLon = state.centerLon;
      state.dragLat = state.centerLat;
    });
    window.addEventListener('pointermove', function (ev) {
      if (!state.dragging) return;
      const rect = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
      const scalePx = rect && rect.width ? rect.width / W : 1;
      const radiusPx = BASE_R * state.zoom * scalePx;
      const next = applyGlobeDrag(state.dragLon, state.dragLat, ev.clientX - state.dragX, ev.clientY - state.dragY, radiusPx);
      state.centerLon = next.lon;
      state.centerLat = next.lat;
      renderScene();
    });
    window.addEventListener('pointerup', function () {
      state.dragging = false;
    });
    svg.addEventListener('wheel', function (ev) {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.1 : 1 / 1.1;
      state.zoom = Math.max(0.65, Math.min(3.5, state.zoom * factor));
      renderScene();
    }, { passive: false });

    if (spinBtn) {
      spinBtn.addEventListener('click', function () {
        if (state.spinning) stopSpin();
        else startSpin();
      });
    }

    document.querySelectorAll('[data-globe-zoom]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const action = btn.getAttribute('data-globe-zoom');
        if (action === 'in') state.zoom = Math.min(3.5, state.zoom * 1.25);
        else if (action === 'out') state.zoom = Math.max(0.65, state.zoom / 1.25);
        else {
          state.zoom = 1;
          focusLocation(initialLon, initialLat);
          return;
        }
        renderScene();
      });
    });

    document.querySelectorAll('[data-globe-basis]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.basis = btn.getAttribute('data-globe-basis') || '';
        document.querySelectorAll('[data-globe-basis]').forEach(function (b) {
          const active = (b.getAttribute('data-globe-basis') || '') === state.basis;
          b.classList.toggle('active', active);
          b.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        renderScene();
        renderSidebar(filteredPins(), filteredArcs());
      });
    });

    syncSpinButton();
    renderScene();
    renderSidebar(filteredPins(), filteredArcs());
    if (state.spinning) startSpin();
  }

  function initRankings(idx, inspector, dataset) {
    const stageEl = document.getElementById('rankings-stage');
    const statusEl = document.getElementById('rankings-status');
    const floorEl = document.getElementById('rankings-basis-floor');
    const toggleBtn = document.getElementById('rankings-weights-toggle');
    const resetBtn = document.getElementById('rankings-weights-reset');
    const weightsPanel = document.getElementById('rankings-weights');
    if (!stageEl) return;

    const INDEX_KEYS = ['authority', 'proximity', 'survival', 'brokerage', 'reach', 'influence'];
    const BASIS_RANK = { unsubstantiated: 0, inferred: 1, reported: 2, documented: 3 };
    const DEFAULT_DISCOUNT = { documented: 1, reported: 0.65, inferred: 0.35, unsubstantiated: 0.1 };
    const metaIndexWeights = isObj(dataset) && isObj(dataset.meta) && isObj(dataset.meta.indexWeights) ? dataset.meta.indexWeights : null;
    const metaDiscount = metaIndexWeights && isObj(metaIndexWeights.discount)
      ? metaIndexWeights.discount
      : (metaIndexWeights && (typeof metaIndexWeights.documented === 'number' || typeof metaIndexWeights.reported === 'number') ? metaIndexWeights : null);
    const BASIS_WEIGHTS = {};
    for (let bk = 0; bk < BASIS_ORDER.length; bk++) {
      const bkey = BASIS_ORDER[bk];
      BASIS_WEIGHTS[bkey] = metaDiscount && typeof metaDiscount[bkey] === 'number' && Number.isFinite(metaDiscount[bkey]) ? metaDiscount[bkey] : DEFAULT_DISCOUNT[bkey];
    }

    function basisWeight(basis) {
      if (!basis) return 1;
      const w = BASIS_WEIGHTS[basis];
      return typeof w === 'number' && Number.isFinite(w) ? w : 1;
    }

    function meetsFloor(basis, floor) {
      const r = BASIS_RANK[basis || 'reported'];
      const f = BASIS_RANK[floor || 'unsubstantiated'];
      return (r != null ? r : 2) >= (f != null ? f : 0);
    }

    const entities = idx.entries.filter(function (entry) {
      return entry.kind === 'person' || entry.kind === 'institution' || entry.kind === 'company';
    });

    if (entities.length === 0) {
      stageEl.innerHTML = '<div class="empty-state">No person, institution, or company records are present in this dataset.</div>';
      if (statusEl) statusEl.textContent = '0 entities';
      return;
    }

    const state = {
      kind: '',
      basisFloor: 'unsubstantiated',
      sortKey: 'composite',
      sortDir: 'desc',
      weights: {
        authority: 1.0,
        proximity: 1.0,
        survival: 1.0,
        brokerage: 1.0,
        reach: 1.0,
        influence: 1.0
      }
    };

    function rankAsString(value) {
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
    }
    function rankRound2(value) {
      return Math.round(value * 100) / 100;
    }
    function rankLayersOf(rec) {
      const out = [];
      function push(value) {
        if (typeof value === 'string' && value.trim().length > 0 && out.indexOf(value) === -1) out.push(value);
      }
      if (isObj(rec)) {
        if (Array.isArray(rec.layers)) {
          for (let i = 0; i < rec.layers.length; i++) push(rec.layers[i]);
        }
        push(rec.layer);
        if (Array.isArray(rec.analytical_layers)) {
          for (let i = 0; i < rec.analytical_layers.length; i++) push(rec.analytical_layers[i]);
        }
      }
      return out;
    }
    function rankRefsFrom(rec, fields) {
      const out = [];
      function pushId(value) {
        const trimmed = typeof value === 'string' ? value.trim() : '';
        if (trimmed && out.indexOf(trimmed) === -1) out.push(trimmed);
      }
      if (!isObj(rec)) return out;
      for (let f = 0; f < fields.length; f++) {
        const value = rec[fields[f]];
        if (typeof value === 'string') pushId(value);
        else if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (typeof item === 'string') pushId(item);
            else if (isObj(item)) pushId(rankAsString(item.id) || '');
          }
        }
      }
      return out;
    }
    function rankDateMs(value) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        return value < 100000 ? Date.UTC(value, 0, 1) : value;
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed || trimmed === 'ongoing' || trimmed === 'present' || trimmed === 'null') return undefined;
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) ? parsed : undefined;
      }
      return undefined;
    }
    function rankCollectDates(rec) {
      const out = [];
      function push(value) {
        const ms = rankDateMs(value);
        if (ms !== undefined) out.push(ms);
      }
      if (!isObj(rec)) return out;
      if (isObj(rec.interval)) {
        const interval = rec.interval;
        push(interval.startEarliest);
        push(interval.startLatest);
        push(interval.endEarliest);
        push(interval.endLatest);
        push(interval.lastObserved);
        push(interval.start);
        push(interval.end);
        if (isObj(interval.raw)) {
          push(interval.raw.start);
          push(interval.raw.end);
        }
      }
      push(rec.start);
      push(rec.end);
      push(rec.date);
      push(rec.signed);
      push(rec.in_force);
      push(rec.inForce);
      if (isObj(rec.active)) {
        push(rec.active.start);
        push(rec.active.end);
      }
      return out;
    }

    function computeRows() {
      const PLURALS = { person: 'people', institution: 'institutions', company: 'companies', position: 'positions', relationship: 'relationships', event: 'events', contract: 'contracts', agreement: 'agreements', role: 'roles' };
      function collectList(kind) {
        const keys = [kind, PLURALS[kind] || kind + 's'];
        for (let k = 0; k < keys.length; k++) {
          const list = isObj(dataset) ? dataset[keys[k]] : null;
          if (Array.isArray(list)) return list.filter(isObj);
        }
        return [];
      }
      function weightOf(rec) {
        const basis = isObj(rec) ? rankAsString(rec.basis) : undefined;
        if (basis === undefined) return 1;
        const w = BASIS_WEIGHTS[basis];
        return typeof w === 'number' && Number.isFinite(w) ? w : 1;
      }
      function sumWeights(recs) {
        let total = 0;
        for (let i = 0; i < recs.length; i++) total += weightOf(recs[i]);
        return total;
      }

      const entityById = new Map();
      for (let i = 0; i < entities.length; i++) {
        const e = entities[i];
        if (!entityById.has(e.id)) entityById.set(e.id, e);
      }
      const scoredEntities = Array.from(entityById.values());

      const layerById = new Map();
      const layerKinds = ['person', 'institution', 'company'];
      for (let k = 0; k < layerKinds.length; k++) {
        const list = collectList(layerKinds[k]);
        for (let i = 0; i < list.length; i++) {
          const id = rankAsString(list[i].id);
          if (!id) continue;
          const merged = layerById.get(id) || [];
          const layers = rankLayersOf(list[i]);
          for (let j = 0; j < layers.length; j++) {
            if (merged.indexOf(layers[j]) === -1) merged.push(layers[j]);
          }
          layerById.set(id, merged);
        }
      }

      const roleByIdLocal = new Map();
      const roleList = collectList('role');
      for (let i = 0; i < roleList.length; i++) {
        const id = rankAsString(roleList[i].id);
        if (id && !roleByIdLocal.has(id)) roleByIdLocal.set(id, roleList[i]);
      }

      function newAcc() {
        return { heldPositions: [], housedPositions: [], housedRoles: [], relationships: [], events: [], contracts: [], agreements: [], counterparties: new Set(), dates: [] };
      }
      const accs = new Map();
      for (let i = 0; i < scoredEntities.length; i++) accs.set(scoredEntities[i].id, newAcc());
      function accOf(id) { return accs.get(id); }
      function link(fromId, toId) {
        if (fromId === toId) return;
        const acc = accOf(fromId);
        if (acc) acc.counterparties.add(toId);
      }

      const positions = collectList('position');
      for (let i = 0; i < positions.length; i++) {
        const pos = positions[i];
        const holder = rankAsString(pos.holder) || rankAsString(pos.entity) || rankAsString(pos.person);
        const roleId = rankAsString(pos.role);
        const roleRec = roleId ? roleByIdLocal.get(roleId) : undefined;
        const institution = rankAsString(pos.institution) || (roleRec ? rankAsString(roleRec.institution) : undefined);
        const dates = rankCollectDates(pos);
        if (holder) {
          const acc = accOf(holder);
          if (acc) {
            acc.heldPositions.push(pos);
            for (let d = 0; d < dates.length; d++) acc.dates.push(dates[d]);
            if (institution) link(holder, institution);
          }
        }
        if (institution) {
          const acc = accOf(institution);
          if (acc) {
            if (holder !== institution) acc.housedPositions.push(pos);
            for (let d = 0; d < dates.length; d++) acc.dates.push(dates[d]);
            if (holder) link(institution, holder);
          }
        }
      }

      for (let i = 0; i < roleList.length; i++) {
        const institution = rankAsString(roleList[i].institution);
        if (institution) {
          const acc = accOf(institution);
          if (acc) acc.housedRoles.push(roleList[i]);
        }
      }

      const relationships = collectList('relationship');
      for (let i = 0; i < relationships.length; i++) {
        const rel = relationships[i];
        const endpoints = rankRefsFrom(rel, ['from', 'to', 'actors', 'participants']);
        const dates = rankCollectDates(rel);
        for (let a = 0; a < endpoints.length; a++) {
          const acc = accOf(endpoints[a]);
          if (!acc) continue;
          acc.relationships.push(rel);
          for (let d = 0; d < dates.length; d++) acc.dates.push(dates[d]);
          for (let b = 0; b < endpoints.length; b++) link(endpoints[a], endpoints[b]);
        }
      }

      const eventsList = collectList('event');
      for (let i = 0; i < eventsList.length; i++) {
        const ev = eventsList[i];
        const involved = rankRefsFrom(ev, ['actors', 'institutions', 'participants', 'attendees', 'entities']);
        const dates = rankCollectDates(ev);
        for (let a = 0; a < involved.length; a++) {
          const acc = accOf(involved[a]);
          if (!acc) continue;
          acc.events.push(ev);
          for (let d = 0; d < dates.length; d++) acc.dates.push(dates[d]);
          for (let b = 0; b < involved.length; b++) link(involved[a], involved[b]);
        }
      }

      const contracts = collectList('contract');
      for (let i = 0; i < contracts.length; i++) {
        const involved = rankRefsFrom(contracts[i], ['institution', 'winner', 'holder', 'company', 'parties', 'entity', 'actors']);
        for (let a = 0; a < involved.length; a++) {
          const acc = accOf(involved[a]);
          if (acc) acc.contracts.push(contracts[i]);
        }
      }

      const agreements = collectList('agreement');
      for (let i = 0; i < agreements.length; i++) {
        const involved = rankRefsFrom(agreements[i], ['parties', 'institution', 'institutions', 'entity', 'actors']);
        for (let a = 0; a < involved.length; a++) {
          const acc = accOf(involved[a]);
          if (acc) acc.agreements.push(agreements[i]);
        }
      }

      const yearMs = 365.25 * 86400000;
      const rowsRaw = [];
      for (let i = 0; i < scoredEntities.length; i++) {
        const entry = scoredEntities[i];
        const acc = accOf(entry.id) || newAcc();
        const housedWeight = acc.housedRoles.length > 0 ? sumWeights(acc.housedRoles) : sumWeights(acc.housedPositions);
        const authority = entry.kind === 'person' ? sumWeights(acc.heldPositions) : sumWeights(acc.heldPositions) + housedWeight;
        const proximity = sumWeights(acc.relationships);
        const influence = sumWeights(acc.heldPositions) + sumWeights(acc.housedPositions) + proximity + sumWeights(acc.events) + sumWeights(acc.contracts) + sumWeights(acc.agreements);
        let survival = 0;
        if (acc.dates.length > 0) {
          let mn = acc.dates[0];
          let mx = acc.dates[0];
          for (let d = 1; d < acc.dates.length; d++) {
            if (acc.dates[d] < mn) mn = acc.dates[d];
            if (acc.dates[d] > mx) mx = acc.dates[d];
          }
          survival = Math.round(((mx - mn) / yearMs) * 10) / 10;
        }
        const layerSet = new Set(rankLayersOf(entry.record));
        acc.counterparties.forEach(function (counterparty) {
          const layers = layerById.get(counterparty) || [];
          for (let j = 0; j < layers.length; j++) layerSet.add(layers[j]);
        });
        const counts = {
          positionsHeld: acc.heldPositions.length,
          positionsHoused: acc.housedPositions.length,
          rolesHoused: acc.housedRoles.length,
          relationships: acc.relationships.length,
          events: acc.events.length,
          contracts: acc.contracts.length,
          agreements: acc.agreements.length,
          total: acc.heldPositions.length + acc.housedPositions.length + acc.housedRoles.length + acc.relationships.length + acc.events.length + acc.contracts.length + acc.agreements.length
        };
        rowsRaw.push({
          entry: entry,
          raw: {
            authority: rankRound2(authority),
            proximity: rankRound2(proximity),
            survival: survival,
            brokerage: layerSet.size,
            reach: acc.counterparties.size,
            influence: rankRound2(influence)
          },
          counts: counts
        });
      }

      const maxCol = {};
      for (let k = 0; k < INDEX_KEYS.length; k++) {
        const key = INDEX_KEYS[k];
        let mx = 0;
        for (let i = 0; i < rowsRaw.length; i++) {
          if (rowsRaw[i].raw[key] > mx) mx = rowsRaw[i].raw[key];
        }
        maxCol[key] = mx;
      }

      return rowsRaw.map(function (item) {
        const norm = {};
        for (let k = 0; k < INDEX_KEYS.length; k++) {
          const key = INDEX_KEYS[k];
          const mx = maxCol[key];
          norm[key] = mx > 0 ? Math.max(0, Math.min(100, (item.raw[key] / mx) * 100)) : 0;
        }
        return { entry: item.entry, raw: item.raw, norm: norm, counts: item.counts };
      });
    }

    function compositeOf(norm) {
      let sumW = 0;
      let acc = 0;
      for (let i = 0; i < INDEX_KEYS.length; i++) {
        const key = INDEX_KEYS[i];
        const w = state.weights[key] || 0;
        sumW += w;
        acc += w * (norm[key] || 0);
      }
      return sumW > 0 ? acc / sumW : 0;
    }

    function render() {
      document.querySelectorAll('[data-rankings-kind]').forEach(function (btn) {
        const active = (btn.getAttribute('data-rankings-kind') || '') === state.kind;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });

      const baseRows = computeRows();
      const filtered = baseRows.filter(function (row) {
        if (state.kind && row.entry.kind !== state.kind) return false;
        if (!meetsFloor(row.entry.basis || 'reported', state.basisFloor)) return false;
        return true;
      }).map(function (row) {
        return {
          entry: row.entry,
          raw: row.raw,
          norm: row.norm,
          composite: compositeOf(row.norm),
          counts: row.counts
        };
      });

      filtered.sort(function (a, b) {
        const va = state.sortKey === 'composite' ? a.composite : a.norm[state.sortKey];
        const vb = state.sortKey === 'composite' ? b.composite : b.norm[state.sortKey];
        if (vb !== va) return state.sortDir === 'desc' ? vb - va : va - vb;
        return a.entry.title < b.entry.title ? -1 : a.entry.title > b.entry.title ? 1 : 0;
      });

      if (statusEl) {
        statusEl.textContent = filtered.length + ' of ' + entities.length + ' entities';
      }

      if (filtered.length === 0) {
        stageEl.innerHTML = '<div class="empty-state">No entities match the selected kind and basis floor.</div>';
        return;
      }

      const table = document.createElement('table');
      table.className = 'rankings-table';
      const cols = [
        { key: 'composite', label: 'Composite' },
        { key: 'authority', label: 'Authority' },
        { key: 'proximity', label: 'Proximity' },
        { key: 'survival', label: 'Survival' },
        { key: 'brokerage', label: 'Brokerage' },
        { key: 'reach', label: 'Reach' },
        { key: 'influence', label: 'Influence' }
      ];

      const thead = document.createElement('thead');
      const hr = document.createElement('tr');
      hr.innerHTML = '<th>#</th><th>Entity</th><th>Basis</th>';
      for (let c = 0; c < cols.length; c++) {
        const col = cols[c];
        const th = document.createElement('th');
        const btn = document.createElement('button');
        btn.type = 'button';
        const isActive = state.sortKey === col.key;
        btn.className = 'rankings-sort-btn' + (isActive ? ' active' : '');
        btn.textContent = col.label + (isActive ? (state.sortDir === 'desc' ? ' v' : ' ^') : '');
        btn.addEventListener('click', function () {
          if (state.sortKey === col.key) {
            state.sortDir = state.sortDir === 'desc' ? 'asc' : 'desc';
          } else {
            state.sortKey = col.key;
            state.sortDir = 'desc';
          }
          render();
        });
        th.appendChild(btn);
        hr.appendChild(th);
      }
      thead.appendChild(hr);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (let i = 0; i < filtered.length; i++) {
        const row = filtered[i];
        const tr = document.createElement('tr');
        tr.className = 'rankings-row';
        tr.tabIndex = 0;
        const basis = row.entry.basis || 'reported';
        const scoreCells = cols.map(function (col) {
          const val = col.key === 'composite' ? row.composite : row.norm[col.key];
          const pct = Math.max(0, Math.min(100, val));
          return '<td>' +
            '<span class="mono">' + val.toFixed(1) + '</span>' +
            '<div class="rankings-bar-track"><div class="rankings-bar-fill" style="width:' + pct.toFixed(1) + '%"></div></div>' +
          '</td>';
        }).join('');

        tr.innerHTML =
          '<td class="mono">' + (i + 1) + '</td>' +
          '<td><strong>' + esc(row.entry.title) + '</strong><br><span class="mono" style="font-size:0.76rem;color:var(--muted);">' + esc(row.entry.kind) + ' &middot; ' + esc(row.entry.id) + '</span></td>' +
          '<td><span class="badge badge-basis-' + esc(basis) + '">' + esc(basis) + '</span></td>' +
          scoreCells;
        tr.addEventListener('click', function () {
          inspector.open(row.entry, { rankings: { counts: row.counts, raw: row.raw, norm: row.norm, composite: row.composite } });
        });
        tr.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            inspector.open(row.entry, { rankings: { counts: row.counts, raw: row.raw, norm: row.norm, composite: row.composite } });
          }
        });
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);

      stageEl.innerHTML = '';
      stageEl.appendChild(table);
    }

    document.querySelectorAll('[data-rankings-kind]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.kind = btn.getAttribute('data-rankings-kind') || '';
        render();
      });
    });

    if (floorEl) {
      floorEl.addEventListener('change', function () {
        state.basisFloor = floorEl.value || 'unsubstantiated';
        render();
      });
    }

    if (toggleBtn && weightsPanel) {
      toggleBtn.addEventListener('click', function () {
        const nextHidden = !weightsPanel.hidden;
        weightsPanel.hidden = nextHidden;
        toggleBtn.setAttribute('aria-expanded', nextHidden ? 'false' : 'true');
      });
    }

    document.querySelectorAll('[data-weight-key]').forEach(function (slider) {
      slider.addEventListener('input', function () {
        const key = slider.getAttribute('data-weight-key');
        const val = Number(slider.value);
        if (key && Number.isFinite(val)) {
          state.weights[key] = val;
          const readout = document.querySelector('[data-weight-readout="' + key + '"]');
          if (readout) readout.textContent = val.toFixed(1);
          render();
        }
      });
    });

    if (resetBtn) {
      resetBtn.addEventListener('click', function () {
        document.querySelectorAll('[data-weight-key]').forEach(function (slider) {
          const key = slider.getAttribute('data-weight-key');
          slider.value = '1.0';
          if (key) state.weights[key] = 1.0;
          const readout = document.querySelector('[data-weight-readout="' + key + '"]');
          if (readout) readout.textContent = '1.0';
        });
        render();
      });
    }

    render();
  }

  async function boot() {
    initThemeToggle();
    const page = document.body.getAttribute('data-page') || '';
    const root = document.body.getAttribute('data-root') || '';

    let cachedContextPromise = null;
    function loadContext() {
      if (!cachedContextPromise) {
        cachedContextPromise = fetch(root + 'dataset.json').then(function (resp) {
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          return resp.json();
        }).then(function (dataset) {
          const idx = indexDataset(dataset);
          const inspector = createInspector(root, idx);
          palette.setContext(idx, inspector);
          return { dataset: dataset, idx: idx, inspector: inspector };
        });
      }
      return cachedContextPromise;
    }

    const palette = initSearchPalette(null, null);
    const triggerEl = document.getElementById('palette-trigger');
    if (triggerEl) {
      triggerEl.addEventListener('click', function () {
        loadContext().catch(function () {});
      });
    }
    document.addEventListener('keydown', function (ev) {
      const k = ev.key ? ev.key.toLowerCase() : '';
      if (((ev.metaKey || ev.ctrlKey) && k === 'k') || ev.key === '/') {
        loadContext().catch(function () {});
      }
    });

    if (page !== 'explore' && page !== 'events' && page !== 'timeline' && page !== 'network' && page !== 'globe' && page !== 'rankings') {
      return;
    }

    try {
      const ctx = await loadContext();
      if (page === 'explore') initExplore(ctx.idx, ctx.inspector);
      else if (page === 'events') initEvents(ctx.idx, ctx.inspector, ctx.dataset);
      else if (page === 'timeline') initTimeline(ctx.idx, ctx.inspector);
      else if (page === 'network') initNetwork(ctx.idx, ctx.inspector, ctx.dataset);
      else if (page === 'globe') initGlobe(ctx.idx, ctx.inspector, ctx.dataset);
      else if (page === 'rankings') initRankings(ctx.idx, ctx.inspector, ctx.dataset);
    } catch (err) {
      const msg = 'Failed to load dataset.json: ' + esc(err && err.message ? err.message : err);
      const target =
        document.getElementById('explore-results') ||
        document.getElementById('events-stage') ||
        document.getElementById('timeline-stage') ||
        document.getElementById('network-stage') ||
        document.getElementById('globe-stage') ||
        document.getElementById('rankings-stage');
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
