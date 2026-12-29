(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.Claude56Guard = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CONFIG = {
    isPro: false,
    proPriceUsd: 19,
    unlockPrefix: 'CLAUDE56-PRO-'
  };

  // Verified Dec 21, 2026 official Anthropic API pricing ($ per 1M tokens)
  // Cache read = 0.1x input, 5m cache write = 1.25x input (editable in UI)
  // Bedrock global. matches Claude API; Bedrock us. is +10% (per LiteLLM)
  const MODEL_RATES = {
    opus56: { label: 'Claude Opus 5.6', input: 4.0, output: 20.0, cacheWrite: 5.0, cacheRead: 0.4 },
    sonnet56: { label: 'Claude Sonnet 5.6', input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.2 }
  };

  const ROUTE_MULTIPLIERS = {
    anthropic_api: { label: 'Claude API / Bedrock global. (1.0x)', mult: 1.0 },
    bedrock_us: { label: 'AWS Bedrock us. regional (+10%)', mult: 1.1 }
  };

  // Holiday 0.5x quota promo end: 2027-01-03 16:00 PT = 2027-01-04 00:00 UTC = 2027-01-04 08:00 Taipei
  const PROMO_END_ISO = '2027-01-04T00:00:00Z';

  const SAMPLE_CONFIG_JSON = JSON.stringify({
    model: 'claude-opus-5-6',
    speed: 'fast',
    thinking: { type: 'disabled' },
    messages: [
      { role: 'user', content: 'Refactor auth middleware' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '[truncated by proxy]' }, { type: 'text', text: 'Done.' }] }
    ],
    tools: [
      {
        name: 'create_ticket',
        input_schema: {
          type: 'object',
          properties: {
            assignee: { type: 'string', nullable: true }
          }
        }
      }
    ],
    mcpServers: {
      'github:prod': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] }
    },
    orgDataRetentionDays: 0,
    zeroDataRetentionEligible: false,
    effort: 'high',
    autocompact: true
  }, null, 2);

  const SAMPLE_JSONL = [
    JSON.stringify({ timestamp: '2026-12-26T06:10:00Z', sessionId: 'sess-01', isSidechain: false, message: { id: 'msg_01', model: 'claude-sonnet-5-6', usage: { input_tokens: 1800, cache_creation_input_tokens: 24000, cache_read_input_tokens: 85000, output_tokens: 1200 } } }),
    // Duplicate streaming chunk for msg_01 (must dedup and keep last record)
    JSON.stringify({ timestamp: '2026-12-26T06:10:04Z', sessionId: 'sess-01', isSidechain: false, message: { id: 'msg_01', model: 'claude-sonnet-5-6', usage: { input_tokens: 1800, cache_creation_input_tokens: 24000, cache_read_input_tokens: 85000, output_tokens: 2450 } } }),
    JSON.stringify({ timestamp: '2026-12-26T06:18:00Z', sessionId: 'sess-01', isSidechain: true, agentId: 'sub-explore', message: { id: 'msg_02', model: 'claude-sonnet-5-6', usage: { input_tokens: 900, cache_creation_input_tokens: 12000, cache_read_input_tokens: 140000, output_tokens: 3100 } } }),
    JSON.stringify({ timestamp: '2026-12-26T07:05:00Z', sessionId: 'sess-02', isSidechain: false, message: { id: 'msg_03', model: 'claude-opus-5-6', usage: { input_tokens: 3200, cache_creation_input_tokens: 45000, cache_read_input_tokens: 210000, output_tokens: 6800 } } }),
    JSON.stringify({ timestamp: '2026-12-26T07:22:00Z', sessionId: 'sess-02', isSidechain: true, agentId: 'sub-review', message: { id: 'msg_04', model: 'claude-opus-5-6', usage: { input_tokens: 1400, cache_creation_input_tokens: 18000, cache_read_input_tokens: 165000, output_tokens: 4200 } } })
  ].join('\n');

  const SAMPLE_CLAUDE_MD = [
    '# Project Memory',
    '@docs/architecture.md',
    '@docs/api-contracts.md',
    '@docs/database-schema.md',
    '@.claude/style-guide.md',
    '',
    'Always run pytest before committing.'
  ].join('\n');

  function hasKeyRecursive(obj, keyName, valCheck) {
    if (!obj || typeof obj !== 'object') return false;
    if (Array.isArray(obj)) return obj.some(function (x) { return hasKeyRecursive(x, keyName, valCheck); });
    if (Object.prototype.hasOwnProperty.call(obj, keyName)) {
      if (!valCheck || valCheck(obj[keyName])) return true;
    }
    return Object.keys(obj).some(function (k) { return hasKeyRecursive(obj[k], keyName, valCheck); });
  }

  function auditConfig56(rawText) {
    const findings = [];
    let parsed = null;
    try {
      parsed = JSON.parse(rawText);
    } catch (e) {
      return {
        parseError: e.message,
        findings: [{ id: 'json_parse', severity: 'err', title: 'Invalid JSON syntax', detail: e.message }],
        errorCount: 1,
        warnCount: 0
      };
    }

    const modelStr = String(parsed.model || (parsed.env && parsed.env.ANTHROPIC_MODEL) || '').toLowerCase();

    // 1. Modified or truncated conversation history
    if (Array.isArray(parsed.messages)) {
      let histIssue = false;
      parsed.messages.forEach(function (m) {
        if (m && m.role === 'assistant' && Array.isArray(m.content)) {
          m.content.forEach(function (blk) {
            if (blk && blk.type === 'thinking' && (!blk.signature || /truncat|redact|strip/i.test(String(blk.thinking || '')))) {
              histIssue = true;
            }
          });
        }
      });
      if (histIssue) {
        findings.push({
          id: 'history_modified',
          severity: 'err',
          title: '1. Modified or truncated conversation history detected (400 risk)',
          detail: 'Assistant thinking blocks appear truncated or missing signature fields. Claude 5.6 rejects altered/trimmed history that passed on 5.5 — pass unmodified turn blocks.'
        });
      }
    }

    // 2. JSON Schema containing `nullable`
    if (hasKeyRecursive(parsed, 'nullable')) {
      findings.push({
        id: 'schema_nullable',
        severity: 'err',
        title: '2. Tool/output schema uses `nullable` keyword (400 on 5.6)',
        detail: 'Replace `nullable: true` with standard JSON Schema `type: ["string", "null"]` or `anyOf`.'
      });
    }

    // 3. MCP server names containing colons
    const mcpObj = parsed.mcpServers || (parsed.mcp && parsed.mcp.servers) || {};
    const badMcpNames = Object.keys(mcpObj).filter(function (name) { return name.indexOf(':') !== -1; });
    if (badMcpNames.length > 0) {
      findings.push({
        id: 'mcp_colon',
        severity: 'err',
        title: '3. MCP server name contains colon `:` (' + badMcpNames.join(', ') + ')',
        detail: 'Rename MCP servers to use hyphens or underscores (e.g., `github-prod`). Colons trigger HTTP 400 on Claude 5.6.'
      });
    }

    // 4. Org 30-day data retention requirement for Opus 5.6
    if ((parsed.orgDataRetentionDays === 0 || parsed.orgDataRetentionDays === false) && !parsed.zeroDataRetentionEligible) {
      findings.push({
        id: 'data_retention',
        severity: 'err',
        title: '4. Claude API org 30-day data retention not enabled (400 on Opus 5.6)',
        detail: 'Official migration docs require 30-day data retention for Opus 5.6 unless your organization is eligible for Zero Data Retention (ZDR).'
      });
    }

    // 5. Disabling thinking on Sonnet 5.6 / Opus 5.6
    if (parsed.thinking && (parsed.thinking.type === 'disabled' || parsed.thinking === false)) {
      findings.push({
        id: 'thinking_disabled',
        severity: 'err',
        title: '5. Thinking explicitly disabled (`thinking.type: "disabled"`)',
        detail: 'Both Opus 5.6 and Sonnet 5.6 have thinking always enabled; disabling thinking on Sonnet 5.6 returns HTTP 400. Remove the disabled flag and tune `effort` instead.'
      });
    }

    // 6. Sending `speed: "fast"` to Opus 5.6
    if (parsed.speed === 'fast' && (!modelStr || modelStr.indexOf('opus') !== -1)) {
      findings.push({
        id: 'opus_fast',
        severity: 'err',
        title: '6. `speed: "fast"` sent with Opus 5.6 (400 error)',
        detail: 'Remove `speed: "fast"` when targeting Opus 5.6.'
      });
    }

    // Bonus v2.1.354 migration advisory
    if (parsed.effort || parsed.autocompact !== undefined) {
      findings.push({
        id: 'effort_reset',
        severity: 'warn',
        title: 'Claude Code v2.1.354 Migration Note: `/effort` & `/autocompact` reset',
        detail: 'Saved 5.5 `/effort` and `/autocompact` preferences do not carry over to 5.6 — both start at `medium` after upgrading, while hardcoded full model IDs in settings.json stay pinned.'
      });
    }

    if (findings.length === 0) {
      findings.push({
        id: 'all_clear',
        severity: 'ok',
        title: 'No 5.6 breaking 400 patterns detected in this payload',
        detail: 'Checked history blocks, `nullable` schema keys, MCP colons, 30-day retention flags, disabled thinking, and Opus `speed: "fast"`.'
      });
    }

    return {
      parseError: null,
      findings: findings,
      errorCount: findings.filter(function (f) { return f.severity === 'err'; }).length,
      warnCount: findings.filter(function (f) { return f.severity === 'warn'; }).length
    };
  }

  function classifyModel(modelName) {
    const s = String(modelName || '').toLowerCase();
    if (s.indexOf('opus') !== -1) return 'opus56';
    return 'sonnet56';
  }

  function auditJsonlTexts(texts, opts) {
    const routeKey = (opts && opts.routeKey) || 'anthropic_api';
    const mult = (ROUTE_MULTIPLIERS[routeKey] && ROUTE_MULTIPLIERS[routeKey].mult) || 1.0;
    const dedupMap = new Map();
    let rawLines = 0;
    let anonCounter = 0;

    (texts || []).forEach(function (txt) {
      String(txt || '').split(/\r?\n/).forEach(function (line) {
        const trimmed = line.trim();
        if (!trimmed) return;
        let obj;
        try { obj = JSON.parse(trimmed); } catch (e) { return; }
        const msg = obj.message || obj;
        const usage = (msg && msg.usage) || obj.usage;
        if (!usage) return;
        rawLines++;
        const id = (msg && msg.id) || obj.messageId || ('anon_' + (++anonCounter));
        // Community dedup rule: keep last record per message.id
        dedupMap.set(id, {
          id: id,
          model: (msg && msg.model) || obj.model || 'claude-sonnet-5-6',
          isSubagent: Boolean(obj.isSidechain || obj.agentId || obj.parentUuid && obj.type === 'subagent'),
          input: Number(usage.input_tokens) || 0,
          cacheWrite: Number(usage.cache_creation_input_tokens) || 0,
          cacheRead: Number(usage.cache_read_input_tokens) || 0,
          output: Number(usage.output_tokens) || 0
        });
      });
    });

    const totals = {
      rawUsageLines: rawLines,
      dedupMessages: dedupMap.size,
      duplicatesRemoved: Math.max(0, rawLines - dedupMap.size),
      main: { messages: 0, tokens: 0, costUsd: 0 },
      subagent: { messages: 0, tokens: 0, costUsd: 0 },
      inputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      apiEquivalentUsd: 0,
      holidayEffectiveUsd: 0,
      postHolidayEffectiveUsd: 0
    };

    dedupMap.forEach(function (rec) {
      const mKey = classifyModel(rec.model);
      const r = MODEL_RATES[mKey];
      const cost = (
        (rec.input * r.input) +
        (rec.cacheWrite * r.cacheWrite) +
        (rec.cacheRead * r.cacheRead) +
        (rec.output * r.output)
      ) / 1e6 * mult;
      const toks = rec.input + rec.cacheWrite + rec.cacheRead + rec.output;

      totals.inputTokens += rec.input;
      totals.cacheWriteTokens += rec.cacheWrite;
      totals.cacheReadTokens += rec.cacheRead;
      totals.outputTokens += rec.output;
      totals.totalTokens += toks;
      totals.apiEquivalentUsd += cost;

      const bucket = rec.isSubagent ? totals.subagent : totals.main;
      bucket.messages += 1;
      bucket.tokens += toks;
      bucket.costUsd += cost;
    });

    totals.main.costUsd = +totals.main.costUsd.toFixed(4);
    totals.subagent.costUsd = +totals.subagent.costUsd.toFixed(4);
    totals.apiEquivalentUsd = +totals.apiEquivalentUsd.toFixed(4);
    // Holiday 0.5x quota weighting vs post-Jan 3 PT 1.0x normal weighting (2x jump in quota burn)
    totals.holidayEffectiveUsd = +(totals.apiEquivalentUsd * 0.5).toFixed(4);
    totals.postHolidayEffectiveUsd = totals.apiEquivalentUsd;

    return totals;
  }

  function auditClaudeMd(mdText, avgFileTokens) {
    const estPerImport = Math.max(100, Number(avgFileTokens) || 1200);
    const lines = String(mdText || '').split(/\r?\n/);
    const imports = [];
    lines.forEach(function (ln, idx) {
      const m = ln.trim().match(/^@([^\s]+)$/);
      if (m) imports.push({ line: idx + 1, target: m[1] });
    });
    const baseTokens = Math.ceil(String(mdText || '').length / 4);
    const eagerImportTokens = imports.length * estPerImport;
    return {
      baseTokens: baseTokens,
      importCount: imports.length,
      imports: imports,
      estimatedEagerImportTokens: eagerImportTokens,
      totalPerTurnTokens: baseTokens + eagerImportTokens,
      suggestion: imports.length > 0
        ? 'Per official Claude Code memory docs, `@imports` load eagerly every turn and do NOT save context. Move path-specific instructions into `.claude/rules/*.md` with `paths:` frontmatter so they load only when matching files are touched.'
        : 'No eager `@imports` found in this CLAUDE.md snippet.'
    };
  }


  return {
    CONFIG: CONFIG,
    MODEL_RATES: MODEL_RATES,
    ROUTE_MULTIPLIERS: ROUTE_MULTIPLIERS,
    PROMO_END_ISO: PROMO_END_ISO,
    SAMPLE_CONFIG_JSON: SAMPLE_CONFIG_JSON,
    SAMPLE_JSONL: SAMPLE_JSONL,
    SAMPLE_CLAUDE_MD: SAMPLE_CLAUDE_MD,
    auditConfig56: auditConfig56,
    auditJsonlTexts: auditJsonlTexts,
    auditClaudeMd: auditClaudeMd
  };
});

