// _tokens_providers.js — Provider catalog, real connection detection, and
// automatic quota/usage sync for app.tokens@full.
//
// Strictly capability-gated (works on Android, iOS, Kindle, and host preview).
// Never assumes disconnected services exist; only surfaces connected/added ones.

var _AGENTS = null;
try { _AGENTS = require('_agents'); } catch (_) {}
var _PROC = null;
try { _PROC = require('_proc'); } catch (_) {}

var HOUR_MS = 3600000;
var DAY_MS = 86400000;

var AGY_USAGE_FILE = 'tokens_agy_usage.json';
var AGY_TIMEOUT_SEC = 45;

var CYCLE_SPAN_MS = {
  '5h': 5 * HOUR_MS,
  'day': DAY_MS,
  'week': 7 * DAY_MS,
  'month': 30 * DAY_MS
};

var CATALOG = [
  {
    id: 'antigravity',
    name: 'Antigravity (Google)',
    shortName: 'Agy',
    kind: 'cli',
    autoSync: 'Live weekly & 5h quota via agy usage',
    connectCmd: 'agy login',
    connectHint: 'Sign in with Antigravity in Terminal to pull live Gemini and 3P quota limits and exact reset times automatically.',
    preset: { key: 'antigravity', name: 'Antigravity', plan: 'Google', unit: 'pct', limit: 100, cycle: 'week', localSource: 'antigravity' }
  },
  {
    id: 'claude',
    name: 'Claude (Anthropic)',
    shortName: 'Claude',
    kind: 'cli',
    autoSync: 'Live OAuth quota + Claude Code session logs',
    connectCmd: 'claude',
    connectHint: 'Sign in to Claude Code in Terminal. Tokens will automatically pull your 5-hour/weekly quota and local session usage.',
    preset: { key: 'claude', name: 'Claude', plan: 'Anthropic', unit: 'tokens', limit: 5000000, cycle: 'week', localSource: 'claude' }
  },
  {
    id: 'openai',
    name: 'OpenAI (Codex)',
    shortName: 'OpenAI',
    kind: 'cli',
    autoSync: 'Codex rate limits + session token logs',
    connectCmd: 'codex login',
    connectHint: 'Sign in to OpenAI Codex in Terminal. Tokens automatically reads your rate-limit windows and session token usage.',
    preset: { key: 'openai', name: 'OpenAI', plan: 'ChatGPT / Codex', unit: 'tokens', limit: 5000000, cycle: 'week', localSource: 'codex' }
  },
  {
    id: 'gemini_cli',
    name: 'Google Gemini CLI',
    shortName: 'Gemini CLI',
    kind: 'cli',
    autoSync: 'Local Gemini CLI chat token logs',
    connectCmd: 'gemini',
    connectHint: 'Track standalone Gemini CLI chat logs from ~/.gemini/tmp. Enable if you use the Gemini CLI alongside or instead of Antigravity.',
    preset: { key: 'gemini_cli', name: 'Gemini CLI', plan: 'Google AI', unit: 'tokens', limit: 10000000, cycle: 'month', localSource: 'gemini_cli' }
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    shortName: 'OpenRouter',
    kind: 'apikey',
    autoSync: 'Live USD credit limit & spend via API',
    keyPlaceholder: 'sk-or-v1-...',
    connectHint: 'Paste your OpenRouter API key to pull live spend and credit limits directly from OpenRouter over HTTPS.',
    preset: { key: 'openrouter', name: 'OpenRouter', plan: 'API Credits', unit: 'usd', limit: 20, cycle: 'month', localSource: 'openrouter' }
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    shortName: 'DeepSeek',
    kind: 'apikey',
    autoSync: 'Live account balance via API',
    keyPlaceholder: 'sk-...',
    connectHint: 'Paste your DeepSeek API key to pull your live credit balance directly from DeepSeek over HTTPS.',
    preset: { key: 'deepseek', name: 'DeepSeek', plan: 'API Credits', unit: 'usd', limit: 20, cycle: 'month', localSource: 'deepseek' }
  },
  {
    id: 'grok',
    name: 'Grok (xAI)',
    shortName: 'Grok',
    kind: 'cli',
    autoSync: 'Weekly local tokens from Grok Build sessions',
    connectCmd: 'grok login --device-auth',
    connectHint: 'Sign in to Grok Build in Terminal. Tokens counts completed turns on this device. Use /usage in Grok for plan limits.',
    preset: { key: 'grok', name: 'Grok', plan: 'xAI / SuperGrok', unit: 'tokens', limit: 2000000, cycle: 'day', localSource: 'none' }
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    shortName: 'Perplexity',
    kind: 'manual',
    autoSync: 'Manual query & pacing tracker',
    connectHint: 'Track daily Pro query allocations and reset pacing manually.',
    preset: { key: 'perplexity', name: 'Perplexity', plan: 'Pro Queries', unit: 'msgs', limit: 300, cycle: 'day', localSource: 'none' }
  }
];

function catalogById(id) {
  for (var i = 0; i < CATALOG.length; i++) {
    if (CATALOG[i].id === id) return CATALOG[i];
  }
  return null;
}

// ---- Safe host path & filesystem helpers ----

