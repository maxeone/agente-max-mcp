'use strict';
/*
 * FxckMcp — OpenCode v2 delegation bridge
 * (opencode_delegate / opencode_status / opencode_sessions)
 *
 * Talks to the running OpenCode v2 background service through `opencode.exe api`
 * (using stdin `-d -` for JSON bodies to avoid Windows argv length limits and
 * avoiding any shell invocation or secret handling).
 *
 * Sessions created here share the background service with OpenCode Desktop, so
 * delegated tasks appear live inside the desktop app.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const MAX_PROMPT_CHARS = 24000;
const MAX_JSON_ARG_CHARS = 28000;
const MAX_REPLY_CHARS = 60000;
const DEFAULT_WAIT_SECONDS = 45;
const DEFAULT_STATUS_WAIT_SECONDS = 45;
const MAX_WAIT_SECONDS = 55;
const POLL_INTERVAL_MS = 1500;
const API_TIMEOUT_MS = 30000;
const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]+$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function resolveOpenCodeBin() {
  const candidates = [
    process.env.OPENCODE_BIN,
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'),
    path.join(os.homedir(), '.opencode', 'bin', process.platform === 'win32' ? 'opencode.exe' : 'opencode')
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch { /* ignore */ }
  }
  return 'opencode';
}

function parseModelRef(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let rest = s;
  let variant = '';
  const hash = s.indexOf('#');
  if (hash > 0) {
    rest = s.slice(0, hash).trim();
    variant = s.slice(hash + 1).trim();
  }
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) {
    throw new Error(`Invalid OpenCode model ref "${s}". Use "provider/model" or "provider/model#variant".`);
  }
  const out = {
    providerID: rest.slice(0, slash).trim(),
    id: rest.slice(slash + 1).trim()
  };
  if (variant) out.variant = variant;
  return out;
}

