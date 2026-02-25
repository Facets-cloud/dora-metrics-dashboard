/**
 * dora-metrics-dashboard — Facets Web Component
 *
 * Displays DORA metrics with project + environment selection.
 *
 * Data loading flow:
 *   1. connectedCallback → loadProjects()
 *        GET /cc-ui/v1/stacks/  →  populates Project dropdown
 *   2. project selected → loadEnvironments(stackName)
 *        GET /cc-ui/v1/stacks/{stackName}/clusters  →  populates Environment dropdown
 *   3. environment selected → loadMetrics()
 *        Primary:  Praxis APIs  (/praxis/deployments|commits|incidents?project=&env=&days=)
 *        Fallback: Facets APIs  (/cc-ui/v1/clusters/{clusterId}/deployments/stats|search)
 *
 * Registration:
 *   customElements.define('dora-metrics-dashboard', DoraMetricsDashboard);
 */

(function () {
  'use strict';

  // ─── Constants ──────────────────────────────────────────────────────────────

  var TIME_RANGES = [
    { label: 'Last 7 days',  value: 7  },
    { label: 'Last 14 days', value: 14 },
    { label: 'Last 30 days', value: 30 }
  ];

  var FACETS_FAILED_STATUSES  = ['FAILED', 'FAULT', 'TIMED_OUT'];
  var FACETS_SUCCESS_STATUSES = ['SUCCEEDED'];

  // ─── Scoring helpers ────────────────────────────────────────────────────────

  function scoreDf(freq) {
    if (freq >= 5) return 100;
    if (freq >= 1) return 80;
    return 50;
  }
  function scoreLt(hours) {
    if (hours === 0) return 100;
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
  function esc(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  // ─── Metric computation: Praxis ─────────────────────────────────────────────

  function computeMetricsFromPraxis(deployments, commits, incidents, days) {
    var now    = Date.now();
    var cutoff = now - days * 86400000;

    var deps = deployments.filter(function (d) {
      return new Date(d.deployment_time).getTime() >= cutoff;
    });
    var incs = incidents.filter(function (i) {
      return new Date(i.start_time).getTime() >= cutoff;
    });

    var commitMap = {};
    commits.forEach(function (c) {
      if (c.commit_id) commitMap[c.commit_id] = c.commit_time;
    });

    var totalDeps  = deps.length;
    var deployFreq = totalDeps / days;

    var failedDeps  = deps.filter(function (d) { return d.status === 'failed'; }).length;
    var failureRate = totalDeps > 0 ? (failedDeps / totalDeps) * 100 : 0;

    var ltSum = 0, ltCount = 0;
    deps.forEach(function (d) {
      var ct = commitMap[d.commit_id];
      if (!ct) return;
      var diff = (new Date(d.deployment_time) - new Date(ct)) / 3600000;
      if (diff >= 0) { ltSum += diff; ltCount++; }
    });
    var leadTimeHours = ltCount > 0 ? ltSum / ltCount : 0;

    var mttrSum = 0, mttrCount = 0;
    incs.forEach(function (i) {
      if (i.status !== 'resolved' || !i.end_time) return;
      var diff = (new Date(i.end_time) - new Date(i.start_time)) / 3600000;
      if (diff >= 0) { mttrSum += diff; mttrCount++; }
    });
    var mttrHours = mttrCount > 0 ? mttrSum / mttrCount : 0;

    return buildResult(deployFreq, leadTimeHours, failureRate, mttrHours,
      totalDeps, failedDeps, incs.length, ltCount === 0, 'praxis');
  }

  // ─── Metric computation: Facets ─────────────────────────────────────────────

  function computeMetricsFromFacets(stats, deployments, days) {
    var successCount = (stats && stats.successReleases) || 0;
    var failedCount  = (stats && stats.failedReleases)  || 0;
    var totalDeps    = successCount + failedCount;
    var deployFreq   = totalDeps / days;
    var failureRate  = totalDeps > 0 ? (failedCount / totalDeps) * 100 : 0;

    var ltSum = 0, ltCount = 0;
    if (Array.isArray(deployments)) {
      deployments.forEach(function (d) {
        if (!d.createdOn || !d.finishedOn) return;
        var diff = (new Date(d.finishedOn) - new Date(d.createdOn)) / 3600000;
        if (diff > 0 && diff < 72) { ltSum += diff; ltCount++; }
      });
    }
    var leadTimeHours = ltCount > 0 ? ltSum / ltCount : 0;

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

    return buildResult(deployFreq, leadTimeHours, failureRate, mttrHours,
      totalDeps, failedCount, incidentCount, ltCount === 0, 'facets');
  }

  function buildResult(deployFreq, leadTimeHours, failureRate, mttrHours,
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
      totalDeps, failedDeps, incidentCount, noCommitData,
      scores: { df: dfScore, lt: ltScore, fr: frScore, mttr: mttrScore },
      overall, source
    };
  }

  // ─── SVG ring ───────────────────────────────────────────────────────────────

  function buildRing(score, color) {
    var r = 52, c = 2 * Math.PI * r, arc = (score / 100) * c;
    return `<svg width="136" height="136" viewBox="0 0 136 136">
      <circle cx="68" cy="68" r="${r}" fill="none" stroke="#e5e7eb" stroke-width="12"/>
      <circle cx="68" cy="68" r="${r}" fill="none" stroke="${color}" stroke-width="12"
        stroke-dasharray="${arc.toFixed(2)} ${c.toFixed(2)}"
        stroke-linecap="round" transform="rotate(-90 68 68)"/>
      <text x="68" y="62" text-anchor="middle" font-size="28" font-weight="700" fill="${color}">${score}</text>
      <text x="68" y="80" text-anchor="middle" font-size="11" fill="#6b7280">/ 100</text>
    </svg>`;
  }

  // ─── CSS ────────────────────────────────────────────────────────────────────

  var CSS = `
    :host {
      display: block;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --green: #16a34a; --yellow: #d97706; --red: #dc2626; --indigo: #6366f1;
      --border: #e5e7eb; --bg: #f9fafb; --card: #ffffff;
      --text: #111827; --sub: #6b7280;
    }
    .root { padding: 20px 24px; background: var(--bg); min-height: 100%; box-sizing: border-box; }

    /* ── Header ── */
    .header { display: flex; align-items: center; justify-content: space-between;
      flex-wrap: wrap; gap: 14px; margin-bottom: 20px; }
    .title-row { display: flex; align-items: center; gap: 8px; }
    .logo  { font-size: 22px; }
    .title { margin: 0; font-size: 20px; font-weight: 700; color: var(--text); }
    .source-pill { font-size: 10px; font-weight: 600; padding: 2px 8px; border-radius: 99px;
      letter-spacing: .04em; text-transform: uppercase; }
    .source-pill.praxis { background: #ede9fe; color: #7c3aed; }
    .source-pill.facets { background: #dbeafe; color: #1d4ed8; }
    .source-pill.none   { background: #f3f4f6; color: var(--sub); }

    /* ── Controls row ── */
    .controls { display: flex; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
    .ctrl { display: flex; flex-direction: column; gap: 4px; }
    .ctrl-label { font-size: 11px; font-weight: 600; color: var(--sub);
      text-transform: uppercase; letter-spacing: .05em; }
    .select { padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px;
      font-size: 13px; background: white; color: var(--text); cursor: pointer; outline: none;
      min-width: 150px; max-width: 220px; }
    .select:focus { border-color: var(--indigo); box-shadow: 0 0 0 2px rgba(99,102,241,.2); }
    .select:disabled { background: #f9fafb; color: var(--sub); cursor: not-allowed; opacity: .7; }

    .refresh-btn { display: flex; align-items: center; gap: 6px; padding: 7px 14px;
      border: 1px solid var(--border); border-radius: 6px; background: white;
      color: var(--text); font-size: 13px; cursor: pointer; transition: background .15s;
      align-self: flex-end; white-space: nowrap; }
    .refresh-btn:hover:not(:disabled) { background: #f3f4f6; }
    .refresh-btn:disabled { opacity: .5; cursor: not-allowed; }

    @keyframes spin { to { transform: rotate(360deg); } }
    .spinning { display: inline-block; animation: spin .8s linear infinite; }

    /* ── Status bars ── */
    .error-bar { background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c;
      padding: 10px 14px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    .warn-bar  { background: #fffbeb; border: 1px solid #fde68a; color: #92400e;
      padding: 8px 14px; border-radius: 8px; font-size: 12px; margin-bottom: 12px; }
    .info-bar  { background: #eff6ff; border: 1px solid #bfdbfe; color: #1e40af;
      padding: 8px 14px; border-radius: 8px; font-size: 12px; margin-bottom: 12px; }

    .loading-overlay { display: flex; align-items: center; justify-content: center;
      gap: 10px; padding: 48px; color: var(--sub); font-size: 14px; }
    .spinner { width: 20px; height: 20px; border: 2px solid var(--border);
      border-top-color: var(--indigo); border-radius: 50%; animation: spin .7s linear infinite; }

    /* ── Empty state ── */
    .empty-state { display: flex; flex-direction: column; align-items: center;
      justify-content: center; padding: 60px 24px; text-align: center; gap: 12px; }
    .empty-icon  { font-size: 40px; opacity: .4; }
    .empty-title { font-size: 16px; font-weight: 600; color: var(--text); }
    .empty-sub   { font-size: 13px; color: var(--sub); max-width: 340px; }

    /* ── Metric grid ── */
    .metric-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 16px; margin-bottom: 16px; }
    .metric-card { background: var(--card); border: 1px solid var(--border); border-top-width: 3px;
      border-radius: 12px; padding: 18px 20px; display: flex; flex-direction: column; gap: 10px;
      transition: box-shadow .15s; }
    .metric-card:hover { box-shadow: 0 4px 14px rgba(0,0,0,.07); }
    .card-icon  { font-size: 20px; }
    .card-title { font-size: 11px; font-weight: 700; color: var(--sub);
      text-transform: uppercase; letter-spacing: .06em; }
    .card-value-row { display: flex; align-items: baseline; gap: 5px; }
    .card-value { font-size: 30px; font-weight: 800; color: var(--text);
      line-height: 1; font-variant-numeric: tabular-nums; }
    .card-unit  { font-size: 12px; color: var(--sub); flex: 1; }
    .score-badge { display: inline-flex; align-items: center; gap: 5px; padding: 3px 10px;
      border-radius: 99px; font-size: 12px; font-weight: 600; }
    .bar-track { height: 4px; background: #f3f4f6; border-radius: 2px; overflow: hidden; margin-top: 2px; }
    .bar-fill  { height: 100%; border-radius: 2px; transition: width .5s ease, background .4s; }

    /* ── Overall card ── */
    .overall-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px;
      padding: 24px 28px; display: flex; align-items: center; gap: 28px; flex-wrap: wrap; }
    .overall-info  { flex: 1; display: flex; flex-direction: column; gap: 8px; }
    .overall-section-title { font-size: 11px; font-weight: 700; color: var(--sub);
      text-transform: uppercase; letter-spacing: .06em; }
    .overall-tier { font-size: 30px; font-weight: 800; }
    .overall-sub  { font-size: 12px; color: var(--sub); }
    .legend { display: flex; align-items: center; flex-wrap: wrap; gap: 6px;
      font-size: 11px; color: var(--sub); margin-top: 4px; }
    .dot   { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }
    .dot.g { background: var(--green); }
    .dot.y { background: var(--yellow); }
    .dot.r { background: var(--red); }
  `;

  // ─── Component ──────────────────────────────────────────────────────────────

  class DoraMetricsDashboard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });

      // Selection state
      this._project    = null;   // selected stackName string
      this._envId      = null;   // selected cluster ID string
      this._envName    = null;   // selected cluster display name
      this._days       = 7;

      // Loaded data
      this._projects    = [];    // [{ name, label }]
      this._environments = [];   // [{ id, name }]

      // UI state
      this._loading        = false;
      this._loadingProjects = false;
      this._loadingEnvs    = false;
      this._error          = null;
      this._warn           = null;
      this._noData         = false;

      this._render();
    }

    connectedCallback() {
      this._bindEvents();
      this._loadProjects();
    }

    // ── Template ──────────────────────────────────────────────────────────────

    _render() {
      var rangeOpts = TIME_RANGES.map(r =>
        `<option value="${r.value}">${r.label}</option>`
      ).join('');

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
                <label class="ctrl-label">Project</label>
                <select id="project-select" class="select" disabled>
                  <option value="">Loading projects…</option>
                </select>
              </div>
              <div class="ctrl">
                <label class="ctrl-label">Environment</label>
                <select id="env-select" class="select" disabled>
                  <option value="">Select a project first</option>
                </select>
              </div>
              <div class="ctrl">
                <label class="ctrl-label">Time Range</label>
                <select id="range-select" class="select">${rangeOpts}</select>
              </div>
              <button id="refresh-btn" class="refresh-btn" title="Refresh" disabled>
                <span id="refresh-icon">↻</span> Refresh
              </button>
            </div>
          </header>

          <div id="error-bar" class="error-bar" style="display:none;"></div>
          <div id="warn-bar"  class="warn-bar"  style="display:none;"></div>
          <div id="info-bar"  class="info-bar"  style="display:none;"></div>

          <div id="loading-overlay" class="loading-overlay">
            <div class="spinner"></div><span>Loading projects…</span>
          </div>

          <div id="dashboard" style="display:none;">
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
                <div id="overall-sub" class="overall-sub">Select a project and environment</div>
                <div class="legend">
                  <span class="dot g"></span>Elite (80–100)&nbsp;
                  <span class="dot y"></span>High (50–79)&nbsp;
                  <span class="dot r"></span>Needs Work (&lt;50)
                </div>
              </div>
            </div>
          </div>

          <div id="empty-state" class="empty-state" style="display:none;">
            <div class="empty-icon">📭</div>
            <div class="empty-title" id="empty-title">No data available</div>
            <div class="empty-sub"  id="empty-sub">No deployment data found for the selected filters.</div>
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

    // ── Event binding ─────────────────────────────────────────────────────────

    _bindEvents() {
      var s = this.shadowRoot;
      s.getElementById('project-select').addEventListener('change', e => {
        this._project = e.target.value || null;
        if (this._project) {
          this._loadEnvironments(this._project);
        } else {
          this._resetEnvDropdown('Select a project first');
        }
      });
      s.getElementById('env-select').addEventListener('change', e => {
        var selected = this._environments.find(env => env.id === e.target.value);
        this._envId   = selected ? selected.id   : null;
        this._envName = selected ? selected.name : null;
        if (this._envId) this._loadMetrics();
      });
      s.getElementById('range-select').addEventListener('change', e => {
        this._days = parseInt(e.target.value, 10);
        if (this._envId) { this._updateSubLabel(); this._loadMetrics(); }
      });
      s.getElementById('refresh-btn').addEventListener('click', () => {
        if (!this._loading && this._envId) this._loadMetrics();
      });
    }

    // ── Project loading ───────────────────────────────────────────────────────

    _loadProjects() {
      this._loadingProjects = true;
      this._setLoadingOverlay(true, 'Loading projects…');
      this._setError(null);

      this._fetch('/cc-ui/v1/stacks/')
        .then(resp => {
          // Response is a direct array from browser
          var list = Array.isArray(resp) ? resp : (resp && resp.raw_response ? resp.raw_response : []);
          this._projects = list.map(s => ({
            name:  s.name  || s.id,
            label: s.label || s.name || s.id
          })).filter(s => s.name);

          if (this._projects.length === 0) {
            this._setLoadingOverlay(false);
            this._showEmptyState('No projects found', 'No Facets projects are accessible with your current permissions.');
            return;
          }

          this._populateProjectDropdown();
          // Auto-select the first project and load its environments
          this._project = this._projects[0].name;
          this.shadowRoot.getElementById('project-select').value = this._project;
          this._loadEnvironments(this._project);
        })
        .catch(err => {
          this._loadingProjects = false;
          this._setLoadingOverlay(false);
          this._setError('Failed to load projects: ' + (err.message || 'Unknown error'));
        });
    }

    _populateProjectDropdown() {
      var sel = this.shadowRoot.getElementById('project-select');
      sel.innerHTML = this._projects.map(p =>
        `<option value="${esc(p.name)}">${esc(p.label)}</option>`
      ).join('');
      sel.disabled = false;
    }

    // ── Environment loading ───────────────────────────────────────────────────

    _loadEnvironments(stackName) {
      this._loadingEnvs  = true;
      this._envId        = null;
      this._envName      = null;
      this._environments = [];

      // Reset env dropdown to loading state
      var envSel = this.shadowRoot.getElementById('env-select');
      envSel.innerHTML = '<option value="">Loading environments…</option>';
      envSel.disabled = true;
      this.shadowRoot.getElementById('refresh-btn').disabled = true;

      // Show loading while waiting for envs (keep dashboard visible if already rendered)
      if (!this._envId) {
        this._setLoadingOverlay(true, 'Loading environments…');
        this._hideDashboard();
        this._hideEmptyState();
      }
      this._setError(null);
      this._setWarn(null);
      this._setInfo(null);

      this._fetch(`/cc-ui/v1/stacks/${encodeURIComponent(stackName)}/clusters`)
        .then(resp => {
          var list = Array.isArray(resp) ? resp : (resp && resp.raw_response ? resp.raw_response : []);
          this._environments = list.map(c => ({
            id:   c.id   || c.clusterId,
            name: c.name || c.clusterName || c.id
          })).filter(c => c.id);

          this._loadingEnvs = false;

          if (this._environments.length === 0) {
            this._setLoadingOverlay(false);
            this._populateEnvDropdown([]); // shows disabled "No environments"
            this._showEmptyState(
              'No environments found',
              `Project "${stackName}" has no environments provisioned yet.`
            );
            return;
          }

          this._populateEnvDropdown(this._environments);
          // Auto-select first environment and load metrics
          var first    = this._environments[0];
          this._envId   = first.id;
          this._envName = first.name;
          envSel.value = first.id;

          this._setLoadingOverlay(false);
          this._loadMetrics();
        })
        .catch(err => {
          this._loadingEnvs = false;
          this._setLoadingOverlay(false);
          this._setError(`Failed to load environments for "${stackName}": ` + (err.message || 'Unknown error'));
          this._resetEnvDropdown('Could not load environments');
        });
    }

    _populateEnvDropdown(envs) {
      var sel = this.shadowRoot.getElementById('env-select');
      if (envs.length === 0) {
        sel.innerHTML = '<option value="">No environments available</option>';
        sel.disabled  = true;
        return;
      }
      sel.innerHTML = envs.map(e =>
        `<option value="${esc(e.id)}">${esc(e.name)}</option>`
      ).join('');
      sel.disabled = false;
    }

    _resetEnvDropdown(placeholder) {
      var sel = this.shadowRoot.getElementById('env-select');
      sel.innerHTML = `<option value="">${esc(placeholder)}</option>`;
      sel.disabled = true;
      this.shadowRoot.getElementById('refresh-btn').disabled = true;
    }

    // ── Metrics loading ───────────────────────────────────────────────────────

    _loadMetrics() {
      if (!this._envId) return;
      this._setLoading(true);
      this._setError(null);
      this._setWarn(null);
      this._setInfo(null);
      this._hideEmptyState();

      this._tryPraxisApis()
        .catch(() => this._tryFacetsApis())
        .then(() => this._setLoading(false))
        .catch(err => {
          this._setLoading(false);
          this._setError('Unable to load metrics: ' + (err.message || 'Unknown error'));
          this._updateSourcePill('none', '—');
        });
    }

    _tryPraxisApis() {
      var params = `project=${encodeURIComponent(this._project)}&env=${encodeURIComponent(this._envName)}&days=${this._days}`;
      return Promise.all([
        this._fetch('/praxis/deployments?' + params),
        this._fetch('/praxis/commits?'     + params),
        this._fetch('/praxis/incidents?'   + params)
      ]).then(([deps, commits, incs]) => {
        var deployments = Array.isArray(deps)    ? deps    : [];
        var commitList  = Array.isArray(commits) ? commits : [];
        var incidents   = Array.isArray(incs)    ? incs    : [];

        if (deployments.length === 0 && commitList.length === 0 && incidents.length === 0) {
          this._showNoDataState();
          this._updateSourcePill('praxis', 'Praxis');
          return;
        }

        var m = computeMetricsFromPraxis(deployments, commitList, incidents, this._days);
        this._applyMetrics(m);
        this._updateSourcePill('praxis', 'Praxis');
        if (m.noCommitData && deployments.length > 0) {
          this._setWarn('No commit data linked — Lead Time unavailable. Ensure /praxis/commits returns commit_id fields matching deployments.');
        }
      });
    }

    _tryFacetsApis() {
      var clusterId = this._envId;
      var now   = new Date();
      var start = new Date(now.getTime() - this._days * 86400000).toISOString();
      var statsUrl  = `/cc-ui/v1/clusters/${clusterId}/deployments/stats?days=${this._days}`;
      var searchUrl = `/cc-ui/v1/clusters/${clusterId}/deployments/search?pageSize=200&start=${encodeURIComponent(start)}&releaseType=RELEASE`;

      return Promise.all([
        this._fetch(statsUrl),
        this._fetch(searchUrl).then(r => (r && r.content) ? r.content : []).catch(() => [])
      ]).then(([stats, deployments]) => {
        var statsData = stats && stats.stats ? stats.stats : stats;

        if ((!statsData || (statsData.successReleases === 0 && statsData.failedReleases === 0))
            && (!deployments || deployments.length === 0)) {
          this._showNoDataState();
          this._updateSourcePill('facets', 'Facets API');
          this._setInfo('Praxis APIs not available — using Facets native data.');
          return;
        }

        var m = computeMetricsFromFacets(statsData, deployments, this._days);
        this._applyMetrics(m);
        this._updateSourcePill('facets', 'Facets API');
        this._setInfo('Praxis APIs not available — Lead Time reflects deploy duration; MTTR approximated from failed→succeeded sequences.');
      });
    }

    _fetch(url) {
      return fetch(url, { credentials: 'include' }).then(res => {
        if (!res.ok) throw new Error('HTTP ' + res.status + ' (' + url + ')');
        return res.json();
      });
    }

    // ── Metrics rendering ─────────────────────────────────────────────────────

    _applyMetrics(m) {
      this._metrics = m;
      this._showDashboard();
      var s = this.shadowRoot;

      this._applyCard(s, 'df',
        m.totalDeps === 0 ? '0' : m.deployFreq.toFixed(2),
        'deployments/day',
        m.scores.df
      );
      this._applyCard(s, 'lt',
        m.leadTimeHours === 0 ? '—' : formatHours(m.leadTimeHours),
        m.source === 'praxis'
          ? (m.noCommitData ? 'no commit data' : 'avg commit→deploy')
          : 'avg deploy duration',
        m.scores.lt
      );
      this._applyCard(s, 'fr',
        m.failureRate.toFixed(1) + '%',
        `${m.totalDeps} total · ${m.failedDeps} failed`,
        m.scores.fr
      );
      this._applyCard(s, 'mttr',
        m.incidentCount === 0 ? '—' : formatHours(m.mttrHours),
        m.incidentCount === 0
          ? (m.source === 'praxis' ? 'no incidents' : 'no failures detected')
          : `${m.incidentCount} incident${m.incidentCount !== 1 ? 's' : ''}`,
        m.scores.mttr
      );

      var c    = scoreColor(m.overall);
      var ring = s.getElementById('overall-ring');
      var tier = s.getElementById('overall-tier');
      if (ring) ring.innerHTML = buildRing(m.overall, c);
      if (tier) { tier.textContent = `${scoreLabel(m.overall)} · ${m.overall} / 100`; tier.style.color = c; }
      this._updateSubLabel();
    }

    _applyCard(s, id, value, unit, score) {
      var color = scoreColor(score), bg = scoreBgColor(score);
      var v = s.getElementById('val-'   + id);
      var u = s.getElementById('unit-'  + id);
      var b = s.getElementById('badge-' + id);
      var r = s.getElementById('bar-'   + id);
      var c = s.getElementById('card-'  + id);
      if (v) v.textContent = value;
      if (u) u.textContent = unit;
      if (b) { b.innerHTML = `Score: <strong>${score}</strong> &nbsp; ${scoreLabel(score)}`; b.style.background = bg; b.style.color = color; }
      if (r) { r.style.width = score + '%'; r.style.background = color; }
      if (c) { c.style.borderTopColor = color; }
    }

    _updateSubLabel() {
      var el = this.shadowRoot.getElementById('overall-sub');
      if (!el) return;
      var project = this._project  || '—';
      var env     = this._envName  || '—';
      el.innerHTML = `Project: <strong>${esc(project)}</strong> · Env: <strong>${esc(env)}</strong> · Last ${this._days} days`;
    }

    _updateSourcePill(type, label) {
      var el = this.shadowRoot.getElementById('source-pill');
      if (!el) return;
      el.textContent = label;
      el.className   = 'source-pill ' + type;
    }

    // ── Visibility helpers ────────────────────────────────────────────────────

    _showDashboard() {
      var d = this.shadowRoot.getElementById('dashboard');
      if (d) d.style.display = 'block';
      this._hideEmptyState();
    }
    _hideDashboard() {
      var d = this.shadowRoot.getElementById('dashboard');
      if (d) d.style.display = 'none';
    }
    _showEmptyState(title, sub) {
      this._hideDashboard();
      var el = this.shadowRoot.getElementById('empty-state');
      var t  = this.shadowRoot.getElementById('empty-title');
      var s  = this.shadowRoot.getElementById('empty-sub');
      if (el) el.style.display = 'flex';
      if (t)  t.textContent    = title;
      if (s)  s.textContent    = sub;
    }
    _hideEmptyState() {
      var el = this.shadowRoot.getElementById('empty-state');
      if (el) el.style.display = 'none';
    }
    _showNoDataState() {
      var project = this._project  || '—';
      var env     = this._envName  || '—';
      this._showEmptyState(
        'No deployment data',
        `No deployments found for "${project} / ${env}" in the last ${this._days} days. Try a wider time range.`
      );
    }

    // ── Loading / status bar helpers ─────────────────────────────────────────

    _setLoadingOverlay(on, msg) {
      var el = this.shadowRoot.getElementById('loading-overlay');
      if (!el) return;
      el.style.display = on ? 'flex' : 'none';
      if (on && msg) el.querySelector('span').textContent = msg;
    }

    _setLoading(on) {
      this._loading = on;
      var overlay = this.shadowRoot.getElementById('loading-overlay');
      var dash    = this.shadowRoot.getElementById('dashboard');
      var btn     = this.shadowRoot.getElementById('refresh-btn');
      var icon    = this.shadowRoot.getElementById('refresh-icon');
      if (overlay) overlay.style.display = on ? 'flex' : 'none';
      if (dash)    dash.style.opacity    = on ? '0.35' : '1';
      if (btn)     btn.disabled          = on || !this._envId;
      if (icon)    icon.className        = on ? 'spinning' : '';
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
      bar.textContent   = msg ? '⚠ ' + msg : '';
    }
    _setInfo(msg) {
      var bar = this.shadowRoot.getElementById('info-bar');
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