function homeDir(env) {
  if (env && env.system && env.system.platform === 'ios' && typeof env.system.homeDirectory === 'string') {
    return env.system.homeDirectory.replace(/\/+$/, '');
  }
  if (typeof VIBE_HOME === 'string' && VIBE_HOME) return VIBE_HOME.replace(/\/+$/, '');
  return '';
}

function dataDir() {
  if (typeof VIBE_DATA === 'string' && VIBE_DATA) return VIBE_DATA.replace(/\/+$/, '');
  return '';
}

// Agent descriptor, or null when _agents does not know the provider on this
// host (Grok until its descriptor lands, everything on iOS but Claude/Codex).
function descriptor(env, id) {
  if (!_AGENTS || !_AGENTS.descriptor) return null;
  try { return _AGENTS.descriptor(env, id) || null; } catch (_) { return null; }
}

function sessionsDir(env, id) {
  var d = descriptor(env, id);
  return d && typeof d.sessionsDir === 'string' ? d.sessionsDir : null;
}

function dirname(path) {
  var i = typeof path === 'string' ? path.lastIndexOf('/') : -1;
  return i > 0 ? path.slice(0, i) : null;
}

// The dir the agent CLIs are installed in ($PREFIX/bin on Android), taken from
// whichever descriptor names a binary.
function agentBinDir(env) {
  var ids = ['antigravity', 'fx', 'claude', 'codex', 'grok'];
  for (var i = 0; i < ids.length; i++) {
    var d = descriptor(env, ids[i]);
    if (d && d.bin) return dirname(d.bin);
  }
  return null;
}

function agentBin(env, id, name) {
  var d = descriptor(env, id);
  if (d && d.bin) return fileExists(env, d.bin) ? d.bin : null;
  var dir = agentBinDir(env);
  return dir && fileExists(env, dir + '/' + name) ? dir + '/' + name : null;
}

function fileExists(env, absPath) {
  if (!env || !absPath) return false;
  try {
    if (env.fileExists) return !!env.fileExists(absPath);
  } catch (_) {}
  try {
    if (env.fs && env.fs.stat) return !!env.fs.stat(absPath);
  } catch (_) {}
  return false;
}

function readAbsText(env, absPath, maxBytes) {
  if (!env || !absPath || !env.fs) return null;
  try {
    if (env.fs.readAbs) {
      var s = env.fs.readAbs(absPath);
      if (typeof s === 'string') return s;
    }
  } catch (_) {}
  try {
    if (env.fs.readHead) {
      var h = env.fs.readHead(absPath, maxBytes || 65536);
      if (typeof h === 'string') return h;
    }
  } catch (_) {}
  return null;
}

function readDataText(env, relName) {
  if (!env || !relName || !env.fs) return null;
  try {
    if (env.fs.read) {
      var s = env.fs.read(relName);
      if (typeof s === 'string') return s;
    }
  } catch (_) {}
  return readAbsText(env, dataDir() + '/' + relName, 131072);
}