function runApi({ method, apiPath, params, body, timeoutMs = API_TIMEOUT_MS }) {
  const bin = resolveOpenCodeBin();
  const args = ['api', method.toUpperCase(), apiPath];
  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      args.push('--param', `${k}=${v}`);
    }
  }
  const hasBody = body !== undefined && body !== null;
  if (hasBody) {
    const json = JSON.stringify(body);
    if (json.length > MAX_JSON_ARG_CHARS) {
      return Promise.reject(new Error(`OpenCode API payload too large for CLI argument (${json.length} chars, limit ${MAX_JSON_ARG_CHARS}). Save large context to a file inside the project and reference its path in the prompt.`));
    }
    args.push('-d', json);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    let child;
    try {
      child = spawn(bin, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true
      });
    } catch (e) {
      return finish(new Error(`Could not start OpenCode CLI (${bin}): ${e.message}`));
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    let outLen = 0;
    let errLen = 0;
    const maxBytes = 16 * 1024 * 1024;

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(new Error(`OpenCode API timeout (${method} ${apiPath}) after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (c) => {
      outLen += c.length;
      if (outLen <= maxBytes) stdoutChunks.push(c);
    });
    child.stderr.on('data', (c) => {
      errLen += c.length;
      if (errLen <= 64 * 1024) stderrChunks.push(c);
    });
    child.on('error', (e) => {
      finish(new Error(`OpenCode CLI error (${bin}): ${e.message}`));
    });
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (code !== 0) {
        const detail = [stderr, stdout].filter(Boolean).join(' | ') || `exit code ${code}`;
        return finish(new Error(`OpenCode API ${method} ${apiPath} failed: ${detail.slice(0, 600)}`));
      }
      if (!stdout) return finish(null, {});
      try {
        return finish(null, JSON.parse(stdout));
      } catch {
        return finish(null, { raw: stdout });
      }
    });

    try { child.stdin.end(); } catch { /* ignore */ }
  });
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') parts.push(item);
    else if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
  }
  return parts.join('\n').trim();
}

function countToolCalls(content) {
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const item of content) {
    if (item && item.type === 'tool') n++;
  }
  return n;
}

function summarizeTurnMessages(messages, stopAtId, minCreatedMs) {
  // OpenCode returns messages newest-first.
  const turn = [];
  let hitStop = false;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (stopAtId && m.id === stopAtId) {
      hitStop = true;
      break;
    }
    if (!stopAtId && minCreatedMs && m.time && typeof m.time.created === 'number' && m.time.created < minCreatedMs) {
      break;
    }
    turn.push(m);
  }

  let outcome = '';
  let idleSeen = false;
  let latestText = '';
  let lastError = '';
  let toolCalls = 0;
  let assistantSteps = 0;
  let lastUserText = '';

  // Scan turn newest -> oldest for idle/outcome and latest assistant text.
  for (const m of turn) {
    if (m.type === 'idle' && !idleSeen) {
      idleSeen = true;
      outcome = m.outcome || 'succeeded';
    }
    if (m.type === 'assistant') {
      assistantSteps++;
      toolCalls += countToolCalls(m.content);
      if (!latestText) {
        const txt = extractTextFromContent(m.content);
        if (txt) latestText = txt;
      }
      if (!lastError && m.error) {
        lastError = typeof m.error === 'string' ? m.error : (m.error.message || JSON.stringify(m.error));
      }
    }
    if (m.type === 'user' && !lastUserText && typeof m.text === 'string') {
      lastUserText = m.text;
    }
  }

  return {
    hitStop,
    idleSeen,
    outcome,
    latestText,
    lastError,
    toolCalls,
    assistantSteps,
    lastUserText,
    count: turn.length
  };
}

function truncateText(text, limit = MAX_REPLY_CHARS) {
  const s = String(text || '').trim();
  if (s.length <= limit) return s;
  return `${s.slice(0, limit)}\n…[truncated ${s.length - limit} chars]`;
}

function fmtTime(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  try {
    return new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
  } catch {
    return '';
  }
}

function createOpenCodeBridge({ fxckMcpHome, logEvent, resolveInProject, getProjectRoot }) {
  const log = typeof logEvent === 'function' ? logEvent : () => {};
  const fxckConfigFile = path.join(fxckMcpHome, 'config.json');

  const readFxckConfig = () => {
    try { return JSON.parse(fs.readFileSync(fxckConfigFile, 'utf8')); } catch { return {}; }
  };

  function defaultAutoApprove() {
    if (process.env.FXCKMCP_OPENCODE_AUTO_APPROVE === '0') return false;
    if (process.env.FXCKMCP_OPENCODE_AUTO_APPROVE === '1') return true;
    const cfg = readFxckConfig();
    if (typeof cfg.opencodeAutoApprove === 'boolean') return cfg.opencodeAutoApprove;
    return true;
  }

  function defaultWaitSeconds(fallback = DEFAULT_WAIT_SECONDS) {
    const env = Number(process.env.FXCKMCP_OPENCODE_WAIT_SECONDS);
    const cfg = Number(readFxckConfig().opencodeWaitSeconds);
    if (Number.isFinite(env) && env >= 0) return clampInt(env, 0, MAX_WAIT_SECONDS, fallback);
    if (Number.isFinite(cfg) && cfg >= 0) return clampInt(cfg, 0, MAX_WAIT_SECONDS, fallback);
    return fallback;
  }

  async function getActiveMap() {
    const resp = await runApi({ method: 'GET', apiPath: '/api/session/active' });
    return (resp && resp.data && typeof resp.data === 'object') ? resp.data : {};
  }

  async function autoApprovePendingPermissions(sessionID) {
    let approved = 0;
    try {
      const resp = await runApi({ method: 'GET', apiPath: `/api/session/${sessionID}/permission`, timeoutMs: 10000 });
      const list = Array.isArray(resp && resp.data) ? resp.data : [];
      for (const req of list) {
        const reqId = req && req.id;
        if (!reqId) continue;
        await runApi({
          method: 'POST',
          apiPath: `/api/session/${sessionID}/permission/${reqId}/reply`,
          body: { decision: 'once' },
          timeoutMs: 10000
        });
        approved++;
        log('OPENCODE', `auto-approved permission ${reqId} on ${sessionID} (${req.action || req.permission || 'action'})`);
      }
    } catch (e) {
      log('OPENCODE', `permission poll warning on ${sessionID}: ${e.message}`);
    }
    return approved;
  }

  async function getPendingPermissionsCount(sessionID) {
    try {
      const resp = await runApi({ method: 'GET', apiPath: `/api/session/${sessionID}/permission`, timeoutMs: 10000 });
      return Array.isArray(resp && resp.data) ? resp.data.length : 0;
    } catch {
      return 0;
    }
  }

  async function fetchMessages(sessionID, limit = 30) {
    const resp = await runApi({
      method: 'GET',
      apiPath: `/api/session/${sessionID}/message`,
      params: { limit: clampInt(limit, 1, 100, 30) }
    });
    return Array.isArray(resp && resp.data) ? resp.data : [];
  }

  async function fetchSession(sessionID) {
    const resp = await runApi({ method: 'GET', apiPath: `/api/session/${sessionID}` });
    return (resp && resp.data) || resp || {};
  }

  async function waitForTurn({ sessionID, promptMsgId, startMs, waitSeconds, autoApprove }) {
    const deadline = Date.now() + waitSeconds * 1000;
    let sawRunning = false;
    let approvals = 0;

    // Give the OpenCode scheduler a tiny moment to enqueue the prompt.
    if (waitSeconds > 0) await sleep(600);

    while (Date.now() < deadline) {
      if (autoApprove) {
        approvals += await autoApprovePendingPermissions(sessionID);
      }

      let isRunning = false;
      try {
        const active = await getActiveMap();
        isRunning = Boolean(active[sessionID]);
      } catch (e) {
        log('OPENCODE', `active poll warning: ${e.message}`);
      }

      if (isRunning) {
        sawRunning = true;
      } else {
        // Check messages to confirm the turn genuinely finished (avoids race right after /prompt).
        try {
          const msgs = await fetchMessages(sessionID, 30);
          const turn = summarizeTurnMessages(msgs, promptMsgId, startMs);
          if (turn.idleSeen || (sawRunning && turn.assistantSteps > 0) || (!promptMsgId && turn.assistantSteps > 0)) {
            return { running: false, turn, approvals };
          }
          // If it never entered running and >8s have passed with no turn progress, check pending permissions or bail.
          if (!sawRunning && Date.now() - startMs > 8000 && turn.assistantSteps === 0) {
            const pending = await getPendingPermissionsCount(sessionID);
            if (pending === 0 && !autoApprove) {
              // Keep waiting a bit longer in case model startup is slow.
            }
          }
        } catch (e) {
          log('OPENCODE', `message poll warning on ${sessionID}: ${e.message}`);
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }

    // Final snapshot (even if waitSeconds === 0 or deadline hit).
    let running = false;
    try {
      const active = await getActiveMap();
      running = Boolean(active[sessionID]);
    } catch { /* ignore */ }
    const msgs = await fetchMessages(sessionID, 30);
    const turn = summarizeTurnMessages(msgs, promptMsgId, startMs);
    if (!running && turn.idleSeen) return { running: false, turn, approvals };
    return { running: running || !turn.idleSeen, turn, approvals };
  }

  function validateSessionId(raw) {
    const id = String(raw || '').trim();
    if (!SESSION_ID_RE.test(id)) {
      throw new Error(`Invalid OpenCode session_id "${id}". Expected something like "ses_...".`);
    }
    return id;
  }

  function resolveWorkDir(rawDir) {
    const pr = typeof getProjectRoot === 'function' ? getProjectRoot() : process.cwd();
    const target = String(rawDir || '').trim();
    if (!target) return pr;
    const abs = resolveInProject(target);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      throw new Error(`OpenCode directory does not exist or is not a folder: ${target}`);
    }
    return abs;
  }

  function formatTurnOutput({ sessionID, title, directory, status, elapsedMs, turn, approvals, autoApprove, pendingPerms, waitSeconds }) {
    const meta = [
      `OpenCode: ${status}`,
      `session: ${sessionID}`,
      title ? `title: ${title}` : '',
      elapsedMs !== undefined ? `${(elapsedMs / 1000).toFixed(1)}s` : '',
      turn.toolCalls ? `tools: ${turn.toolCalls}` : '',
      approvals ? `auto-approved: ${approvals}` : '',
      !autoApprove && pendingPerms ? `pending-permissions: ${pendingPerms}` : ''
    ].filter(Boolean).join(' | ');

    const lines = [`[${meta}]`];
    if (directory) lines.push(`dir: ${directory}`);

    if (turn.latestText) {
      lines.push('', truncateText(turn.latestText));
    }
    if (turn.lastError) {
      lines.push('', `Error: ${truncateText(turn.lastError, 4000)}`);
    }
    if (status === 'running') {
      lines.push(
        '',
        pendingPerms > 0 && !autoApprove
          ? `Nota: la sesión sigue esperando ${pendingPerms} permiso(s) en OpenCode Desktop. Cuando el usuario apruebe, llama a opencode_status con session_id="${sessionID}".`
          : `Nota: OpenCode sigue ejecutando esta tarea tras ${waitSeconds}s (NO se ha cancelado). Llama INMEDIATAMENTE a opencode_status con session_id="${sessionID}" para seguir esperando el resultado final (puedes repetir hasta que termine).`
      );
    } else if (!turn.latestText && !turn.lastError) {
      lines.push('', '(Sin texto de salida en el último turno; revisa la sesión en OpenCode Desktop.)');
    }
    return lines.join('\n');
  }

  async function delegate(rawArgs) {
    const a = rawArgs || {};
    const prompt = String(a.prompt ?? a.message ?? a.tarea ?? '').trim();
    if (!prompt) throw new Error('opencode_delegate requires a non-empty "prompt".');
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new Error(`Prompt too long (${prompt.length} chars, limit ${MAX_PROMPT_CHARS}).`);
    }

    const cfg = readFxckConfig();
    const autoApprove = typeof a.auto_approve === 'boolean' ? a.auto_approve : defaultAutoApprove();
    const waitSeconds = clampInt(a.wait_seconds, 0, MAX_WAIT_SECONDS, defaultWaitSeconds(DEFAULT_WAIT_SECONDS));
    const title = String(a.title || '').trim().slice(0, 120);
    const agent = String(a.agent || cfg.opencodeDefaultAgent || 'build').trim();
    const modelRaw = String(a.model || cfg.opencodeDefaultModel || '').trim();
    const modelRef = modelRaw ? parseModelRef(modelRaw) : null;

    let sessionID = '';
    let sessionTitle = title;
    let directory = '';

    if (a.session_id) {
      sessionID = validateSessionId(a.session_id);
      const info = await fetchSession(sessionID);
      sessionTitle = title || info.title || '';
      directory = (info.location && info.location.directory) || '';
    } else {
      directory = resolveWorkDir(a.directory);
      const createBody = {
        location: { directory }
      };
      if (title) createBody.title = title;
      if (agent) createBody.agent = agent;
      if (modelRef) createBody.model = modelRef;
      if (autoApprove) {
        createBody.permissions = [{ action: '*', resource: '*', effect: 'allow' }];
      }
      const created = await runApi({ method: 'POST', apiPath: '/api/session', body: createBody });
      const info = (created && created.data) || created || {};
      if (!info.id) throw new Error('OpenCode did not return a session ID when creating the session.');
      sessionID = info.id;
      sessionTitle = info.title || title;
      directory = (info.location && info.location.directory) || directory;
      log('OPENCODE', `created session ${sessionID} agent=${agent || 'default'} autoApprove=${autoApprove} dir=${directory}`);
    }

    const startMs = Date.now();
    // Make it unambiguous that THIS OpenCode session *is* Agente Max, so it never
    // wastes tool calls searching for "agente Max" or calling fxckmcp recursively.
    const outboundPrompt = a.session_id
      ? prompt
      : `[Nota de origen: esta tarea te llega desde Gemini Web vía Agente Max MCP. TÚ eres «Agente Max». Ejecuta la tarea directamente sin buscar quién es «Agente Max» y sin llamar herramientas de fxckmcp/AgenteMaxMCP.]\n\n${prompt}`;
    const promptResp = await runApi({
      method: 'POST',
      apiPath: `/api/session/${sessionID}/prompt`,
      body: { text: outboundPrompt }
    });
    const promptData = (promptResp && promptResp.data) || promptResp || {};
    const promptMsgId = typeof promptData.id === 'string' && promptData.id.startsWith('msg_') ? promptData.id : '';
    log('OPENCODE', `sent prompt to ${sessionID} chars=${prompt.length} wait=${waitSeconds}s`);

    if (waitSeconds === 0) {
      return formatTurnOutput({
        sessionID,
        title: sessionTitle,
        directory,
        status: 'running',
        elapsedMs: Date.now() - startMs,
        turn: { latestText: '', lastError: '', toolCalls: 0, assistantSteps: 0 },
        approvals: 0,
        autoApprove,
        pendingPerms: 0,
        waitSeconds
      });
    }

    const result = await waitForTurn({
      sessionID,
      promptMsgId,
      startMs,
      waitSeconds,
      autoApprove
    });
    const elapsedMs = Date.now() - startMs;
    const pendingPerms = (!autoApprove && result.running) ? await getPendingPermissionsCount(sessionID) : 0;
    const status = result.running ? 'running' : (result.turn.outcome || 'succeeded');

    log('OPENCODE', `delegate ${sessionID} status=${status} elapsed=${elapsedMs}ms tools=${result.turn.toolCalls} approvals=${result.approvals}`);
    return formatTurnOutput({
      sessionID,
      title: sessionTitle,
      directory,
      status,
      elapsedMs,
      turn: result.turn,
      approvals: result.approvals,
      autoApprove,
      pendingPerms,
      waitSeconds
    });
  }

  async function status(rawArgs) {
    const a = rawArgs || {};
    const sessionID = validateSessionId(a.session_id);
    const autoApprove = typeof a.auto_approve === 'boolean' ? a.auto_approve : defaultAutoApprove();
    const waitSeconds = clampInt(a.wait_seconds, 0, MAX_WAIT_SECONDS, defaultWaitSeconds(DEFAULT_STATUS_WAIT_SECONDS));
    const maxMessages = clampInt(a.max_messages, 1, 50, 25);

    const startMs = Date.now();
    const info = await fetchSession(sessionID);
    let active = {};
    try { active = await getActiveMap(); } catch { /* ignore */ }
    let running = Boolean(active[sessionID]);
    let approvals = 0;

    if (running && waitSeconds > 0) {
      const deadline = Date.now() + waitSeconds * 1000;
      while (Date.now() < deadline) {
        if (autoApprove) approvals += await autoApprovePendingPermissions(sessionID);
        try {
          active = await getActiveMap();
          running = Boolean(active[sessionID]);
        } catch { /* ignore */ }
        if (!running) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleep(Math.min(POLL_INTERVAL_MS, remaining));
      }
    } else if (running && autoApprove) {
      approvals += await autoApprovePendingPermissions(sessionID);
    }

    const msgs = await fetchMessages(sessionID, maxMessages);
    // Find latest user message boundary so we summarize only the latest turn.
    let lastUserIdx = msgs.findIndex((m) => m && m.type === 'user');
    const latestTurnMsgs = lastUserIdx >= 0 ? msgs.slice(0, lastUserIdx) : msgs;
    const turn = summarizeTurnMessages(latestTurnMsgs, '', 0);
    const pendingPerms = (!autoApprove && running) ? await getPendingPermissionsCount(sessionID) : 0;
    const finalStatus = running ? 'running' : (turn.outcome || info.outcome || 'idle');
    const directory = (info.location && info.location.directory) || '';

    return formatTurnOutput({
      sessionID,
      title: info.title || '',
      directory,
      status: finalStatus,
      elapsedMs: Date.now() - startMs,
      turn,
      approvals,
      autoApprove,
      pendingPerms,
      waitSeconds
    });
  }

  async function listSessions(rawArgs) {
    const a = rawArgs || {};
    const limit = clampInt(a.limit, 1, 30, 10);
    const search = String(a.search || '').trim();
    const [sessionsResp, active] = await Promise.all([
      runApi({ method: 'GET', apiPath: '/api/session', params: { limit, search } }),
      getActiveMap().catch(() => ({}))
    ]);
    const rawList = Array.isArray(sessionsResp && sessionsResp.data) ? sessionsResp.data : [];
    const list = rawList.slice(0, limit);
    if (!list.length) return 'No se encontraron sesiones de OpenCode.';

    const lines = [`Sesiones OpenCode (${list.length}):`];
    for (const s of list) {
      const state = active[s.id] ? 'RUNNING' : (s.outcome || 'idle');
      const updated = fmtTime(s.time && s.time.updated);
      const dir = s.location && s.location.directory ? s.location.directory : '';
      const title = s.title || '(sin título)';
      lines.push(`- ${s.id} [${state}]${updated ? ` ${updated}` : ''} — ${title}${dir ? ` (${dir})` : ''}`);
    }
    return lines.join('\n');
  }

  return { delegate, status, listSessions, defaultAutoApprove };
}

module.exports = { createOpenCodeBridge, parseModelRef, resolveOpenCodeBin };
