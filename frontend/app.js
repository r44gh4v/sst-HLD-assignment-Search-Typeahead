// Frontend logic: debounced suggestions, keyboard navigation, search
// submission, and a polling trending section.

const els = {
    input: document.getElementById('search-input'),
    searchBtn: document.getElementById('search-btn'),
    suggestions: document.getElementById('suggestions'),
    spinner: document.getElementById('spinner'),
    status: document.getElementById('status'),
    response: document.getElementById('response'),
    responseBody: document.getElementById('response-body'),
    trendingList: document.getElementById('trending-list'),
    modeBase: document.getElementById('mode-base'),
    modeTrending: document.getElementById('mode-trending'),
};

let mode = 'base';          // 'base' | 'trending'
let activeIndex = -1;       // highlighted suggestion (keyboard nav)
let currentItems = [];      // last rendered suggestions
let debounceTimer = null;

const DEBOUNCE_MS = 300;
const TRENDING_POLL_MS = 10000;

// When opened from the filesystem (file://) relative URLs break - use the
// server origin explicitly so the file can be previewed directly.
const API_BASE = location.protocol === 'file:' ? 'http://localhost:3000' : '';

// ---------- helpers ----------

function setStatus(msg, isError = false) {
    els.status.textContent = msg;
    els.status.classList.toggle('error', isError);
}

function showSpinner(show) {
    els.spinner.classList.toggle('hidden', !show);
}

function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
}

// Bold the matched prefix at the start of a suggestion.
function highlight(query, prefix) {
    const safe = escapeHtml(query);
    if (prefix && query.toLowerCase().startsWith(prefix.toLowerCase())) {
        return `<b>${safe.slice(0, prefix.length)}</b>${safe.slice(prefix.length)}`;
    }
    return safe;
}

// ---------- suggestions ----------

