'use strict';
/*
 * FxckMcp — Advisor engine (ask_advisor / list_advisors tools)
 *
 * A *consultative* sub-agent: it does NOT forward the caller's conversation to
 * the same model. It reads the OpenCode provider configuration
 * (~/.config/opencode/opencode.jsonc + <project>/opencode.jsonc), picks the
 * requested model, and issues ONE isolated chat-completions call whose system
 * prompt is a persona .md ("advisor" preset) and whose user message is the
 * injected context .md(s) + the question.
 *
 * Properties:
 *   - consultation only: the advisor has no tools, no shell, no filesystem
 *   - no recursion: it never talks to the calling session
 *   - no state: every call is a fresh, isolated request
 *   - caps: context chars, answer chars, timeout, concurrency
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');

const MAX_FILE_CHARS = 60000;
const MAX_TOTAL_CONTEXT_CHARS = 150000;
const MAX_QUESTION_CHARS = 100000;
const MAX_ANSWER_CHARS = 120000;

// ---------------------------------------------------------------------------
// JSONC (opencode.jsonc) parsing — comments + trailing commas
// ---------------------------------------------------------------------------
function stripJsonc(text) {
  const src = String(text || '');
  let out = '';
  let inStr = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (inLine) {
      if (c === '\n') { inLine = false; out += c; }
      continue;
    }
    if (inBlock) {
      if (c === '*' && n === '/') { inBlock = false; i++; }
      else if (c === '\n') out += c;
      continue;
    }
    if (inStr) {
      out += c;
      if (c === '\\') { out += n === undefined ? '' : n; i++; continue; }
      if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') { inLine = true; i++; continue; }
    if (c === '/' && n === '*') { inBlock = true; i++; continue; }
    out += c;
  }
  // trailing commas before } or ]
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function readJsonc(file) {
  try { return JSON.parse(stripJsonc(fs.readFileSync(file, 'utf8'))); } catch { return null; }
}

// ---------------------------------------------------------------------------
// Minimal front-matter (``---`` + key: value lines) for advisor .md presets
// ---------------------------------------------------------------------------
function parseFrontMatter(text) {
  const src = String(text || '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
  if (!m) return { meta: {}, body: src };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { meta, body: src.slice(m[0].length) };
}

function createAdvisor({ fxckMcpHome, logEvent, resolveInProject, relOf, getProjectRoot }) {
  const log = typeof logEvent === 'function' ? logEvent : () => {};
  const presetsDir = path.join(fxckMcpHome, 'advisors');
  const fxckConfigFile = path.join(fxckMcpHome, 'config.json');
  let inflight = 0;

  const readFxckConfig = () => { try { return JSON.parse(fs.readFileSync(fxckConfigFile, 'utf8')); } catch { return {}; } };
  const timeoutMs = () => {
    const env = Number(process.env.FXCKMCP_ADVISOR_TIMEOUT_MS);
    const cfg = Number(readFxckConfig().advisorTimeoutMs);
    return Math.max(5000, Number.isFinite(env) && env > 0 ? env : (Number.isFinite(cfg) && cfg > 0 ? cfg : 180000));
  };
  const maxConcurrency = () => {
    const env = Number(process.env.FXCKMCP_ADVISOR_MAX_CONCURRENCY);
    const cfg = Number(readFxckConfig().advisorMaxConcurrency);
    const v = Number.isFinite(env) && env > 0 ? env : (Number.isFinite(cfg) && cfg > 0 ? cfg : 3);
    return Math.max(1, Math.min(10, Math.floor(v)));
  };

  // -------------------------------------------------------------------------
  // OpenCode provider catalog (read straight from opencode config files)
  // -------------------------------------------------------------------------
  let catCache = { key: '', cat: null };
  function configFiles() {
    const home = os.homedir();
    const files = [
      path.join(home, '.config', 'opencode', 'opencode.jsonc'),
      path.join(home, '.config', 'opencode', 'opencode.json')
    ];
    const pr = typeof getProjectRoot === 'function' ? getProjectRoot() : '';
    if (pr) files.push(path.join(pr, 'opencode.jsonc'), path.join(pr, 'opencode.json'));
    return files.filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
  }

  function catalog() {
    const files = configFiles();
    const key = files.map((f) => `${f}:${fs.statSync(f).mtimeMs}`).join('|');
    if (catCache.cat && catCache.key === key) return catCache.cat;
    const providers = {};
    let defaultRef = '';
    for (const f of files) {
      const cfg = readJsonc(f);
      if (!cfg) continue;
      if (!defaultRef && cfg.model) defaultRef = String(cfg.model);
      const provs = cfg.providers || cfg.provider || {};
      for (const [pid, p] of Object.entries(provs)) {
        if (!p || typeof p !== 'object') continue;
        const s = p.settings || {};
        const baseURL = s.baseURL || s.baseUrl || s.base_url || p.baseURL || p.baseUrl;
        if (!baseURL) continue;
        const apiKey = s.apiKey || s.api_key || p.apiKey || '';
        const models = {};
        for (const [mid, m] of Object.entries(p.models || {})) {
          models[mid] = {
            wire: (m && (m.modelID || m.modelId || m.id)) || mid,
            name: (m && m.name) || mid,
            context: m && m.limit && m.limit.context,
            output: m && m.limit && m.limit.output
          };
        }
        providers[pid] = {
          id: pid,
          name: p.name || pid,
          baseURL: String(baseURL).replace(/\/+$/, ''),
          apiKey: String(apiKey || ''),
          models
        };
      }
    }
    const cat = { providers, defaultRef, files };
    catCache = { key, cat };
    return cat;
  }

  function modelRefs() {
    const cat = catalog();
    const out = [];
    for (const p of Object.values(cat.providers)) {
      for (const [k, m] of Object.entries(p.models)) out.push({ ref: `${p.id}/${k}`, model: m.name, context: m.context });
    }
    return out;
  }

  function resolveModel(ref) {
    const cat = catalog();
    const raw = String(ref || '').trim();
    const fail = () => {
      const ex = modelRefs().slice(0, 12).map((m) => m.ref).join(', ');
      throw new Error(`Advisor model "${raw}" not found in OpenCode config. Available: ${ex}${modelRefs().length > 12 ? ', ...' : ''}`);
    };
    if (!raw) fail();
    const slash = raw.lastIndexOf('/');
    if (slash > 0) {
      const pid = raw.slice(0, slash);
      const mid = raw.slice(slash + 1);
      const p = cat.providers[pid];
      if (!p) fail();
      const m = p.models[mid];
      if (m) return { ref: `${pid}/${mid}`, provider: p, wire: m.wire, label: `${pid}/${mid} — ${m.name}`, context: m.context };
      // allow a raw wire model id under a known provider (e.g. pxpipe/gemini-3-flash)
      return { ref: `${pid}/${mid}`, provider: p, wire: mid, label: `${pid}/${mid}` };
    }
    for (const p of Object.values(cat.providers)) {
      if (p.models[raw]) return { ref: `${p.id}/${raw}`, provider: p, wire: p.models[raw].wire, label: `${p.id}/${raw} — ${p.models[raw].name}`, context: p.models[raw].context };
    }
    for (const p of Object.values(cat.providers)) {
      for (const [k, m] of Object.entries(p.models)) {
        if (m.wire === raw) return { ref: `${p.id}/${k}`, provider: p, wire: m.wire, label: `${p.id}/${k} — ${m.name}`, context: m.context };
      }
    }
    return fail();
  }

  function defaultModelRef(presetModel) {
    const cat = catalog();
    const candidates = [
      presetModel,
      readFxckConfig().advisorModel,
      process.env.FXCKMCP_ADVISOR_MODEL,
      cat.providers.pxpipe && cat.providers.pxpipe.models['deepseek-v4.1-flash'] ? 'pxpipe/deepseek-v4.1-flash' : '',
      cat.defaultRef
    ].filter(Boolean);
    for (const c of candidates) {
      try { return resolveModel(c).ref; } catch { /* try next */ }
    }
    const first = modelRefs()[0];
    if (first) return first.ref;
    throw new Error('No OpenCode provider configured for the advisor (checked ~/.config/opencode/opencode.jsonc)');
  }

  // -------------------------------------------------------------------------
  // Advisor persona presets (a .md injected as the system prompt)
  // -------------------------------------------------------------------------
  function presetFiles() {
    try {
      return fs.readdirSync(presetsDir)
        .filter((f) => f.toLowerCase().endsWith('.md'))
        .sort()
        .map((f) => ({ name: f.replace(/\.md$/i, ''), file: path.join(presetsDir, f) }));
    } catch { return []; }
  }

  function loadPreset(name) {
    const want = String(name || '').trim();
    if (!want) return null;
    const clean = want.replace(/[\\/]/g, '').replace(/\.md$/i, '');
    const files = presetFiles();
    const hit = files.find((f) => f.name.toLowerCase() === clean.toLowerCase());
    if (!hit) {
      const names = files.map((f) => f.name).join(', ') || '(none)';
      throw new Error(`Unknown advisor preset "${want}". Available presets: ${names}. Create one at ${presetsDir}\\${clean}.md`);
    }
    const parsed = parseFrontMatter(fs.readFileSync(hit.file, 'utf8'));
    return {
      name: hit.name,
      file: hit.file,
      meta: parsed.meta,
      model: parsed.meta.model || '',
      body: parsed.body.trim().slice(0, MAX_FILE_CHARS)
    };
  }

  function readText(abs) {
    const txt = fs.readFileSync(abs, 'utf8');
    return txt.length > MAX_FILE_CHARS
      ? `${txt.slice(0, MAX_FILE_CHARS)}\n…[truncated ${txt.length - MAX_FILE_CHARS} chars]`
      : txt;
  }

  function projectSnapshot() {
    const pr = typeof getProjectRoot === 'function' ? getProjectRoot() : '';
    if (!pr) return '';
    let entries = [];
    try {
      entries = fs.readdirSync(pr, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
    } catch { /* ignore */ }
    return `root: ${pr}\nentries (${entries.length}${entries.length >= 200 ? '+' : ''}): ${entries.join(', ')}`;
  }

  function postChat(provider, body, ms) {
    return new Promise((resolve, reject) => {
      let url;
      try { url = new URL(`${provider.baseURL}/chat/completions`); } catch { return reject(new Error(`Invalid advisor provider baseURL: ${provider.baseURL}`)); }
      const lib = url.protocol === 'https:' ? https : http;
      const payload = Buffer.from(JSON.stringify(body), 'utf8');
      const headers = {
        'content-type': 'application/json',
        'content-length': payload.length,
        accept: 'application/json'
      };
      if (provider.apiKey) headers.authorization = `Bearer ${provider.apiKey}`;
      const req = lib.request({
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: 'POST',
        headers
      }, (res) => {
        const chunks = [];
        let len = 0;
        res.on('data', (c) => {
          len += c.length;
          if (len > 16 * 1024 * 1024) { res.destroy(new Error('Advisor response exceeds 16 MB')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`Advisor provider HTTP ${res.statusCode}: ${text.slice(0, 400)}`));
          }
          let json;
          try { json = JSON.parse(text); } catch { return reject(new Error(`Advisor provider returned non-JSON: ${text.slice(0, 200)}`)); }
          resolve(json);
        });
        res.on('error', reject);
      });
      req.setTimeout(ms, () => req.destroy(new Error(`Advisor timeout after ${ms}ms`)));
      req.on('error', reject);
      req.end(payload);
    });
  }

  // -------------------------------------------------------------------------
  // ask() — the consultation itself
  // -------------------------------------------------------------------------
  async function ask(rawArgs) {
    const a = rawArgs || {};
    const question = String(a.question ?? a.pregunta ?? '').trim();
    if (!question) throw new Error('ask_advisor requires a non-empty "question"');
    if (question.length > MAX_QUESTION_CHARS) throw new Error(`Question too long (${question.length} chars, limit ${MAX_QUESTION_CHARS})`);

    const presetRef = a.advisor ?? a.asesor ?? '';
    const preset = loadPreset(presetRef);

    const modelRef = String(a.model ?? a.modelo ?? '').trim() || preset && preset.model || '';
    const resolved = resolveModel(modelRef || defaultModelRef(preset && preset.model));

    // --- system prompt: base advisory framing + injected persona .md -------
    const baseSystem = [
      'You are THE ADVISOR: an independent, consultative sub-agent invoked through the FxckMcp ask_advisor tool by another AI agent.',
      'You are read-only by construction: you have no tools, no shell, no filesystem and you must not ask for any. You answer with advice only.',
      'Be direct, concrete and critical: name the risks, wrong assumptions, edge cases and cheaper alternatives before agreeing.',
      'Use exactly what the CONTEXT gives you; if something essential is missing, say which fact you would need instead of inventing it.',
      'Reply in the same language as the QUESTION, in compact markdown, no flattery and no restating of the question.'
    ].join('\n');

    const systemParts = [baseSystem];
    if (preset && preset.body) {
      systemParts.push(`--- ADVISOR PERSONA (.md: ${preset.name}) ---\n${preset.body}`);
    } else {
      systemParts.push('Structure your answer as: Diagnóstico → Riesgos → Recomendación (y alternativa más simple si existe).');
    }
    const extraSystem = String(a.system ?? a.instrucciones ?? '').trim();
    if (extraSystem) systemParts.push(`--- CALLER INSTRUCTIONS ---\n${extraSystem.slice(0, MAX_FILE_CHARS)}`);
    // A .md injected as system persona by path
    if (a.advisor_md) {
      const abs = resolveInProject(String(a.advisor_md));
      systemParts.push(`--- ADVISOR PERSONA (.md: ${relOf(abs)}) ---\n${readText(abs)}`);
    }

    // --- user message: injected context + question -------------------------
    let ctxBudget = MAX_TOTAL_CONTEXT_CHARS;
    const ctxParts = [];
    const pushCtx = (label, text) => {
      if (!text || ctxBudget <= 0) return;
      const clipped = text.length > ctxBudget ? `${text.slice(0, ctxBudget)}\n…[context budget exhausted]` : text;
      ctxBudget -= clipped.length;
      ctxParts.push(`### ${label}\n\`\`\`\n${clipped}\n\`\`\``);
    };

    if (a.include_project_info ?? a.incluir_proyecto) pushCtx('PROJECT', projectSnapshot());

    const mdPath = a.context_md ?? a.contexto_md;
    if (mdPath) {
      const abs = resolveInProject(String(mdPath));
      pushCtx(`CONTEXT .md: ${relOf(abs)}`, readText(abs));
    }
    const ctxFiles = a.context_files ?? a.archivos_contexto;
    if (Array.isArray(ctxFiles)) {
      for (const f of ctxFiles.slice(0, 25)) {
        if (!f) continue;
        const abs = resolveInProject(String(f));
        pushCtx(`CONTEXT FILE: ${relOf(abs)}`, readText(abs));
      }
    }
    const inlineCtx = String(a.context ?? a.contexto ?? '').trim();
    if (inlineCtx) pushCtx('INLINE CONTEXT', inlineCtx.slice(0, MAX_TOTAL_CONTEXT_CHARS));

    const userMsg = `${ctxParts.length ? ctxParts.join('\n\n') + '\n\n' : ''}### QUESTION\n${question}`;

    // --- request body ------------------------------------------------------
    const body = {
      model: resolved.wire,
      stream: false,
      messages: [
        { role: 'system', content: systemParts.join('\n\n') },
        { role: 'user', content: userMsg }
      ]
    };
    if (Number.isFinite(Number(a.max_tokens)) && Number(a.max_tokens) > 0) body.max_tokens = Math.floor(Number(a.max_tokens));
    if (Number.isFinite(Number(a.temperature))) body.temperature = Number(a.temperature);
    const effort = String(a.reasoning_effort ?? a.esfuerzo ?? '').trim();
    if (effort) body.reasoning_effort = effort;

    if (inflight >= maxConcurrency()) {
      throw new Error(`Advisor is busy (${inflight}/${maxConcurrency()} consultations in flight); retry in a moment`);
    }
    inflight++;
    const t0 = Date.now();
    const askDeadline = Math.max(5000, Math.min(Number(a.timeout_ms) || timeoutMs(), 900000));
    const parseAnswer = (j) => {
      const ch = (j && Array.isArray(j.choices) && j.choices[0]) || {};
      const m = ch.message || {};
      let text = typeof m.content === 'string' ? m.content : '';
      if (!text && Array.isArray(m.content)) text = m.content.map((c) => (typeof c === 'string' ? c : (c && c.text) || '')).join('');
      return { choice: ch, msg: m, text };
    };
    // Token budget: a reasoning model can spend the whole max_tokens thinking
    // (empty text) or cut a long answer mid-sentence. Whenever finish_reason is
    // "length", retry with a bigger budget and keep the longest answer, up to
    // three attempts and within the same deadline.
    const MAX_ADVISOR_TOKENS = 64000;
    const MAX_ATTEMPTS = 3;
    let best = null;         // { json, choice, msg, text }
    let currentBody = body;
    let retries = 0;
    let attempts = 0;
    const left = () => askDeadline - (Date.now() - t0);
    try {
      while (attempts < MAX_ATTEMPTS) {
        attempts++;
        const j = await postChat(resolved.provider, currentBody, Math.max(5000, left()));
        const p = parseAnswer(j);
        if (!best || p.text.length >= best.text.length) best = { json: j, ...p };
        if (p.choice.finish_reason !== 'length') break;     // complete answer
        if (attempts >= MAX_ATTEMPTS) break;
        if (left() < 8000) break;                           // not enough time for another call
        const cur = Number(currentBody.max_tokens) || 2048;
        if (cur >= MAX_ADVISOR_TOKENS) break;
        const factor = p.text.trim() ? 2.5 : 8;             // empty = thinking ate it all
        const bigger = Math.min(MAX_ADVISOR_TOKENS, Math.max(8192, Math.round(cur * factor)));
        if (bigger <= cur) break;
        currentBody = { ...body, max_tokens: bigger };
        retries++;
        log('ADVISOR', `${resolved.ref} finish_reason=length (${p.text.length} chars, budget ${cur}) -> retry with max_tokens=${bigger}`);
      }
    } finally {
      inflight--;
    }
    const ms = Date.now() - t0;

    const { choice, msg, text: rawAnswer } = best || { choice: {}, msg: {}, text: '' };
    let answer = rawAnswer;
    const truncatedByBudget = choice.finish_reason === 'length';
    if (!answer.trim()) {
      const why = choice.finish_reason ? `finish_reason=${choice.finish_reason}` : 'empty response';
      throw new Error(`Advisor (${resolved.ref}) returned no text (${why}${retries ? `, after ${retries} budget retr${retries === 1 ? 'y' : 'ies'}` : ''}). Pass a bigger max_tokens (up to ${MAX_ADVISOR_TOKENS}) or use a non-reasoning model.`);
    }
    if (answer.length > MAX_ANSWER_CHARS) answer = `${answer.slice(0, MAX_ANSWER_CHARS)}\n…[truncated]`;

    const usage = (best && best.json && best.json.usage) || {};
    const tok = Number(usage.total_tokens || 0);
    const budgetNote = `${retries ? ` | retried×${retries} (bigger budget)` : ''}${truncatedByBudget ? ' | ⚠ ANSWER TRUNCATED at the token limit — raise max_tokens' : ''}`;
    const head = `[advisor: ${preset ? preset.name : 'generic'} | model: ${resolved.ref} | ${(ms / 1000).toFixed(1)}s${tok ? ` | ${tok} tok` : ''}${budgetNote} | read-only consultation]`;
    log('ADVISOR', `${resolved.ref} preset=${preset ? preset.name : 'generic'} ${ms}ms ok chars=${answer.length} retries=${retries} truncated=${truncatedByBudget}`);

    let out = `${head}\n\n${answer.trim()}`;
    if ((a.include_reasoning ?? a.incluir_razonamiento) && typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()) {
      out += `\n\n--- advisor reasoning ---\n${msg.reasoning_content.trim().slice(0, 20000)}`;
    }
    return out;
  }

  function list() {
    const presets = presetFiles().map((p) => {
      const parsed = parseFrontMatter(fs.readFileSync(p.file, 'utf8'));
      return {
        name: p.name,
        description: parsed.meta.description || '',
        model: parsed.meta.model || '',
        chars: parsed.body.trim().length,
        file: p.file
      };
    });
    const models = modelRefs();
    const lines = [];
    lines.push(`Presets dir: ${presetsDir}`);
    lines.push(presets.length
      ? `Presets (${presets.length}):\n` + presets.map((p) => `  - ${p.name}${p.model ? ` [model: ${p.model}]` : ''}${p.description ? ` — ${p.description}` : ''} (${p.chars} chars)`).join('\n')
      : 'Presets: (none — drop a .md file in the folder above to create one)');
    let def = '(unresolved)';
    try { def = defaultModelRef(); } catch (e) { def = `(error: ${e.message})`; }
    lines.push(`Default model: ${def}`);
    lines.push(models.length
      ? `Models (${models.length}):\n` + models.map((m) => `  - ${m.ref}${m.context ? ` (${Math.round(m.context / 1000)}k ctx)` : ''}`).join('\n')
      : 'Models: none found in OpenCode config');
    lines.push(`Timeout: ${timeoutMs()}ms | max concurrency: ${maxConcurrency()} | in flight: ${inflight}`);
    return lines.join('\n');
  }

  return { ask, list, resolveModel, defaultModelRef, presetsDir };
}

module.exports = { createAdvisor, stripJsonc, parseFrontMatter };
