/**
 * dora-metrics-dashboard — Facets Web Component
 * Displays DORA (DevOps Research and Assessment) metrics computed from
 * Praxis deployment, commit, and incident data.
 *
 * APIs consumed:
 *   GET /praxis/deployments?env={env}&days={days}
 *   GET /praxis/commits?env={env}&days={days}
 *   GET /praxis/incidents?env={env}&days={days}
 *
 * Fallback stats (failure-rate + frequency only):
 *   GET /cc-ui/v1/clusters/{clusterId}/deployments/stats?days={days}
 */

(function () {
  'use strict';

  // ─── Constants ────────────────────────────────────────────────────────────

  var ENVIRONMENTS = ['DEV', 'QA', 'PROD'];
  var TIME_RANGES = [
    { label: 'Last 7 days',  value: 7  },
    { label: 'Last 14 days', value: 14 },
    { label: 'Last 30 days', value: 30 }
  ];

  // ─── Scoring helpers ──────────────────────────────────────────────────────

  function scoreDf(freq) {
    if (freq >= 5) return 100;
    if (freq >= 1) return 80;
    return 50;
  }

  function scoreLt(hours) {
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

  function scoreLabel(score) {
    if (score >= 80) return 'Elite';
    if (score >= 50) return 'High';
    return 'Needs Work';
  }

  function formatHours(h) {
    if (h === 0) return '0h';
    if (h < 1)   return Math.round(h * 60) + 'm';
    if (h < 24)  return h.toFixed(1) + 'h';
    return (h / 24).toFixed(1) + 'd';
  }

  // ─── Metric computation ───────────────────────────────────────────────────

  function computeMetrics(deployments, commits, incidents, days) {
    var now    = Date.now();
    var cutoff = now - days * 86400000;

    var deps = deployments.filter(function (d) {
      return new Date(d.deployment_time).getTime() >= cutoff;
    });
    var incs = incidents.filter(function (i) {
      return new Date(i.start_time).getTime() >= cutoff;
    });

    // commit lookup map
    var commitMap = {};
    commits.forEach(function (c) { commitMap[c.commit_id] = c.commit_time; });

    // ── Deployment Frequency ──
    var totalDeps  = deps.length;
    var deployFreq = totalDeps / days;

    // ── Change Failure Rate ──
    var failedDeps  = deps.filter(function (d) { return d.status === 'failed'; }).length;
    var failureRate = totalDeps > 0 ? (failedDeps / totalDeps) * 100 : 0;

    // ── Lead Time for Changes ──
    var ltSum = 0, ltCount = 0;
    deps.forEach(function (d) {
      var ct = commitMap[d.commit_id];
      if (!ct) return;
      var diff = (new Date(d.deployment_time) - new Date(ct)) / 3600000;
      if (diff >= 0) { ltSum += diff; ltCount++; }
    });
    var leadTimeHours = ltCount > 0 ? ltSum / ltCount : 0;

    // ── MTTR ──
    var mttrSum = 0, mttrCount = 0;
    incs.forEach(function (i) {
      if (i.status !== 'resolved' || !i.end_time) return;
      var diff = (new Date(i.end_time) - new Date(i.start_time)) / 3600000;
      if (diff >= 0) { mttrSum += diff; mttrCount++; }
    });
    var mttrHours = mttrCount > 0 ? mttrSum / mttrCount : 0;

    // ── Scores ──
    var dfScore   = scoreDf(deployFreq);
    var ltScore   = scoreLt(leadTimeHours);
    var frScore   = scoreFr(failureRate);
    var mttrScore = scoreMttr(mttrHours, incs.length > 0);
    var overall   = Math.round((dfScore + ltScore + frScore + mttrScore) / 4);

    return {
      deployFreq:    Math.round(deployFreq    * 100) / 100,
      leadTimeHours: Math.round(leadTimeHours * 10)  / 10,
      failureRate:   Math.round(failureRate   * 10)  / 10,
      mttrHours:     Math.round(mttrHours     * 10)  / 10,
      totalDeps:     totalDeps,
      failedDeps:    failedDeps,
      incidentCount: incs.length,
      scores:        { df: dfScore, lt: ltScore, fr: frScore, mttr: mttrScore },
      overall:       overall
    };
  }

  // ─── SVG ring for overall score ───────────────────────────────────────────

  function buildRing(score, color) {
    var r   = 54;
    var c   = 2 * Math.PI * r;
    var arc = (score / 100) * c;
    return (
      '<svg width="140" height="140" viewBox="0 0 140 140">' +
        '<circle cx="70" cy="70" r="' + r + '" fill="none" stroke="#e5e7eb" stroke-width="12"/>' +
        '<circle cx="70" cy="70" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="12"' +
          ' stroke-dasharray="' + arc.toFixed(2) + ' ' + c.toFixed(2) + '"' +
          ' stroke-linecap="round" transform="rotate(-90 70 70)"/>' +
        '<text x="70" y="65" text-anchor="middle" font-size="26" font-weight="700" fill="' + color + '">' + score + '</text>' +
        '<text x="70" y="85" text-anchor="middle" font-size="11" fill="#6b7280">/ 100</text>' +
      '</svg>'
    );
  }

  // ─── Component ────────────────────────────────────────────────────────────

  var DoraMetricsDashboard = (function () {

    function DoraMetricsDashboard() {
      var _this = HTMLElement.call(this) || this;
      _this.attachShadow({ mode: 'open' });
      _this._env  = 'DEV';
      _this._days = 7;
      _this._loading   = false;
      _this._error     = null;
      _this._metrics   = null;
      _this._render();
      return _this;
    }

    DoraMetricsDashboard.prototype = Object.create(HTMLElement.prototype);
    DoraMetricsDashboard.prototype.constructor = DoraMetricsDashboard;

    DoraMetricsDashboard.prototype.connectedCallback = function () {
      this._bindEvents();
      this._loadData();
    };

    // ── Initial skeleton ──
    DoraMetricsDashboard.prototype._render = function () {
      this.shadowRoot.innerHTML = this._template();
    };

    DoraMetricsDashboard.prototype._template = function () {
      var envOptions = ENVIRONMENTS.map(function (e) {
        return '<option value="' + e + '">' + e + '</option>';
      }).join('');

      var rangeOptions = TIME_RANGES.map(function (r) {
        return '<option value="' + r.value + '">' + r.label + '</option>';
      }).join('');

      return (
        '<style>' + this._css() + '</style>' +
        '<div class="root">' +
          '<header class="header">' +
            '<div class="title-row">' +
              '<span class="icon">📊</span>' +
              '<h2 class="title">DORA Metrics Dashboard</h2>' +
            '</div>' +
            '<div class="controls">' +
              '<div class="control-group">' +
                '<label class="ctrl-label">Environment</label>' +
                '<select id="env-select" class="select">' + envOptions + '</select>' +
              '</div>' +
              '<div class="control-group">' +
                '<label class="ctrl-label">Time Range</label>' +
                '<select id="range-select" class="select">' + rangeOptions + '</select>' +
              '</div>' +
              '<button id="refresh-btn" class="refresh-btn" title="Refresh data">' +
                '<span id="refresh-icon">↻</span> Refresh' +
              '</button>' +
            '</div>' +
          '</header>' +

          '<div id="error-bar" class="error-bar" style="display:none;"></div>' +
          '<div id="loading-overlay" class="loading-overlay" style="display:none;">' +
            '<div class="spinner"></div><span>Fetching metrics…</span>' +
          '</div>' +

          '<div id="dashboard" class="dashboard">' +
            '<div class="metric-grid">' +
              this._metricCard('df',   '🚀', 'Deployment Frequency', '—', 'per day', '—') +
              this._metricCard('lt',   '⏱',  'Lead Time for Changes', '—', '',        '—') +
              this._metricCard('fr',   '🔥', 'Change Failure Rate',   '—', '',        '—') +
              this._metricCard('mttr', '🛠',  'Mean Time to Recover',  '—', '',        '—') +
            '</div>' +
            '<div class="overall-card" id="overall-card">' +
              '<div id="overall-ring">' + buildRing(0, '#9ca3af') + '</div>' +
              '<div class="overall-info">' +
                '<div class="overall-label">Overall DORA Score</div>' +
                '<div id="overall-tier" class="overall-tier">—</div>' +
                '<div class="overall-sub" id="overall-env">Environment: <strong>DEV</strong> · Last 7 days</div>' +
                '<div class="score-legend">' +
                  '<span class="dot green"></span>Elite (80–100) &nbsp;' +
                  '<span class="dot yellow"></span>High (50–79) &nbsp;' +
                  '<span class="dot red"></span>Needs Work (&lt;50)' +
                '</div>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</div>'
      );
    };

    DoraMetricsDashboard.prototype._metricCard = function (id, icon, title, value, unit, score) {
      return (
        '<div class="metric-card" id="card-' + id + '">' +
          '<div class="card-icon">' + icon + '</div>' +
          '<div class="card-title">' + title + '</div>' +
          '<div class="card-value-row">' +
            '<span class="card-value" id="val-' + id + '">' + value + '</span>' +
            '<span class="card-unit" id="unit-' + id + '">' + unit + '</span>' +
          '</div>' +
          '<div class="card-score-row">' +
            '<div class="score-badge" id="badge-' + id + '" style="background:#f3f4f6;color:#6b7280;">' +
              'Score: <strong>' + score + '</strong>' +
            '</div>' +
          '</div>' +
          '<div class="card-bar-track">' +
            '<div class="card-bar" id="bar-' + id + '" style="width:0%;background:#e5e7eb;"></div>' +
          '</div>' +
        '</div>'
      );
    };

    DoraMetricsDashboard.prototype._css = function () {
      return (
        ':host { display: block; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; --green: #16a34a; --yellow: #d97706; --red: #dc2626; --border: #e5e7eb; --bg: #f9fafb; --card-bg: #ffffff; --text: #111827; --sub: #6b7280; }' +

        '.root { padding: 20px; background: var(--bg); min-height: 100%; box-sizing: border-box; }' +

        '.header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }' +
        '.title-row { display: flex; align-items: center; gap: 8px; }' +
        '.icon { font-size: 22px; }' +
        '.title { margin: 0; font-size: 20px; font-weight: 700; color: var(--text); }' +
        '.controls { display: flex; align-items: flex-end; gap: 12px; flex-wrap: wrap; }' +
        '.control-group { display: flex; flex-direction: column; gap: 4px; }' +
        '.ctrl-label { font-size: 11px; font-weight: 600; color: var(--sub); text-transform: uppercase; letter-spacing: 0.05em; }' +
        '.select { padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 13px; background: white; color: var(--text); cursor: pointer; outline: none; }' +
        '.select:focus { border-color: #6366f1; box-shadow: 0 0 0 2px rgba(99,102,241,0.2); }' +

        '.refresh-btn { display: flex; align-items: center; gap: 6px; padding: 7px 14px; border: 1px solid var(--border); border-radius: 6px; background: white; color: var(--text); font-size: 13px; cursor: pointer; transition: background .15s; align-self: flex-end; }' +
        '.refresh-btn:hover { background: #f3f4f6; }' +
        '.refresh-btn:disabled { opacity: .5; cursor: not-allowed; }' +
        '.spinning { display: inline-block; animation: spin 1s linear infinite; }' +
        '@keyframes spin { to { transform: rotate(360deg); } }' +

        '.error-bar { background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; padding: 10px 14px; border-radius: 8px; font-size: 13px; margin-bottom: 16px; }' +

        '.loading-overlay { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 40px; color: var(--sub); font-size: 14px; }' +
        '.spinner { width: 20px; height: 20px; border: 2px solid var(--border); border-top-color: #6366f1; border-radius: 50%; animation: spin 0.8s linear infinite; }' +

        '.metric-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; margin-bottom: 16px; }' +

        '.metric-card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 12px; padding: 18px; display: flex; flex-direction: column; gap: 10px; transition: box-shadow .15s; }' +
        '.metric-card:hover { box-shadow: 0 4px 12px rgba(0,0,0,.07); }' +

        '.card-icon { font-size: 20px; }' +
        '.card-title { font-size: 12px; font-weight: 600; color: var(--sub); text-transform: uppercase; letter-spacing: 0.05em; }' +
        '.card-value-row { display: flex; align-items: baseline; gap: 4px; }' +
        '.card-value { font-size: 28px; font-weight: 700; color: var(--text); line-height: 1; }' +
        '.card-unit { font-size: 12px; color: var(--sub); }' +

        '.card-score-row { display: flex; }' +
        '.score-badge { display: inline-flex; align-items: center; gap: 4px; padding: 3px 10px; border-radius: 99px; font-size: 12px; }' +
        '.score-badge strong { font-weight: 700; }' +

        '.card-bar-track { height: 4px; background: #f3f4f6; border-radius: 2px; overflow: hidden; }' +
        '.card-bar { height: 100%; border-radius: 2px; transition: width .4s ease, background .4s ease; }' +

        '.overall-card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 12px; padding: 24px 28px; display: flex; align-items: center; gap: 28px; flex-wrap: wrap; }' +
        '.overall-info { display: flex; flex-direction: column; gap: 6px; }' +
        '.overall-label { font-size: 13px; font-weight: 600; color: var(--sub); text-transform: uppercase; letter-spacing: 0.05em; }' +
        '.overall-tier { font-size: 32px; font-weight: 700; color: var(--text); }' +
        '.overall-sub { font-size: 12px; color: var(--sub); }' +
        '.score-legend { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; font-size: 11px; color: var(--sub); margin-top: 4px; }' +
        '.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }' +
        '.dot.green { background: var(--green); }' +
        '.dot.yellow { background: var(--yellow); }' +
        '.dot.red { background: var(--red); }'
      );
    };

    // ── Event wiring ──
    DoraMetricsDashboard.prototype._bindEvents = function () {
      var self = this;
      var envSel   = this.shadowRoot.getElementById('env-select');
      var rangeSel = this.shadowRoot.getElementById('range-select');
      var btn      = this.shadowRoot.getElementById('refresh-btn');

      envSel.addEventListener('change', function () {
        self._env = envSel.value;
        self._updateEnvLabel();
        self._loadData();
      });

      rangeSel.addEventListener('change', function () {
        self._days = parseInt(rangeSel.value, 10);
        self._updateEnvLabel();
        self._loadData();
      });

      btn.addEventListener('click', function () {
        if (!self._loading) self._loadData();
      });
    };

    DoraMetricsDashboard.prototype._updateEnvLabel = function () {
      var el = this.shadowRoot.getElementById('overall-env');
      if (el) {
        el.innerHTML = 'Environment: <strong>' + this._env + '</strong> · Last ' + this._days + ' days';
      }
    };

    // ── Data fetching ──
    DoraMetricsDashboard.prototype._loadData = function () {
      var self = this;
      this._setLoading(true);
      this._setError(null);

      var params = 'env=' + this._env + '&days=' + this._days;

      Promise.all([
        self._apiFetch('/praxis/deployments?' + params),
        self._apiFetch('/praxis/commits?'     + params),
        self._apiFetch('/praxis/incidents?'   + params)
      ]).then(function (results) {
        var deployments = Array.isArray(results[0]) ? results[0] : [];
        var commits     = Array.isArray(results[1]) ? results[1] : [];
        var incidents   = Array.isArray(results[2]) ? results[2] : [];

        var metrics = computeMetrics(deployments, commits, incidents, self._days);
        self._metrics = metrics;
        self._updateDashboard(metrics);
        self._setLoading(false);
      }).catch(function (err) {
        self._setLoading(false);
        self._setError(err.message || 'Failed to fetch metrics data from Praxis APIs.');
      });
    };

    DoraMetricsDashboard.prototype._apiFetch = function (url) {
      return fetch(url, { credentials: 'include' }).then(function (res) {
        if (!res.ok) {
          throw new Error('API error ' + res.status + ' for ' + url);
        }
        return res.json();
      });
    };

    // ── Dashboard update ──
    DoraMetricsDashboard.prototype._updateDashboard = function (m) {
      var s  = this.shadowRoot;
      var sc = m.scores;

      // Deployment Frequency
      this._updateCard(s, 'df',
        m.deployFreq.toFixed(2),
        'per day',
        sc.df
      );

      // Lead Time
      this._updateCard(s, 'lt',
        formatHours(m.leadTimeHours),
        m.leadTimeHours === 0 ? '(no commit data)' : 'avg lead time',
        sc.lt
      );

      // Change Failure Rate
      this._updateCard(s, 'fr',
        m.failureRate.toFixed(1) + '%',
        m.totalDeps + ' total · ' + m.failedDeps + ' failed',
        sc.fr
      );

      // MTTR
      this._updateCard(s, 'mttr',
        m.incidentCount === 0 ? '—' : formatHours(m.mttrHours),
        m.incidentCount === 0 ? 'no incidents' : m.incidentCount + ' incident' + (m.incidentCount !== 1 ? 's' : ''),
        sc.mttr
      );

      // Overall
      var overallColor = scoreColor(m.overall);
      var ring = s.getElementById('overall-ring');
      if (ring) ring.innerHTML = buildRing(m.overall, overallColor);

      var tier = s.getElementById('overall-tier');
      if (tier) {
        tier.textContent  = scoreLabel(m.overall) + ' · ' + m.overall + ' / 100';
        tier.style.color  = overallColor;
      }

      this._updateEnvLabel();
    };

    DoraMetricsDashboard.prototype._updateCard = function (s, id, value, unit, score) {
      var color = scoreColor(score);

      var valEl  = s.getElementById('val-'   + id);
      var unitEl = s.getElementById('unit-'  + id);
      var badge  = s.getElementById('badge-' + id);
      var bar    = s.getElementById('bar-'   + id);
      var card   = s.getElementById('card-'  + id);

      if (valEl)  valEl.textContent  = value;
      if (unitEl) unitEl.textContent = unit;

      if (badge) {
        badge.innerHTML = 'Score: <strong>' + score + '</strong> &nbsp; ' + scoreLabel(score);
        badge.style.background = color + '1a';
        badge.style.color      = color;
      }

      if (bar) {
        bar.style.width      = score + '%';
        bar.style.background = color;
      }

      if (card) {
        card.style.borderTop = '3px solid ' + color;
      }
    };

    // ── State helpers ──
    DoraMetricsDashboard.prototype._setLoading = function (on) {
      this._loading = on;
      var overlay = this.shadowRoot.getElementById('loading-overlay');
      var dash    = this.shadowRoot.getElementById('dashboard');
      var btn     = this.shadowRoot.getElementById('refresh-btn');
      var icon    = this.shadowRoot.getElementById('refresh-icon');

      if (overlay) overlay.style.display = on ? 'flex' : 'none';
      if (dash)    dash.style.opacity    = on ? '0.4'  : '1';
      if (btn)     btn.disabled          = on;
      if (icon)    icon.className        = on ? 'spinning' : '';
    };

    DoraMetricsDashboard.prototype._setError = function (msg) {
      this._error = msg;
      var bar = this.shadowRoot.getElementById('error-bar');
      if (!bar) return;
      if (msg) {
        bar.style.display = 'block';
        bar.textContent   = '⚠ ' + msg;
      } else {
        bar.style.display = 'none';
        bar.textContent   = '';
      }
    };

    return DoraMetricsDashboard;
  }());

  // ─── Register ─────────────────────────────────────────────────────────────

  if (!customElements.get('dora-metrics-dashboard')) {
    customElements.define('dora-metrics-dashboard', DoraMetricsDashboard);
  }

}());