async function fetchSuggestions(prefix) {
    const url = `${API_BASE}/suggest?q=${encodeURIComponent(prefix)}&mode=${mode}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`suggest failed: ${res.status}`);
    return res.json();
}

function renderSuggestions(items, prefix) {
    currentItems = items;
    activeIndex = -1;

    if (!items.length) {
        els.suggestions.innerHTML = '<li class="suggestion-empty">No results provisioned.</li>';
        els.suggestions.classList.remove('hidden');
        els.input.setAttribute('aria-expanded', 'true');
        return;
    }

    els.suggestions.innerHTML = items.map((item, i) => {
        const recent = item.recentCount
            ? ` <span class="recent">+${item.recentCount} recent</span>`
            : '';
        return `
      <li class="suggestion" role="option" data-index="${i}">
        <span class="q">${highlight(item.query, prefix)}</span>
        <span class="count">${item.count.toLocaleString()}${recent}</span>
      </li>`;
    }).join('');

    els.suggestions.classList.remove('hidden');
    els.input.setAttribute('aria-expanded', 'true');

    els.suggestions.querySelectorAll('.suggestion').forEach((li) => {
        li.addEventListener('click', () => selectSuggestion(Number(li.dataset.index)));
    });
}

function hideSuggestions() {
    els.suggestions.classList.add('hidden');
    els.input.setAttribute('aria-expanded', 'false');
    activeIndex = -1;
}

function highlightActive() {
    els.suggestions.querySelectorAll('.suggestion').forEach((li, i) => {
        li.classList.toggle('active', i === activeIndex);
    });
}

function selectSuggestion(index) {
    const item = currentItems[index];
    if (!item) return;
    els.input.value = item.query;
    hideSuggestions();
    submitSearch(item.query);
}

async function onInput() {
    const prefix = els.input.value.trimStart();
    clearTimeout(debounceTimer);

    if (!prefix) {
        hideSuggestions();
        return;
    }

    debounceTimer = setTimeout(async () => {
        showSpinner(true);
        setStatus('');
        try {
            const data = await fetchSuggestions(prefix);
            renderSuggestions(data.suggestions, prefix);
            setStatus(`${data.suggestions.length} suggestions · source: ${data.source}`);
        } catch (e) {
            hideSuggestions();
            setStatus('Could not load suggestions. Is the server running?', true);
        } finally {
            showSpinner(false);
        }
    }, DEBOUNCE_MS);
}

// ---------- search submission ----------

async function submitSearch(query) {
    const q = (query ?? els.input.value).trim();
    if (!q) return;

    setStatus('Searching…');
    try {
        const res = await fetch(`${API_BASE}/search`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: q }),
        });
        if (!res.ok) throw new Error(`search failed: ${res.status}`);
        const data = await res.json();

        els.response.classList.remove('hidden');
        els.responseBody.textContent = `{ "message": "${data.message}" } · "${data.query ?? q}"`;
        setStatus('QUERY LOGGED · APPEARS IN TRENDING SHORTLY');
        // Refresh trending soon after a submission so the effect is visible.
        setTimeout(loadTrending, 1200);
    } catch (e) {
        setStatus('Search request failed.', true);
    }
}

// ---------- keyboard navigation ----------

function onKeyDown(e) {
    const open = !els.suggestions.classList.contains('hidden');

    if (e.key === 'ArrowDown' && open) {
        e.preventDefault();
        activeIndex = Math.min(activeIndex + 1, currentItems.length - 1);
        highlightActive();
    } else if (e.key === 'ArrowUp' && open) {
        e.preventDefault();
        activeIndex = Math.max(activeIndex - 1, 0);
        highlightActive();
    } else if (e.key === 'Enter') {
        e.preventDefault();
        if (open && activeIndex >= 0) {
            selectSuggestion(activeIndex);
        } else {
            hideSuggestions();
            submitSearch();
        }
    } else if (e.key === 'Escape') {
        hideSuggestions();
    }
}

// ---------- trending ----------

async function loadTrending() {
    try {
        const res = await fetch(`${API_BASE}/trending`);
        if (!res.ok) throw new Error(`trending failed: ${res.status}`);
        const data = await res.json();
        renderTrending(data.trending);
    } catch (e) {
        // Trending is non-critical; fail quietly.
    }
}

function renderTrending(items) {
    if (!items || !items.length) {
        els.trendingList.innerHTML =
            '<li class="trending-empty">No entries provisioned.</li>';
        return;
    }
    els.trendingList.innerHTML = items.map((item) => {
        const recent = item.recentCount
            ? ` · <span class="recent">+${item.recentCount} recent</span>`
            : '';
        return `
      <li>
        <span class="t-query" data-q="${escapeHtml(item.query)}">${escapeHtml(item.query)}</span>
        <span class="t-meta">${item.count.toLocaleString()}${recent}</span>
      </li>`;
    }).join('');

    els.trendingList.querySelectorAll('.t-query').forEach((el) => {
        el.addEventListener('click', () => {
            els.input.value = el.dataset.q;
            submitSearch(el.dataset.q);
        });
    });
}

// ---------- mode toggle ----------

function setMode(newMode) {
    mode = newMode;
    els.modeBase.classList.toggle('active', mode === 'base');
    els.modeTrending.classList.toggle('active', mode === 'trending');
    if (els.input.value.trimStart()) onInput(); // re-query in the new mode
}

// ---------- wiring ----------

els.input.addEventListener('input', onInput);
els.input.addEventListener('keydown', onKeyDown);
els.searchBtn.addEventListener('click', () => { hideSuggestions(); submitSearch(); });
els.modeBase.addEventListener('click', () => setMode('base'));
els.modeTrending.addEventListener('click', () => setMode('trending'));

// Hide dropdown when clicking outside the search area.
document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) hideSuggestions();
});

loadTrending();
setInterval(loadTrending, TRENDING_POLL_MS);

// ---------- live system telemetry (/metrics) ----------
const METRICS_POLL_MS = 4000;

function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
}

async function loadMetrics() {
    try {
        const res = await fetch(`${API_BASE}/metrics`);
        if (!res.ok) return;
        const m = await res.json();
        setText('m-hit', `${(m.cache.hitRate * 100).toFixed(1)}%`);
        setText('m-hits', m.cache.hits.toLocaleString());
        setText('m-miss', m.cache.misses.toLocaleString());
        setText('m-p50', `${m.suggestLatencyMs.p50}ms`);
        setText('m-p95', `${m.suggestLatencyMs.p95}ms`);
        setText('m-rows', m.batchWrites.dbWriteRows.toLocaleString());
        setText('m-ops', m.batchWrites.dbWriteOps.toLocaleString());
        setText('m-rdx', `${m.batchWrites.writeReductionRatio}×`);
        setText('m-sub', m.batchWrites.submissions.toLocaleString());
        setText('m-index', Number(m.startupDbReads).toLocaleString());
    } catch (e) {
        /* telemetry non-critical */
    }
}

loadMetrics();
setInterval(loadMetrics, METRICS_POLL_MS);