// Browser UI binding
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('DOMContentLoaded', function () {
    const api = window.Claude56Guard;
    if (!api) return;
    const $ = function (id) { return document.getElementById(id); };
    let unlocked = (typeof window !== "undefined" && !!window.CLAUDE56_GUARD_CONFIG && window.CLAUDE56_GUARD_CONFIG.offlinePro === true);
    let lastJsonlRes = null;

    // Tab switching
    document.querySelectorAll('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
        document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('active'); });
        btn.classList.add('active');
        $(btn.getAttribute('data-tab')).classList.add('active');
      });
    });

    function runConfigAudit() {
      const txt = $('cfgInput').value.trim();
      if (!txt) return;
      const res = api.auditConfig56(txt);
      const box = $('cfgResults');
      box.innerHTML = '';
      res.findings.forEach(function (f) {
        const div = document.createElement('div');
        div.className = 'finding ' + f.severity;
        div.innerHTML = '<div class="t">' + f.title + '</div><div class="d">' + f.detail + '</div>';
        box.appendChild(div);
      });
    }

    function drawShareCard(res) {
      const c = $('shareCanvas');
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#0b1020';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = '#12192e';
      ctx.fillRect(28, 28, c.width - 56, c.height - 56);
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 2;
      ctx.strokeRect(28, 28, c.width - 56, c.height - 56);

      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 34px system-ui, sans-serif';
      ctx.fillText('Claude56Guard — Local Offline Token Audit', 56, 92);

      ctx.fillStyle = '#9fb0d6';
      ctx.font = '18px system-ui, sans-serif';
      ctx.fillText('Deduplicated by message.id • Zero Uploads • Main vs Subagent Split', 56, 126);

      const cards = [
        ['Deduplicated Turns', String(res.dedupMessages) + ' (-' + res.duplicatesRemoved + ' dupes)', '#60a5fa'],
        ['Total Tokens', (res.totalTokens / 1e6).toFixed(2) + 'M', '#34d399'],
        ['API-Equiv Cost', '$' + res.apiEquivalentUsd.toFixed(2), '#fbbf24'],
        ['Post-Jan 3 Quota Burn', '2.0x vs Holiday 0.5x', '#f87171']
      ];
      cards.forEach(function (item, i) {
        const x = 56 + i * 218;
        ctx.fillStyle = '#0c1326';
        ctx.fillRect(x, 160, 202, 126);
        ctx.fillStyle = '#9fb0d6';
        ctx.font = '14px system-ui, sans-serif';
        ctx.fillText(item[0], x + 14, 192);
        ctx.fillStyle = item[2];
        ctx.font = 'bold 26px system-ui, sans-serif';
        ctx.fillText(item[1], x + 14, 242);
      });

      ctx.fillStyle = '#cbd5e1';
      ctx.font = '17px system-ui, sans-serif';
      ctx.fillText('Main Agent: ' + res.main.messages + ' msgs ($' + res.main.costUsd.toFixed(2) + ')   |   Subagents: ' + res.subagent.messages + ' msgs ($' + res.subagent.costUsd.toFixed(2) + ')', 56, 336);
      ctx.fillText('Holiday 0.5x quota ends Jan 3, 2027 16:00 PT (Jan 4, 08:00 UTC+8).', 56, 372);

      if (!unlocked) {
        ctx.fillStyle = 'rgba(148,163,184,0.55)';
        ctx.font = 'bold 16px system-ui, sans-serif';
        ctx.fillText('Generated locally with Claude56Guard (Free) — Unlock Pro for unwatermarked PNG', 56, 428);
      }
    }

    function runJsonlAudit(texts) {
      const routeKey = $('optRoute').value;
      const holidayPct = Math.max(0, Math.min(200, parseFloat($('optHolidayPct').value) || 60));
      const res = api.auditJsonlTexts(texts, { routeKey: routeKey });
      lastJsonlRes = res;

      $('stMsgs').textContent = res.dedupMessages + ' (-' + res.duplicatesRemoved + ' dup)';
      $('stTokens').textContent = (res.totalTokens / 1e6).toFixed(3) + 'M';
      $('stApiCost').textContent = '$' + res.apiEquivalentUsd.toFixed(2);
      $('stMainSub').textContent = '$' + res.main.costUsd.toFixed(2) + ' / $' + res.subagent.costUsd.toFixed(2);
      $('stSnapback').textContent = (holidayPct * 2).toFixed(0) + '% of limit';

      drawShareCard(res);
    }

    function runMdAudit() {
      const txt = $('mdInput').value;
      const avg = parseInt($('optAvgImportTok').value, 10) || 1200;
      const res = api.auditClaudeMd(txt, avg);
      $('mdSummary').innerHTML =
        '<div class="finding ' + (res.importCount > 0 ? 'warn' : 'ok') + '">' +
        '<div class="t">Found ' + res.importCount + ' eager `@imports` (~' + res.totalPerTurnTokens.toLocaleString() + ' est. tokens loaded every turn)</div>' +
        '<div class="d">' + res.suggestion + '</div></div>' +
        (res.imports.length ? '<p style="font-size:12.5px;color:#9fb0d6;margin-top:8px;">Imported files: ' + res.imports.map(function (i) { return '<code>@' + i.target + '</code> (L' + i.line + ')'; }).join(', ') + '</p>' : '');
    }

    $('btnCfgSample').addEventListener('click', function () {
      $('cfgInput').value = api.SAMPLE_CONFIG_JSON;
      runConfigAudit();
    });
    $('btnCfgRun').addEventListener('click', runConfigAudit);

    $('btnJsonlSample').addEventListener('click', function () {
      $('jsonlInput').value = api.SAMPLE_JSONL;
      runJsonlAudit([api.SAMPLE_JSONL]);
    });
    $('btnJsonlRun').addEventListener('click', function () {
      runJsonlAudit([$('jsonlInput').value]);
    });
    $('optRoute').addEventListener('change', function () {
      if ($('jsonlInput').value.trim()) runJsonlAudit([$('jsonlInput').value]);
    });
    $('optHolidayPct').addEventListener('change', function () {
      if ($('jsonlInput').value.trim()) runJsonlAudit([$('jsonlInput').value]);
    });

    $('jsonlFiles').addEventListener('change', function () {
      const files = Array.from(this.files || []);
      if (!files.length) return;
      const allowed = unlocked ? files : files.slice(0, 1);
      if (!unlocked && files.length > 1) {
        $('pro-feature-note').textContent = 'Free tier audits 1 JSONL file at a time (loaded first file). Unlock Pro for folder batch mode.';
      }
      Promise.all(allowed.map(function (f) { return f.text(); })).then(function (texts) {
        $('jsonlInput').value = texts[0] || '';
        runJsonlAudit(texts);
      });
    });

    $('btnDownloadPng').addEventListener('click', function () {
      if (!lastJsonlRes) return;
      const a = document.createElement('a');
      a.download = unlocked ? 'claude56-audit-pro.png' : 'claude56-audit-free.png';
      a.href = $('shareCanvas').toDataURL('image/png');
      a.click();
    });

    $('btnMdSample').addEventListener('click', function () {
      $('mdInput').value = api.SAMPLE_CLAUDE_MD;
      runMdAudit();
    });
    $('btnMdRun').addEventListener('click', runMdAudit);


  });
}

;(function () {
  function renderProPurchase() {
    var cfg = window.CLAUDE56_GUARD_CONFIG || {};
    var box = document.getElementById("pro-purchase");
    if (!box) return;
    var price = cfg.proPriceLabel || ("$" + (cfg.proPriceUsd || cfg.priceUsd));
    if (!/one[ -]?time/i.test(price)) price += " one-time";
    document.getElementById("pro-purchase-price").textContent = price;
    var target = document.getElementById("pro-checkout");
    target.textContent = "";
    var url = typeof cfg.checkoutUrl === "string" ? cfg.checkoutUrl.trim() : "";
    if (url && /^https:\/\//i.test(url)) {
      var link = document.createElement("a");
      link.id = "pro-get-link";
      link.className = "btn";
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Get Pro";
      target.appendChild(link);
    } else {
      target.textContent = "Coming soon on SellApp";
    }
    if (cfg.offlinePro === true) {
      target.textContent = "You are using the Pro offline package.";
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", renderProPurchase);
  else renderProPurchase();
})();