function readJsonAbs(env, absPath) {
  var raw = readAbsText(env, absPath, 65536);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function readJsonData(env, relName) {
  var raw = readDataText(env, relName);
  if (!raw) return null;
  return parseLooseJson(raw);
}

function parseLooseJson(raw) {
  if (!raw || typeof raw !== 'string') return null;
  var trimmed = raw.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch (_) {}
  // Strip any stray leading log lines before the first JSON object.
  var idx = trimmed.indexOf('{');
  var end = trimmed.lastIndexOf('}');
  if (idx >= 0 && end > idx) {
    try { return JSON.parse(trimmed.slice(idx, end + 1)); } catch (_) {}
  }
  return null;
}

function agyBinaryPath(env) { return agentBin(env, 'antigravity', 'agy'); }
function claudeBinaryPath(env) { return agentBin(env, 'claude', 'claude'); }
function codexBinaryPath(env) { return agentBin(env, 'codex', 'codex'); }

function collectFiles(env, dir, ext, minMtime, maxDepth, out, limit) {
  if (!dir || maxDepth < 0 || !env || !env.fs || !env.fs.readDirStat) return;
  if (limit && out.length >= limit) return;
  var ents = null;
  try { ents = env.fs.readDirStat(dir); } catch (_) { return; }
  if (!ents || !ents.length) return;
  for (var i = 0; i < ents.length; i++) {
    if (limit && out.length >= limit) return;
    var e = ents[i];
    if (!e || !e.name || e.name.charAt(0) === '.') continue;
    var full = dir + '/' + e.name;
    if (e.isDir) {
      if (maxDepth > 0) collectFiles(env, full, ext, minMtime, maxDepth - 1, out, limit);
    } else if ((!ext || e.name.slice(-ext.length) === ext) && (e.mtime || 0) >= minMtime) {
      out.push({ path: full, name: e.name, mtime: e.mtime || 0, size: e.size || 0 });
    }
  }
}

function hasAnyFiles(env, dir, ext, maxDepth) {
  var found = [];
  collectFiles(env, dir, ext, 0, maxDepth, found, 1);
  return found.length > 0;
}

// ---- Connection Detection ----

function readGoogleAccount(env, home) {
  var g = readJsonAbs(env, home + '/.gemini/google_accounts.json');
  if (g && typeof g.active === 'string' && g.active.trim()) return g.active.trim();
  return '';
}

// Only read when syncing; detection checks that the file exists.
function claudeCredsPath(home) { return home + '/.claude/.credentials.json'; }

function readClaudeCreds(env, home) {
  var c = readJsonAbs(env, claudeCredsPath(home));
  if (c && c.claudeAiOauth && typeof c.claudeAiOauth.accessToken === 'string' && c.claudeAiOauth.accessToken) {
    return c.claudeAiOauth;
  }
  return null;
}

function readClaudeAccount(env, home) {
  var cfg = readJsonAbs(env, home + '/.claude.json');
  if (cfg && cfg.oauthAccount && typeof cfg.oauthAccount === 'object') {
    return cfg.oauthAccount.emailAddress || cfg.oauthAccount.accountUuid || 'signed in';
  }
  return '';
}

function findCodexAuth(env, home) {
  var codexHome = (_AGENTS && _AGENTS.codexHome && _AGENTS.codexHome(env)) ||
    dirname(sessionsDir(env, 'codex'));
  var paths = [];
  if (codexHome) paths.push(codexHome + '/auth.json');
  if (home) paths.push(home + '/.codex/auth.json');
  for (var i = 0; i < paths.length; i++) {
    if (fileExists(env, paths[i])) return paths[i];
  }
  return null;
}

function countGeminiChats(env, home) {
  var tmpDir = home + '/.gemini/tmp';
  var files = [];
  collectFiles(env, tmpDir, '.json', 0, 4, files, 30);
  var count = 0;
  for (var i = 0; i < files.length; i++) {
    if (files[i].path.indexOf('/chats/') >= 0) count++;
  }
  return count;
}

function detectAll(env, state, apiKeys) {
  var home = homeDir(env);
  var res = {};
  var googleAcct = readGoogleAccount(env, home);
  apiKeys = apiKeys || {};
  var enabled = (state && state.enabledServices) || {};
  var providers = (state && state.providers) || [];

  function hasManualProvider(serviceId) {
    for (var i = 0; i < providers.length; i++) {
      if (providers[i].serviceId === serviceId || providers[i].id === serviceId) return true;
    }
    return false;
  }

  // 1. Antigravity (Google)
  var agyBin = agyBinaryPath(env);
  var agyToken = fileExists(env, home + '/.gemini/antigravity-cli/antigravity-oauth-token');
  var agyCache = fileExists(env, dataDir() + '/' + AGY_USAGE_FILE);
  var agyConnected = agyToken || (!!agyBin && agyCache);
  res.antigravity = {
    id: 'antigravity',
    installed: !!agyBin,
    authenticated: agyToken,
    connected: agyConnected,
    account: googleAcct,
    bin: agyBin,
    detail: agyConnected
      ? ('Connected' + (googleAcct ? ' · ' + googleAcct : '') + ' · Live quota via agy usage')
      : (agyBin ? 'CLI installed · Not signed in' : 'Antigravity CLI not installed')
  };

  // 2. Claude (Anthropic)
  var claudeBin = claudeBinaryPath(env);
  var claudeCreds = !!home && fileExists(env, claudeCredsPath(home));
  var claudeAcct = readClaudeAccount(env, home);
  var claudeDir = sessionsDir(env, 'claude');
  var claudeLogs = hasAnyFiles(env, claudeDir, '.jsonl', 2);
  var claudeAuth = !!claudeCreds || !!claudeAcct;
  var claudeConnected = claudeAuth || claudeLogs;
  res.claude = {
    id: 'claude',
    installed: !!claudeBin,
    authenticated: claudeAuth,
    connected: claudeConnected,
    hasOAuthToken: !!claudeCreds,
    hasLogs: claudeLogs,
    account: claudeAcct,
    bin: claudeBin,
    detail: claudeConnected
      ? ('Connected' + (claudeAcct ? ' · ' + claudeAcct : '') + (claudeCreds ? ' · Live OAuth + logs' : ' · Local session logs'))
      : (claudeBin ? 'Not signed in · Connect in Terminal' : 'Not installed · Connect CLI or track manually')
  };

  // 3. OpenAI (Codex)
  var codexBin = codexBinaryPath(env);
  var codexAuth = findCodexAuth(env, home);
  var codexDir = sessionsDir(env, 'codex');
  var codexLogs = hasAnyFiles(env, codexDir, '.jsonl', 4);
  var codexConnected = !!codexAuth || codexLogs;
  res.openai = {
    id: 'openai',
    installed: !!codexBin,
    authenticated: !!codexAuth,
    connected: codexConnected,
    hasLogs: codexLogs,
    account: '',
    bin: codexBin,
    detail: codexConnected
      ? 'Connected · Codex rate limits + session logs'
      : (codexBin ? 'Not signed in · Connect in Terminal' : 'Not installed · Connect CLI or track manually')
  };

  // 4. Google Gemini CLI
  var geminiOAuth = fileExists(env, home + '/.gemini/oauth_creds.json') || !!googleAcct;
  var geminiChats = countGeminiChats(env, home);
  var geminiConnected = (geminiOAuth && geminiChats > 0) || !!enabled.gemini_cli;
  res.gemini_cli = {
    id: 'gemini_cli',
    installed: geminiOAuth || (typeof VIBE_ROOT === 'string' && fileExists(env, VIBE_ROOT + '/gemini-wrapper')),
    authenticated: geminiOAuth,
    connected: geminiConnected,
    chatCount: geminiChats,
    account: googleAcct,
    detail: geminiConnected
      ? ('Connected' + (googleAcct ? ' · ' + googleAcct : '') + ' · ' + geminiChats + ' chat log' + (geminiChats === 1 ? '' : 's'))
      : (geminiOAuth
          ? ('Signed in' + (googleAcct ? ' (' + googleAcct + ')' : '') + ' · 0 local chats')
          : 'Not signed in · Local Gemini CLI logs')
  };

  // 5. OpenRouter (API key)
  var orKey = typeof apiKeys.openrouter === 'string' && apiKeys.openrouter.trim().length > 0;
  res.openrouter = {
    id: 'openrouter',
    installed: true,
    authenticated: orKey,
    connected: orKey,
    hasApiKey: orKey,
    detail: orKey ? 'Connected via API key · Live HTTPS spend & limit' : 'API key · Live USD spend & credit limit'
  };

  // 6. DeepSeek (API key)
  var dsKey = typeof apiKeys.deepseek === 'string' && apiKeys.deepseek.trim().length > 0;
  res.deepseek = {
    id: 'deepseek',
    installed: true,
    authenticated: dsKey,
    connected: dsKey,
    hasApiKey: dsKey,
    detail: dsKey ? 'Connected via API key · Live HTTPS balance' : 'API key · Live account credit balance'
  };

  // Grok Build is optional: without a grok descriptor in _agents it stays inert.
  var grok = descriptor(env, 'grok');
  var installed = !!(grok && grok.bin && fileExists(env, grok.bin));
  var local = installed && !!grok.sessionsDir && fileExists(env, grok.sessionsDir);
  res.grok = {
    id: 'grok', installed: installed, connected: local, supported: !!grok,
    detail: local ? 'Grok Build · Local token usage' :
      (installed ? 'CLI installed · Sign in to Grok' : 'Grok Build not installed')
  };
  res.perplexity = {
    id: 'perplexity',
    installed: false,
    authenticated: false,
    connected: hasManualProvider('perplexity'),
    detail: hasManualProvider('perplexity') ? 'Tracked manually' : 'Manual query & pacing tracker'
  };

  return res;
}

// Grok persists a session total plus turn deltas. A resumed session can
// span weeks and a fork copies the parent's turns, including their timestamps.
function scanGrokTokens(env, start, now) {
  var root = sessionsDir(env, 'grok');
  var files = [], seen = Object.create(null);
  var result = { tokens: 0, input: 0, output: 0, turns: 0, partial: false };
  if (!root) return result;
  collectFiles(env, root, 'usage.json', start, 2, files);
  files.forEach(function(f) {
    if (f.name !== 'usage.json') return;
    var usage;
    try { usage = JSON.parse(readAbsText(env, f.path, 2097152)); } catch (_) {}
    if (!usage || !Array.isArray(usage.turns)) { result.partial = true; return; }
    usage.turns.forEach(function(t) {
      var at = t && Date.parse(t.endedAt);
      if (!t || !isFinite(at) || typeof t.totalTokens !== 'number' || t.totalTokens < 0) {
        result.partial = true;
        return;
      }
      if (at < start || at > now) return;
      var key = [t.endedAt, t.turnNumber, t.totalTokens, t.inputTokens, t.outputTokens].join('|');
      if (seen[key]) return;
      seen[key] = true;
      result.tokens += t.totalTokens;
      result.input += Number(t.inputTokens) || 0;
      result.output += Number(t.outputTokens) || 0;
      result.turns++;
      if (t.usageIsIncomplete) result.partial = true;
    });
  });
  return result;
}

// ---- Antigravity (`agy usage --json`) background run + parser ----

function normalizeWindow(w, idOrName) {
  var s = String(w || '').toLowerCase();
  var n = String(idOrName || '').toLowerCase();
  if (s === '5h' || s.indexOf('5') >= 0 || n.indexOf('5h') >= 0 || n.indexOf('five hour') >= 0) return '5h';
  if (s === 'daily' || s === 'day' || n.indexOf('daily') >= 0) return 'day';
  if (s === 'monthly' || s === 'month' || n.indexOf('monthly') >= 0) return 'month';
  return 'week';
}

function shortAgyGroupName(groupName) {
  var g = String(groupName || '').trim();
  var low = g.toLowerCase();
  if (low.indexOf('gemini') >= 0) return 'Agy · Gemini';
  if (low.indexOf('claude') >= 0 && low.indexOf('gpt') >= 0) return 'Agy · Claude & GPT';
  if (!g) return 'Antigravity';
  return 'Agy · ' + g.replace(/\s+models?$/i, '');
}

function parseAgyUsage(rawObj, nowMs) {
  if (!rawObj || typeof rawObj !== 'object') return [];
  var out = [];
  var groups = rawObj.command && rawObj.command.data && Array.isArray(rawObj.command.data.groups)
    ? rawObj.command.data.groups
    : null;

  if (groups && groups.length) {
    for (var gi = 0; gi < groups.length; gi++) {
      var g = groups[gi];
      if (!g || !Array.isArray(g.buckets)) continue;
      var baseName = shortAgyGroupName(g.name);
      var modelsDesc = String(g.description || '').replace(/^Models within this group:\s*/i, '').trim();
      for (var bi = 0; bi < g.buckets.length; bi++) {
        var b = g.buckets[bi];
        if (!b || typeof b.remaining_fraction !== 'number') continue;
        var remFrac = Math.max(0, Math.min(1, b.remaining_fraction));
        var usedPct = Math.round((1 - remFrac) * 1000) / 10;
        var cycle = normalizeWindow(b.window, b.id || b.name);
        var spanMs = CYCLE_SPAN_MS[cycle] || (7 * DAY_MS);
        var resetMs = b.reset_time ? Date.parse(b.reset_time) : NaN;
        var resetKnown = isFinite(resetMs) && resetMs > 0;
        var bid = b.id || ((g.name || 'g') + '-' + cycle).toLowerCase().replace(/[^a-z0-9]+/g, '-');
        out.push({
          id: 'agy:' + bid,
          serviceId: 'antigravity',
          serviceName: 'Antigravity (Google)',
          auto: true,
          source: 'agy_live',
          sourceLabel: 'agy usage',
          name: baseName,
          plan: modelsDesc || 'Google Antigravity',
          bucketDesc: b.description || '',
          unit: 'pct',
          limit: 100,
          manualUsed: 0,
          autoUsed: usedPct,
          remainingFraction: remFrac,
          cycle: cycle,
          resetKnown: resetKnown,
          cycleStart: resetKnown ? (resetMs - spanMs) : 0,
          cycleEnd: resetKnown ? resetMs : 0,
          lastSyncedAt: nowMs,
          logs: [],
          history: []
        });
      }
    }
    return out;
  }

  // Fallback: parse TSV response string if structured command.data.groups is absent.
  if (typeof rawObj.response === 'string' && rawObj.response.trim()) {
    var lines = rawObj.response.split('\n');
    for (var li = 0; li < lines.length; li++) {
      var cols = lines[li].split('\t');
      if (cols.length < 3) continue;
      var pctMatch = /([0-9]+(?:\.[0-9]+)?)\s*%/.exec(cols[2]);
      if (!pctMatch) continue;
      var remP = Math.max(0, Math.min(100, parseFloat(pctMatch[1])));
      var cyc = normalizeWindow('', cols[1]);
      var sp = CYCLE_SPAN_MS[cyc] || (7 * DAY_MS);
      var rMs = cols[3] ? Date.parse(cols[3].trim()) : NaN;
      var rKnown = isFinite(rMs) && rMs > 0;
      var slug = (cols[0] + '-' + cyc).toLowerCase().replace(/[^a-z0-9]+/g, '-');
      out.push({
        id: 'agy:' + slug,
        serviceId: 'antigravity',
        serviceName: 'Antigravity (Google)',
        auto: true,
        source: 'agy_live',
        sourceLabel: 'agy usage',
        name: shortAgyGroupName(cols[0]),
        plan: 'Google Antigravity',
        bucketDesc: '',
        unit: 'pct',
        limit: 100,
        manualUsed: 0,
        autoUsed: Math.round((100 - remP) * 10) / 10,
        remainingFraction: remP / 100,
        cycle: cyc,
        resetKnown: rKnown,
        cycleStart: rKnown ? (rMs - sp) : 0,
        cycleEnd: rKnown ? rMs : 0,
        lastSyncedAt: nowMs,
        logs: [],
        history: []
      });
    }
  }
  return out;
}

function readCachedAgyUsage(env, nowMs) {
  var obj = readJsonData(env, AGY_USAGE_FILE);
  if (!obj) return null;
  var items = parseAgyUsage(obj, nowMs);
  if (!items.length) return null;
  var mtime = nowMs;
  try {
    var st = env.fs && env.fs.stat ? env.fs.stat(AGY_USAGE_FILE) : null;
    if (st && st.mtime) mtime = st.mtime;
  } catch (_) {}
  for (var i = 0; i < items.length; i++) items[i].lastSyncedAt = mtime;
  return { items: items, mtime: mtime };
}

// Run `agy usage --json` through lib/_proc.js (one run at a time, killed
// after AGY_TIMEOUT_SEC). cb(err) when it ends: null = the cache file is fresh.
// Returns false when it could not start (no JNI, no agy, already running).
function startAgyUsageRefresh(env, cb) {
  if (!_PROC || !_PROC.available(env)) return false;
  var agyBin = agyBinaryPath(env);
  var out = dataDir();
  if (!agyBin || !out) return false;
  out += '/' + AGY_USAGE_FILE;
  var binDir = dirname(agyBin);
  var bash = binDir + '/bash';
  return _PROC.run(env, 'tokens-agy-usage', {
    argv: [agyBin, 'usage', '--json'],
    out: out,
    timeoutSec: AGY_TIMEOUT_SEC,
    shell: fileExists(env, bash) ? bash : '/system/bin/sh',
    path: binDir,
    vars: { HOME: homeDir(env) }
  }, function(err, rc) {
    if (err) return cb(err);
    if (rc === 0) return cb(null);
    if (rc === 137) return cb('timed out');
    var msg = readAbsText(env, out + '.err', 2048);
    msg = msg ? String(msg).replace(/[^A-Za-z0-9 ._:\/-]+/g, ' ').trim().slice(0, 60) : '';
    cb(msg || ('exit ' + rc));
  });
}

function agyRefreshBusy() {
  return !!(_PROC && _PROC.busy('tokens-agy-usage'));
}

// ---- Claude OAuth HTTP Quota + Local JSONL Sync ----

function fetchClaudeOAuthUsage(env, nowMs, cb) {
  if (!env || typeof env.http !== 'function') { cb(null); return; }
  var creds = readClaudeCreds(env, homeDir(env));
  if (!creds || !creds.accessToken) { cb(null); return; }
  httpSafe(env, 'https://api.anthropic.com/api/oauth/usage', {
    headers: {
      'Authorization': 'Bearer ' + creds.accessToken,
      'anthropic-beta': 'oauth-2025-04-20',
      'User-Agent': 'berrry-tokens/1.0'
    }
  }, function(res) {
    if (!res || res.error || !res.json || res.status < 200 || res.status >= 300) {
      cb(null);
      return;
    }
    var d = res.json;
    var items = [];
    var specs = [
      { key: 'five_hour', id: 'claude:5h', name: 'Claude · 5h', cycle: '5h', span: 5 * HOUR_MS },
      { key: 'seven_day', id: 'claude:7d', name: 'Claude · Weekly', cycle: 'week', span: 7 * DAY_MS }
    ];
    for (var i = 0; i < specs.length; i++) {
      var sp = specs[i];
      var b = d[sp.key];
      if (!b || typeof b.utilization !== 'number') continue;
      var usedPct = Math.max(0, Math.min(100, Math.round(b.utilization * 10) / 10));
      var resetMs = b.resets_at ? Date.parse(b.resets_at) : NaN;
      var resetKnown = isFinite(resetMs) && resetMs > 0;
      items.push({
        id: sp.id,
        serviceId: 'claude',
        serviceName: 'Claude (Anthropic)',
        auto: true,
        source: 'claude_oauth',
        sourceLabel: 'Claude OAuth API',
        name: sp.name,
        plan: 'Claude Code',
        bucketDesc: '',
        unit: 'pct',
        limit: 100,
        manualUsed: 0,
        autoUsed: usedPct,
        cycle: sp.cycle,
        resetKnown: resetKnown,
        cycleStart: resetKnown ? (resetMs - sp.span) : 0,
        cycleEnd: resetKnown ? resetMs : 0,
        lastSyncedAt: nowMs,
        logs: [],
        history: []
      });
    }
    cb(items.length ? items : null);
  });
}

function scanClaudeTokens(env, sinceMs) {
  var dir = sessionsDir(env, 'claude');
  if (!dir || !env.fs || !env.fs.readTail) return { tokens: 0, files: 0 };
  var files = [];
  collectFiles(env, dir, '.jsonl', sinceMs, 2, files, 40);
  files.sort(function(a, b) { return b.mtime - a.mtime; });
  if (files.length > 20) files.length = 20;

  var total = 0, matched = 0;
  for (var i = 0; i < files.length; i++) {
    var raw = null;
    try { raw = env.fs.readTail(files[i].path, 131072); } catch (_) { continue; }
    if (!raw) continue;
    var lines = raw.split('\n');
    var fileTokens = 0;
    for (var j = 0; j < lines.length; j++) {
      var line = lines[j];
      if (!line || line.indexOf('usage') < 0) continue;
      try {
        var obj = JSON.parse(line);
        var ts = obj.timestamp ? Date.parse(obj.timestamp) : files[i].mtime;
        if (isFinite(ts) && ts < sinceMs) continue;
        var u = (obj.message && obj.message.usage) || obj.usage;
        if (u && typeof u === 'object') {
          fileTokens += (u.input_tokens || 0) + (u.output_tokens || 0) +
                        (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
        }
      } catch (_) {}
    }
    if (fileTokens > 0) {
      total += fileTokens;
      matched++;
    }
  }
  return { tokens: total, files: matched };
}

// ---- OpenAI Codex Rate Limits + Token Sync ----

function scanCodexData(env, sinceMs, nowMs) {
  var dir = sessionsDir(env, 'codex');
  if (!dir || !env.fs || !env.fs.readTail) return { tokens: 0, files: 0, rateLimits: null };
  var files = [];
  collectFiles(env, dir, '.jsonl', sinceMs, 4, files, 40);
  files.sort(function(a, b) { return b.mtime - a.mtime; });
  if (files.length > 20) files.length = 20;

  var total = 0, matched = 0;
  var latestRL = null, latestRLTs = 0;

  for (var i = 0; i < files.length; i++) {
    var raw = null;
    try { raw = env.fs.readTail(files[i].path, 131072); } catch (_) { continue; }
    if (!raw) continue;
    var lines = raw.split('\n');
    var maxTotal = 0, sumDelta = 0;
    for (var j = 0; j < lines.length; j++) {
      var line = lines[j];
      if (!line || (line.indexOf('token') < 0 && line.indexOf('usage') < 0 && line.indexOf('rate_limit') < 0)) continue;
      try {
        var obj = JSON.parse(line);
        var ts = obj.timestamp ? Date.parse(obj.timestamp) : files[i].mtime;
        var payload = obj.payload || obj;
        if (payload && payload.rate_limits && typeof payload.rate_limits === 'object') {
          var rts = isFinite(ts) ? ts : files[i].mtime;
          if (rts >= latestRLTs) {
            latestRLTs = rts;
            latestRL = payload.rate_limits;
          }
        }
        if (isFinite(ts) && ts < sinceMs) continue;
        var info = payload && payload.info;
        var tu = info && info.total_token_usage;
        if (tu && typeof tu.total_tokens === 'number') {
          if (tu.total_tokens > maxTotal) maxTotal = tu.total_tokens;
        } else if (obj.usage && typeof obj.usage.total_tokens === 'number') {
          sumDelta += obj.usage.total_tokens;
        }
      } catch (_) {}
    }
    var fileTokens = maxTotal > 0 ? maxTotal : sumDelta;
    if (fileTokens > 0) {
      total += fileTokens;
      matched++;
    }
  }

  var rateItems = [];
  if (latestRL) {
    var wins = [
      { key: 'primary', id: 'codex:5h', name: 'OpenAI · Codex 5h', defCycle: '5h', defSpan: 5 * HOUR_MS },
      { key: 'secondary', id: 'codex:week', name: 'OpenAI · Codex Week', defCycle: 'week', defSpan: 7 * DAY_MS }
    ];
    for (var wi = 0; wi < wins.length; wi++) {
      var w = wins[wi];
      var rl = latestRL[w.key];
      if (!rl || typeof rl.used_percent !== 'number') continue;
      var span = (typeof rl.window_minutes === 'number' && rl.window_minutes > 0)
        ? rl.window_minutes * 60000
        : w.defSpan;
      var cyc = span <= 6 * HOUR_MS ? '5h' : (span <= DAY_MS ? 'day' : 'week');
      var resetMs = typeof rl.resets_at === 'number'
        ? (rl.resets_at < 1e12 ? rl.resets_at * 1000 : rl.resets_at)
        : (rl.resets_at ? Date.parse(rl.resets_at) : NaN);
      var resetKnown = isFinite(resetMs) && resetMs > nowMs;
      rateItems.push({
        id: w.id,
        serviceId: 'openai',
        serviceName: 'OpenAI (Codex)',
        auto: true,
        source: 'codex_rl',
        sourceLabel: 'Codex session rate limits',
        name: w.name,
        plan: 'ChatGPT / Codex',
        bucketDesc: total > 0 ? ('Local sessions: ' + total + ' tokens') : '',
        unit: 'pct',
        limit: 100,
        manualUsed: 0,
        autoUsed: Math.max(0, Math.min(100, Math.round(rl.used_percent * 10) / 10)),
        cycle: cyc,
        resetKnown: resetKnown,
        cycleStart: resetKnown ? (resetMs - span) : 0,
        cycleEnd: resetKnown ? resetMs : 0,
        lastSyncedAt: latestRLTs || nowMs,
        logs: [],
        history: []
      });
    }
  }
  return { tokens: total, files: matched, rateItems: rateItems };
}

// ---- Google Gemini CLI Local Chat Token Sync ----

function scanGeminiCliTokens(env, sinceMs) {
  var home = homeDir(env);
  if (!home) return { tokens: 0, files: 0 };
  var tmpDir = home + '/.gemini/tmp';
  var files = [];
  collectFiles(env, tmpDir, '.json', sinceMs, 4, files, 40);
  var total = 0, matched = 0;
  for (var i = 0; i < files.length; i++) {
    if (files[i].path.indexOf('/chats/') < 0) continue;
    var data = readJsonAbs(env, files[i].path);
    if (!data || !Array.isArray(data.messages)) continue;
    var fTok = 0;
    for (var j = 0; j < data.messages.length; j++) {
      var m = data.messages[j];
      var ts = m && m.timestamp ? Date.parse(m.timestamp) : files[i].mtime;
      if (isFinite(ts) && ts < sinceMs) continue;
      var u = m && (m.tokens || m.usageMetadata || m.usage);
      if (!u || typeof u !== 'object') continue;
      var t = Number(u.total || u.totalTokenCount ||
        ((u.input || u.promptTokenCount || 0) + (u.output || u.candidatesTokenCount || 0) + (u.cached || u.cachedContentTokenCount || 0)));
      if (t > 0) fTok += t;
    }
    if (fTok > 0) {
      total += fTok;
      matched++;
    }
  }
  return { tokens: total, files: matched };
}

// ---- Live HTTP API Key Providers (OpenRouter, DeepSeek) ----

function fetchOpenRouterUsage(env, apiKey, nowMs, cb) {
  if (!env || typeof env.http !== 'function') {
    cb({ ok: false, error: 'Network unavailable on this host' });
    return;
  }
  httpSafe(env, 'https://openrouter.ai/api/v1/auth/key', {
    headers: {
      'Authorization': 'Bearer ' + apiKey,
      'User-Agent': 'berrry-tokens/1.0'
    }
  }, function(res) {
    if (!res || res.error) {
      cb({ ok: false, error: (typeof netErrorText === 'function') ? netErrorText(res, env) : 'Network error' });
      return;
    }
    if (res.status === 401 || res.status === 403) {
      cb({ ok: false, error: 'Invalid OpenRouter API key' });
      return;
    }
    if (!res.json || !res.json.data) {
      cb({ ok: false, error: 'Unexpected OpenRouter response (' + res.status + ')' });
      return;
    }
    var d = res.json.data;
    var usage = typeof d.usage === 'number' ? d.usage : 0;
    var lim = typeof d.limit === 'number' && d.limit > 0 ? d.limit : null;
    var hasLimit = lim !== null;
    var monthly = typeof d.usage_monthly === 'number' ? d.usage_monthly : usage;
    var usedVal = hasLimit ? usage : monthly;
    var limitVal = hasLimit ? lim : Math.max(10, Math.ceil(Math.max(1, usedVal) * 2));
    var descParts = [];
    if (typeof d.usage_daily === 'number') descParts.push('Today $' + d.usage_daily.toFixed(2));
    if (typeof d.usage_weekly === 'number') descParts.push('7d $' + d.usage_weekly.toFixed(2));
    if (typeof d.limit_remaining === 'number') descParts.push('Remaining $' + d.limit_remaining.toFixed(2));
    if (!hasLimit) descParts.push('No hard key cap set');

    var dt = new Date(nowMs);
    var mStart = new Date(dt.getFullYear(), dt.getMonth(), 1, 0, 0, 0, 0).getTime();
    var mEnd = new Date(dt.getFullYear(), dt.getMonth() + 1, 1, 0, 0, 0, 0).getTime();

    cb({
      ok: true,
      item: {
        id: 'api:openrouter',
        serviceId: 'openrouter',
        serviceName: 'OpenRouter',
        auto: true,
        source: 'openrouter_api',
        sourceLabel: 'OpenRouter API',
        name: 'OpenRouter',
        plan: d.label ? ('Key: ' + d.label) : (hasLimit ? 'API Credit Limit' : 'Pay-as-you-go'),
        bucketDesc: descParts.join(' · '),
        unit: 'usd',
        limit: Math.round(limitVal * 100) / 100,
        manualUsed: 0,
        autoUsed: Math.round(usedVal * 100) / 100,
        cycle: 'month',
        resetKnown: !hasLimit,
        cycleStart: mStart,
        cycleEnd: mEnd,
        lastSyncedAt: nowMs,
        logs: [],
        history: []
      }
    });
  });
}

function fetchDeepSeekUsage(env, apiKey, nowMs, cb) {
  if (!env || typeof env.http !== 'function') {
    cb({ ok: false, error: 'Network unavailable on this host' });
    return;
  }
  httpSafe(env, 'https://api.deepseek.com/user/balance', {
    headers: {
      'Authorization': 'Bearer ' + apiKey,
      'User-Agent': 'berrry-tokens/1.0'
    }
  }, function(res) {
    if (!res || res.error) {
      cb({ ok: false, error: (typeof netErrorText === 'function') ? netErrorText(res, env) : 'Network error' });
      return;
    }
    if (res.status === 401 || res.status === 403) {
      cb({ ok: false, error: 'Invalid DeepSeek API key' });
      return;
    }
    if (!res.json || !Array.isArray(res.json.balance_infos)) {
      cb({ ok: false, error: 'Unexpected DeepSeek response (' + res.status + ')' });
      return;
    }
    var info = res.json.balance_infos[0] || {};
    var totalBal = parseFloat(info.total_balance || '0') || 0;
    var granted = parseFloat(info.granted_balance || '0') || 0;
    var toppedUp = parseFloat(info.topped_up_balance || '0') || 0;
    var cur = info.currency || 'USD';
    var desc = cur + ' balance: $' + totalBal.toFixed(2) +
      ' (topped up $' + toppedUp.toFixed(2) + ' · granted $' + granted.toFixed(2) + ')';

    cb({
      ok: true,
      item: {
        id: 'api:deepseek',
        serviceId: 'deepseek',
        serviceName: 'DeepSeek',
        auto: true,
        source: 'deepseek_api',
        sourceLabel: 'DeepSeek API',
        name: 'DeepSeek',
        plan: 'API Balance (' + cur + ')',
        bucketDesc: desc,
        // DeepSeek reports a prepaid balance, no limit or spend: show only that.
        unit: 'usd',
        limit: 0,
        manualUsed: 0,
        autoUsed: 0,
        balanceRemaining: totalBal,
        cycle: 'month',
        resetKnown: false,
        cycleStart: 0,
        cycleEnd: 0,
        lastSyncedAt: nowMs,
        logs: [],
        history: []
      }
    });
  });
}

// env.http can throw before it queues the request; report that as a failed
// response so the caller's busy count always comes back down.
function httpSafe(env, url, opts, cb) {
  try {
    env.http(url, opts, cb);
  } catch (e) {
    cb({ status: 0, error: String(e && e.message || e) });
  }
}

function launchTerminalConnect(env, cmd) {
  if (!_AGENTS || !_AGENTS.handoff || !env || !env.navigate) return false;
  _AGENTS.handoff(env, {
    provider: 'shell',
    action: 'new',
    command: cmd
  });
  env.navigate('app.terminal@full()');
  return true;
}

module.exports = {
  CATALOG: CATALOG,
  AGY_USAGE_FILE: AGY_USAGE_FILE,
  catalogById: catalogById,
  homeDir: homeDir,
  dataDir: dataDir,
  detectAll: detectAll,
  parseAgyUsage: parseAgyUsage,
  readCachedAgyUsage: readCachedAgyUsage,
  startAgyUsageRefresh: startAgyUsageRefresh,
  agyRefreshBusy: agyRefreshBusy,
  fetchClaudeOAuthUsage: fetchClaudeOAuthUsage,
  scanGrokTokens: scanGrokTokens,
  scanClaudeTokens: scanClaudeTokens,
  scanCodexData: scanCodexData,
  scanGeminiCliTokens: scanGeminiCliTokens,
  fetchOpenRouterUsage: fetchOpenRouterUsage,
  fetchDeepSeekUsage: fetchDeepSeekUsage,
  launchTerminalConnect: launchTerminalConnect
};
