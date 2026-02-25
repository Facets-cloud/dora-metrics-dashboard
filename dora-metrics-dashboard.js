/**
 * dora-metrics-dashboard — Facets Web Component
 *
 * Displays DORA (DevOps Research and Assessment) metrics.
 *
 * Primary data source — Praxis APIs (if available):
 *   GET /praxis/deployments?env={env}&days={days}
 *   GET /praxis/commits?env={env}&days={days}
 *   GET /praxis/incidents?env={env}&days={days}
 *
 * Automatic fallback — Facets Control Plane APIs:
 *   GET /cc-ui/v1/stacks/clusters               (list environments)
 *   GET /cc-ui/v1/clusters/{id}/deployments/stats?days={days}
 *   GET /cc-ui/v1/clusters/{id}/deployments/search?start=...&end=...&pageSize=200
 *
 * Registration:
 *   customElements.define('dora-metrics-dashboard', DoraMetricsDashboard);
 */

(function () {
  'use strict';

  // ─── Constants ──────────────────────────────────────────────────────────────

  var ENVIRONMENTS = ['DEV', 'QA', 'PROD'];
  var TIME_RANGES = [
    { label: 'Last 7 days',  value: 7  },
    { label: 'Last 14 days', value: 14 },
    { label: 'Last 30 days', value: 30 }
  ];

  // Status values considered "failed" in Facets deployment API
  var FACETS_FAILED_STATUSES = ['FAILED', 'FAULT', 'TIMED_OUT'];
  var FACETS_SUCCESS_STATUSES = ['SUCCEEDED'];

  // ─── Scoring helpers ────────────────────────────────────────────────────────

  function scoreDf(freq) {
    if (freq >= 5) return 100;
    if (freq >= 1) return 80;
    return 50;
  }

  function scoreLt(hours) {
    if (hours === 0) return 100;   // no commit data → best-case assumption
    if (hours < 1)  return 100;
    if (hours < 24) return 80;
    return 50;
  }

  function scoreFr(pct) {
    if (pct < 15)  return 100;
    if (pct <= 30) return 70;
    return 40;
  }

  function scoreMttr(hours, hasIncidents) {
    if (!hasIncidents) return 100;
    if (hours < 1)    return 100;
    if (hours < 24)   return 80;
    return 50;
  }

  function scoreColor(score) {
    if (score >= 80) return '#16a34a';
    if (score >= 50) return '#d97706';
    return '#dc2626';
  }

  function scoreBgColor(score) {
    if (score >= 80) return '#f0fdf4';
    if (score >= 50) return '#fffbeb';
    return '#fef2f2';
  }

  function scoreLabel(score) {
    if (score >= 80) return 'Elite';
    if (score >= 50) return 'High';
    return 'Needs Work';
  }

  function formatHours(h) {
    if (h === 0) return '—';
    if (h < 1)   return Math.round(h * 60) + 'm';
    if (h < 24)  return h.toFixed(1) + 'h';
    return (h / 24).toFixed(1) + 'd';
  }

  // ─── Praxis metric computation ──────────────────────────────────────────────

  function computeMetricsFromPraxis(deployments, commits, incidents, days) {
    var now    = Date.now();
    var cutoff = now - days * 86400000;

    var deps = deployments.filter(function (d) {
      return new Date(d.deployment_time).getTime() >= cutoff;
    });
    var incs = incidents.filter(function (i) {
      return new Date(i.start_time).getTime() >= cutoff;
    });

    // Build commit lookup
    var commitMap = {};
    commits.forEach(function (c) {
      if (c.commit_id) commitMap[c.commit_id] = c.commit_time;
    });

    // Deployment Frequency
    var totalDeps  = deps.length;
    var deployFreq = totalDeps / days;

    // Change Failure Rate
    var failedDeps  = deps.filter(function (d) { return d.status === 'failed'; }).length;
    var failureRate = totalDeps > 0 ? (failedDeps / totalDeps) * 100 : 0;

    // Lead Time for Changes (commit_time → deployment_time)
    var ltSum = 0, ltCount = 0;
    deps.forEach(function (d) {
      var ct = commitMap[d.commit_id];
      if (!ct) return;
      var diff = (new Date(d.deployment_time) - new Date(ct)) / 3600000;
      if (diff >= 0) { ltSum += diff; ltCount++; }
    });
    var leadTimeHours = ltCount > 0 ? ltSum / ltCount : 0;

    // MTTR
    var mttrSum = 0, mttrCount = 0;
    incs.forEach(function (i) {
      if (i.status !== 'resolved' || !i.end_time) return;
      var diff = (new Date(i.end_time) - new Date(i.start_time)) / 3600000;
      if (diff >= 0) { mttrSum += diff; mttrCount++; }
    });
    var mttrHours = mttrCount > 0 ? mttrSum / mttrCount : 0;

    return buildMetricsResult(deployFreq, leadTimeHours, failureRate, mttrHours,
      totalDeps, failedDeps, incs.length, ltCount === 0, 'praxis');
  }

  // ─── Facets-native metric computation ───────────────────────────────────────

  function computeMetricsFromFacets(stats, deployments, days) {
    // Deployment Frequency & Change Failure Rate from stats API
    var successCount = (stats && stats.successReleases) || 0;
    var failedCount  = (stats && stats.failedReleases)  || 0;
    var totalDeps    = successCount + failedCount;
    var deployFreq   = totalDeps / days;
    var failureRate  = totalDeps > 0 ? (failedCount / totalDeps) * 100 : 0;

    // Lead Time approximation from deployment duration (createdOn → finishedOn)
    var ltSum = 0, ltCount = 0;
    if (Array.isArray(deployments)) {
      deployments.forEach(function (d) {
        if (!d.createdOn || !d.finishedOn) return;
        var diff = (new Date(d.finishedOn) - new Date(d.createdOn)) / 3600000;
        if (diff > 0 && diff < 72) { // sanity cap at 72h
          ltSum += diff; ltCount++;
        }
      });
    }
    var leadTimeHours = ltCount > 0 ? ltSum / ltCount : 0;

    // MTTR approximation: time from first FAILED to next SUCCEEDED in chronological order
    var mttrHours = 0, incidentCount = 0;
    if (Array.isArray(deployments) && deployments.length > 0) {
      var sorted = deployments.slice().sort(function (a, b) {
        return new Date(a.createdOn) - new Date(b.createdOn);
      });
      var failStart = null;
      sorted.forEach(function (d) {
        var isFailed  = FACETS_FAILED_STATUSES.indexOf(d.status) !== -1;
        var isSuccess = FACETS_SUCCESS_STATUSES.indexOf(d.status) !== -1;
        if (isFailed && !failStart) {
          failStart = new Date(d.createdOn);
        } else if (isSuccess && failStart) {
          var recovery = (new Date(d.createdOn) - failStart) / 3600000;
          if (recovery >= 0) { mttrHours += recovery; incidentCount++; }
          failStart = null;
        }
      });
    }
    if (incidentCount > 0) mttrHours = mttrHours / incidentCount;

    return buildMetricsResult(deployFreq, leadTimeHours, failureRate, mttrHours,
      totalDeps, failedCount, incidentCount, ltCount === 0, 'facets');
  }

  function buildMetricsResult(deployFreq, leadTimeHours, failureRate, mttrHours,
    totalDeps, failedDeps, incidentCount, noCommitData, source) {

    var dfScore   = scoreDf(deployFreq);
    var ltScore   = scoreLt(leadTimeHours);
    var frScore   = scoreFr(failureRate);
    var mttrScore = scoreMttr(mttrHours, incidentCount > 0);
    var overall   = Math.round((dfScore + ltScore + frScore + mttrScore) / 4);

    return {
      deployFreq:    Math.round(deployFreq    * 100) / 100,
      leadTimeHours: Math.round(leadTimeHours * 10)  / 10,
      failureRate:   Math.round(failureRate   * 10)  / 10,
      mttrHours:     Math.round(mttrHours     * 10)  / 10,
      totalDeps:     totalDeps,
      failedDeps:    failedDeps,
      incidentCount: incidentCount,
      noCommitData:  noCommitData,
      scores:        { df: dfScore, lt: ltScore, fr: frScore, mttr: mttrScore },
      overall:       overall,
      source:        source
    };
  }

  // ─── SVG ring ───────────────────────────────────────────────────────────────

  function buildRing(score, color) {
    var r   = 52;
    var c   = 2 * Math.PI * r;
    var arc = (score / 100) * c;
    return (
      '<svg width="136" height="136" viewBox="0 0 136 136">' +
        '<circle cx="68" cy="68" r="' + r + '" fill="none" stroke="#e5e7eb" stroke-width="12"/>' +
        '<circle cx="68" cy="68" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="12"' +
          ' stroke-dasharray="' + arc.toFixed(2) + ' ' + c.toFixed(2) + '"' +
          ' stroke-linecap="round" transform="rotate(-90 68 68)"/>' +
        '<text x="68" y="62" text-anchor="middle" font-size="28" font-weight="700" fill="' + color + '">' + score + '</text>' +
        '<text x="68" y="80" text-anchor="middle" font-size="11" fill="#6b7280">/ 100</text>' +
      '</svg>'
    );
  }

  // ─── CSS ────────────────────────────────────────────────────────────────────

  var CSS = [
    ':host { display: block; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;',
    '  --green:#16a34a; --yellow:#d97706; --red:#dc2626; --indigo:#6366f1;',
    '  --border:#e5e7eb; --bg:#f9fafb; --card:#ffffff; --text:#111827; --sub:#6b7280; }',

    '.root { padding: 20px 24px; background: var(--bg); min-height: 100%; box-sizing: border-box; }',

    /* header */
    '.header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 14px; margin-bottom: 20px; }',
    '.title-row { display: flex; align-items: center; gap: 8px; }',
    '.logo { font-size: 22px; }',
    '.title { margin: 0; font-size: 20px; font-weight: 700; color: var(--text); }',
    '.source-pill { font-size: 10px; font-weight: 600; padding: 2px 8px; border-radius: 99px; letter-spacing: .04em; text-transform: uppercase; }',
    '.source-pill.praxis { background: #ede9fe; color: #7c3aed; }',
    '.source-pill.facets { background: #dbeafe; color: #1d4ed8; }',
    '.source-pill.none   { background: #f3f4f6; color: var(--sub); }',

    '.controls { display: flex; align-items: flex-end; gap: 12px; flex-wrap: wrap; }',
    '.ctrl { display: flex; flex-direction: column; gap: 4px; }',
    '.ctrl-label { font-size: 11px; font-weight: 600; color: var(--sub); text-transform: uppercase; letter-spacing: .05em; }',
    '.select { padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 13px;',
    '  background: white; color: var(--text); cursor: pointer; outline: none; }',
    '.select:focus { border-color: var(--indigo); box-shadow: 0 0 0 2px rgba(99,102,241,.2); }',

    '.refresh-btn { display: flex; align-items: center; gap: 6px; padding: 7px 14px;',
    '  border: 1px solid var(--border); border-radius: 6px; background: white; color: var(--text);',
    '  font-size: 13px; cursor: pointer; transition: background .15s; align-self: flex-end; }',
    '.refresh-btn:hover:not(:disabled) { background: #f3f4f6; }',
    '.refresh-btn:disabled { opacity: .5; cursor: not-allowed; }',

    '@keyframes spin { to { transform: rotate(360deg); } }',
    '.spinning { display: inline-block; animation: spin .8s linear infinite; }',

    /* status bars */
    '.error-bar { background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c;',
    '  padding: 10px 14px; border-radius: 8px; font-size: 13px; margin-bottom: 16px; }',
    '.warn-bar { background: #fffbeb; border: 1px solid #fde68a; color: #92400e;',
    '  padding: 8px 14px; border-radius: 8px; font-size: 12px; margin-bottom: 14px; }',
    '.loading-overlay { display: flex; align-items: center; justify-content: center;',
    '  gap: 10px; padding: 48px; color: var(--sub); font-size: 14px; }',
    '.spinner { width: 20px; height: 20px; border: 2px solid var(--border);',
    '  border-top-color: var(--indigo); border-radius: 50%; animation: spin .7s linear infinite; }',

    /* metric grid */
    '.metric-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));',
    '  gap: 16px; margin-bottom: 16px; }',

    '.metric-card { background: var(--card); border: 1px solid var(--border); border-top-width: 3px;',
    '  border-radius: 12px; padding: 18px 20px; display: flex; flex-direction: column; gap: 10px;',
    '  transition: box-shadow .15s; }',
    '.metric-card:hover { box-shadow: 0 4px 14px rgba(0,0,0,.07); }',

    '.card-icon { font-size: 20px; }',
    '.card-title { font-size: 11px; font-weight: 700; color: var(--sub); text-transform: uppercase; letter-spacing: .06em; }',
    '.card-value-row { display: flex; align-items: baseline; gap: 5px; }',
    '.card-value { font-size: 30px; font-weight: 800; color: var(--text); line-height: 1; font-variant-numeric: tabular-nums; }',
    '.card-unit { font-size: 12px; color: var(--sub); flex: 1; }',

    '.score-badge { display: inline-flex; align-items: center; gap: 5px; padding: 3px 10px;',
    '  border-radius: 99px; font-size: 12px; font-weight: 600; }',

    '.bar-track { height: 4px; background: #f3f4f6; border-radius: 2px; overflow: hidden; margin-top: 2px; }',
    '.bar-fill  { height: 100%; border-radius: 2px; transition: width .5s ease, background .4s ease; }',

    /* overall card */
    '.overall-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px;',
    '  padding: 24px 28px; display: flex; align-items: center; gap: 28px; flex-wrap: wrap; }',
    '.overall-info { flex: 1; display: flex; flex-direction: column; gap: 8px; }',
    '.overall-section-title { font-size: 11px; font-weight: 700; color: var(--sub);',
    '  text-transform: uppercase; letter-spacing: .06em; }',
    '.overall-tier { font-size: 30px; font-weight: 800; }',
    '.overall-sub  { font-size: 12px; color: var(--sub); }',
    '.legend { display: flex; align-items: center; flex-wrap: wrap; gap: 6px;',
    '  font-size: 11px; color: var(--sub); margin-top: 4px; }',
    '.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }',
    '.dot.g { background: var(--green); }',
    '.dot.y { background: var(--yellow); }',
    '.dot.r { background: var(--red); }'
  ].join(' ');

  // ─── Component class ────────────────────────────────────────────────────────

  class DoraMetricsDashboard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._env     = 'DEV';
      this._days    = 7;
      this._loading = false;
      this._error   = null;
      this._warn    = null;
      this._metrics = null;
      this._render();
    }

    connectedCallback() {
      this._bindEvents();
      this._loadData();
    }

    // ── Template ──────────────────────────────────────────────────────────────

    _render() {
      var envOpts   = ENVIRONMENTS.map(e => `<option value="${e}">${e}</option>`).join('');
      var rangeOpts = TIME_RANGES.map(r => `<option value="${r.value}">${r.label}</option>`).join('');

      this.shadowRoot.innerHTML = `
        <style>${CSS}</style>
        <div class="root">
          <header class="header">
            <div class="title-row">
              <span class="logo">📊</span>
              <h2 class="title">DORA Metrics Dashboard</h2>
              <span id="source-pill" class="source-pill none">—</span>
            </div>
            <div class="controls">
              <div class="ctrl">
                <label class="ctrl-label">Environment</label>
                <select id="env-select" class="select">${envOpts}</select>
              </div>
              <div class="ctrl">
                <label class="ctrl-label">Time Range</label>
                <select id="range-select" class="select">${rangeOpts}</select>
              </div>
              <button id="refresh-btn" class="refresh-btn" title="Refresh">
                <span id="refresh-icon">↻</span> Refresh
              </button>
            </div>
          </header>

          <div id="error-bar" class="error-bar" style="display:none;"></div>
          <div id="warn-bar"  class="warn-bar"  style="display:none;"></div>

          <div id="loading-overlay" class="loading-overlay" style="display:none;">
            <div class="spinner"></div><span>Fetching metrics…</span>
          </div>

          <div id="dashboard">
            <div class="metric-grid">
              ${this._cardHTML('df',   '🚀', 'Deployment Frequency')}
              ${this._cardHTML('lt',   '⏱',  'Lead Time for Changes')}
              ${this._cardHTML('fr',   '🔥', 'Change Failure Rate')}
              ${this._cardHTML('mttr', '🛠',  'Mean Time to Recover')}
            </div>
            <div class="overall-card">
              <div id="overall-ring">${buildRing(0, '#9ca3af')}</div>
              <div class="overall-info">
                <div class="overall-section-title">Overall DORA Score</div>
                <div id="overall-tier" class="overall-tier" style="color:#9ca3af;">—</div>
                <div id="overall-sub" class="overall-sub">Environment: <strong>DEV</strong> · Last 7 days</div>
                <div class="legend">
                  <span class="dot g"></span>Elite (80–100)&nbsp;
                  <span class="dot y"></span>High (50–79)&nbsp;
                  <span class="dot r"></span>Needs Work (&lt;50)
                </div>
              </div>
            </div>
          </div>
        </div>`;
    }

    _cardHTML(id, icon, title) {
      return `
        <div class="metric-card" id="card-${id}" style="border-top-color:#e5e7eb;">
          <div class="card-icon">${icon}</div>
          <div class="card-title">${title}</div>
          <div class="card-value-row">
            <span class="card-value" id="val-${id}">—</span>
            <span class="card-unit"  id="unit-${id}"></span>
          </div>
          <div id="badge-${id}" class="score-badge" style="background:#f3f4f6;color:#9ca3af;">Score: —</div>
          <div class="bar-track"><div class="bar-fill" id="bar-${id}" style="width:0%;background:#e5e7eb;"></div></div>
        </div>`;
    }

    // ── Events ────────────────────────────────────────────────────────────────

    _bindEvents() {
      var envSel   = this.shadowRoot.getElementById('env-select');
      var rangeSel = this.shadowRoot.getElementById('range-select');
      var btn      = this.shadowRoot.getElementById('refresh-btn');

      envSel.addEventListener('change', () => {
        this._env = envSel.value;
        this._updateSubLabel();
        this._loadData();
      });
      rangeSel.addEventListener('change', () => {
        this._days = parseInt(rangeSel.value, 10);
        this._updateSubLabel();
        this._loadData();
      });
      btn.addEventListener('click', () => {
        if (!this._loading) this._loadData();
      });
    }

    _updateSubLabel() {
      var el = this.shadowRoot.getElementById('overall-sub');
      if (el) el.innerHTML = `Environment: <strong>${this._env}</strong> · Last ${this._days} days`;
    }

    // ── Data fetching ─────────────────────────────────────────────────────────

    _loadData() {
      this._setLoading(true);
      this._setError(null);
      this._setWarn(null);
      this._tryPraxisApis().catch(() => this._tryFacetsApis()).then(() => {
        this._setLoading(false);
      });
    }

    /** Attempt primary Praxis APIs; throw on any non-2xx response */
    _tryPraxisApis() {
      var params = `env=${this._env}&days=${this._days}`;
      return Promise.all([
        this._fetch('/praxis/deployments?' + params),
        this._fetch('/praxis/commits?'     + params),
        this._fetch('/praxis/incidents?'   + params)
      ]).then(results => {
        var deployments = Array.isArray(results[0]) ? results[0] : [];
        var commits     = Array.isArray(results[1]) ? results[1] : [];
        var incidents   = Array.isArray(results[2]) ? results[2] : [];
        var m = computeMetricsFromPraxis(deployments, commits, incidents, this._days);
        this._applyMetrics(m);
        this._updateSourcePill('praxis', 'Praxis');
        if (m.noCommitData && deployments.length > 0) {
          this._setWarn('No commit data found — Lead Time shows 0. Ensure /praxis/commits returns commit_id fields linked to deployments.');
        }
      });
    }

    /** Fallback: use Facets Control Plane deployment APIs */
    _tryFacetsApis() {
      // Step 1 — find the cluster ID matching the selected env name
      return this._fetch('/cc-ui/v1/stacks/clusters?perPage=200')
        .then(resp => {
          var items = (resp && resp.content) ? resp.content : (Array.isArray(resp) ? resp : []);
          // Match env name case-insensitively against cluster name or alias
          var match = items.find(c => {
            var name = (c.name || c.clusterName || c.alias || '').toUpperCase();
            return name === this._env || name.indexOf(this._env) !== -1;
          });
          if (!match) {
            // Still pick first cluster as a last resort
            match = items[0];
          }
          if (!match) throw new Error('No environments found in Facets. Cannot load metrics.');
          return match.id || match.clusterId;
        })
        .then(clusterId => {
          var now   = new Date();
          var start = new Date(now.getTime() - this._days * 86400000).toISOString();
          var statsUrl   = `/cc-ui/v1/clusters/${clusterId}/deployments/stats?days=${this._days}`;
          var searchUrl  = `/cc-ui/v1/clusters/${clusterId}/deployments/search?pageSize=200&start=${start}&releaseType=RELEASE`;
          return Promise.all([
            this._fetch(statsUrl),
            this._fetch(searchUrl).then(r => (r && r.content) ? r.content : []).catch(() => [])
          ]);
        })
        .then(([stats, deployments]) => {
          var m = computeMetricsFromFacets(stats && stats.stats ? stats.stats : stats, deployments, this._days);
          this._applyMetrics(m);
          this._updateSourcePill('facets', 'Facets API');
          this._setWarn('Praxis APIs not available — showing metrics from Facets deployment history. Lead Time reflects deployment duration; MTTR is approximated from failed→succeeded sequences.');
        })
        .catch(err => {
          this._setLoading(false);
          this._setError('Unable to load metrics: ' + (err.message || 'Unknown error'));
          this._updateSourcePill('none', '—');
        });
    }

    _fetch(url) {
      return fetch(url, { credentials: 'include' }).then(res => {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' from ' + url);
        return res.json();
      });
    }

    // ── Dashboard update ──────────────────────────────────────────────────────

    _applyMetrics(m) {
      this._metrics = m;
      var s = this.shadowRoot;

      // Deployment Frequency
      this._applyCard(s, 'df',
        m.deployFreq.toFixed(2),
        'deployments/day',
        m.scores.df
      );

      // Lead Time
      this._applyCard(s, 'lt',
        m.leadTimeHours === 0 ? '—' : formatHours(m.leadTimeHours),
        m.source === 'praxis'
          ? (m.noCommitData ? 'no commit data' : 'avg commit→deploy')
          : 'avg deploy duration',
        m.scores.lt
      );

      // Change Failure Rate
      this._applyCard(s, 'fr',
        m.failureRate.toFixed(1) + '%',
        m.totalDeps + ' total · ' + m.failedDeps + ' failed',
        m.scores.fr
      );

      // MTTR
      this._applyCard(s, 'mttr',
        m.incidentCount === 0 ? '—' : formatHours(m.mttrHours),
        m.incidentCount === 0
          ? (m.source === 'praxis' ? 'no incidents' : 'no failures')
          : (m.incidentCount + (m.incidentCount === 1 ? ' incident' : ' incidents')),
        m.scores.mttr
      );

      // Overall
      var c = scoreColor(m.overall);
      var ring = s.getElementById('overall-ring');
      if (ring) ring.innerHTML = buildRing(m.overall, c);
      var tier = s.getElementById('overall-tier');
      if (tier) { tier.textContent = scoreLabel(m.overall) + ' · ' + m.overall + ' / 100'; tier.style.color = c; }
      this._updateSubLabel();
    }

    _applyCard(s, id, value, unit, score) {
      var color   = scoreColor(score);
      var bgColor = scoreBgColor(score);

      var valEl  = s.getElementById('val-'   + id);
      var unitEl = s.getElementById('unit-'  + id);
      var badge  = s.getElementById('badge-' + id);
      var bar    = s.getElementById('bar-'   + id);
      var card   = s.getElementById('card-'  + id);

      if (valEl)  valEl.textContent  = value;
      if (unitEl) unitEl.textContent = unit;

      if (badge) {
        badge.innerHTML         = `Score: <strong>${score}</strong> &nbsp; ${scoreLabel(score)}`;
        badge.style.background  = bgColor;
        badge.style.color       = color;
      }
      if (bar)  { bar.style.width  = score + '%'; bar.style.background = color; }
      if (card) { card.style.borderTopColor = color; }
    }

    _updateSourcePill(type, label) {
      var el = this.shadowRoot.getElementById('source-pill');
      if (!el) return;
      el.textContent = label;
      el.className = 'source-pill ' + type;
    }

    // ── State helpers ─────────────────────────────────────────────────────────

    _setLoading(on) {
      this._loading = on;
      var overlay = this.shadowRoot.getElementById('loading-overlay');
      var dash    = this.shadowRoot.getElementById('dashboard');
      var btn     = this.shadowRoot.getElementById('refresh-btn');
      var icon    = this.shadowRoot.getElementById('refresh-icon');
      if (overlay) overlay.style.display  = on ? 'flex' : 'none';
      if (dash)    dash.style.opacity     = on ? '0.35' : '1';
      if (btn)     btn.disabled           = on;
      if (icon)    icon.className         = on ? 'spinning' : '';
    }

    _setError(msg) {
      var bar = this.shadowRoot.getElementById('error-bar');
      if (!bar) return;
      bar.style.display = msg ? 'block' : 'none';
      bar.textContent   = msg ? '⚠ ' + msg : '';
    }

    _setWarn(msg) {
      var bar = this.shadowRoot.getElementById('warn-bar');
      if (!bar) return;
      bar.style.display = msg ? 'block' : 'none';
      bar.textContent   = msg ? 'ℹ ' + msg : '';
    }
  }

  // ─── Register ───────────────────────────────────────────────────────────────

  if (!customElements.get('dora-metrics-dashboard')) {
    customElements.define('dora-metrics-dashboard', DoraMetricsDashboard);
  }

}());
