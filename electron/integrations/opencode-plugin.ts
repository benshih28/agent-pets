import {
  DEFAULT_LOCAL_PORTS,
  DEPLOY_DIR_NAME,
  DEPLOY_FILES,
  LOCAL_WIRE_HEADERS,
  LOCAL_WIRE_HOST,
  LOCAL_WIRE_PATHS,
} from '#shared/types/local-wire.ts'

// HTTP header 不分大小寫，但維持既有送出的 X-Agent-Pets-Token 寫法。
function headerCase(name: string): string {
  return name.replace(/(^|-)([a-z])/g, (_match, dash: string, letter: string) => dash + letter.toUpperCase())
}

// plugin 跑在 OpenCode 裡、一律連預設埠。
export function openCodePluginContent(source: 'opencode-desktop' | 'opencode-cli'): string {
  return `import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';

const SOURCE = '${source}';
const instanceId = 'opencode-' + process.pid + '-' + Date.now() + '-' + randomBytes(6).toString('hex');
const eventTokenPath = path.join(os.homedir(), '${DEPLOY_DIR_NAME}', '${DEPLOY_FILES.eventToken}');
const permissionTokenPath = path.join(os.homedir(), '${DEPLOY_DIR_NAME}', '${DEPLOY_FILES.permissionToken}');
const MAX_SESSION_STATES = 200;
const RESULT_REPEAT_MS = 4000;
const sessionStates = new Map();
const sessionPrompts = new Map();
const MAX_CHILD_SESSIONS = 200;
const childSessions = new Set();
const activePermissions = new Map();
const decisionResults = new Map();

function readToken(tokenPath) {
  try { return fs.readFileSync(tokenPath, 'utf8').trim(); } catch { return ''; }
}

function postJson(port, pathname, tokenHeader, token, value) {
  return new Promise((resolve) => {
    if (!token) { resolve({ status: 0, body: null }); return; }
    const payload = JSON.stringify(value);
    const req = http.request({
      hostname: '${LOCAL_WIRE_HOST}',
      port,
      path: pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        [tokenHeader]: token,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        let body = null;
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          body = text ? JSON.parse(text) : null;
        } catch {}
        resolve({ status: res.statusCode || 0, body });
      });
    });
    req.setTimeout(1800, () => req.destroy());
    req.on('error', () => resolve({ status: 0, body: null }));
    req.write(payload);
    req.end();
  });
}

// Which app OpenCode runs in (see integrations/agent-hook.mjs): a few capped env values only.
function shortEnv(name, pattern) {
  const value = process.env[name];
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

function hostHints() {
  const hints = {
    termProgram: shortEnv('TERM_PROGRAM', /^[A-Za-z0-9._-]{1,32}$/),
    bundleId: process.platform === 'darwin' ? shortEnv('__CFBundleIdentifier', /^[A-Za-z0-9.-]{3,128}$/) : undefined,
    windowsTerminal: process.env.WT_SESSION ? true : undefined,
    vscode: process.env.VSCODE_INJECTION || process.env.VSCODE_GIT_IPC_HANDLE ? true : undefined,
    cursor: process.env.CURSOR_TRACE_ID ? true : undefined,
  };
  const present = Object.fromEntries(Object.entries(hints).filter(([, value]) => value !== undefined));
  return Object.keys(present).length > 0 ? present : undefined;
}

const HOST_HINTS = hostHints();

function sendEvent(sessionId, state, toolName, originalEvent, projectPath) {
  void postJson(${DEFAULT_LOCAL_PORTS.event}, '${LOCAL_WIRE_PATHS.events}', '${headerCase(LOCAL_WIRE_HEADERS.eventToken)}', readToken(eventTokenPath), {
    source: SOURCE,
    sessionId: sessionId || 'unknown',
    state,
    timestamp: Date.now(),
    toolName,
    originalEvent,
    project: projectPath,
    host: HOST_HINTS,
    subagent: childSessions.has(sessionId) || undefined,
  });
}

function rememberChildSession(info) {
  if (!info || !info.id || !info.parentID) return;
  childSessions.delete(info.id);
  childSessions.add(info.id);
  if (childSessions.size > MAX_CHILD_SESSIONS) childSessions.delete(childSessions.values().next().value);
}

function setState(sessionId, state, toolName, originalEvent, projectPath) {
  const key = sessionId || 'unknown';
  const now = performance.now();
  const previous = sessionStates.get(key);
  const repeated = previous !== undefined && previous.state === state
    && !((state === 'success' || state === 'error') && now - previous.at >= RESULT_REPEAT_MS);
  sessionStates.delete(key);
  sessionStates.set(key, repeated ? previous : { state, at: now });
  if (sessionStates.size > MAX_SESSION_STATES) sessionStates.delete(sessionStates.keys().next().value);
  if (repeated) return;
  sendEvent(sessionId, state, toolName, originalEvent, projectPath);
}

function promptOf(sessionId) {
  const key = sessionId || 'unknown';
  const prompt = sessionPrompts.get(key) || { waiting: false, running: false, finished: false };
  sessionPrompts.delete(key);
  sessionPrompts.set(key, prompt);
  if (sessionPrompts.size > MAX_SESSION_STATES) sessionPrompts.delete(sessionPrompts.keys().next().value);
  return prompt;
}

// A prompt message says nothing about the state: the session may be compacting, waiting for a
// permission, or only storing context. The turn starts when the session is busy with the prompt.
function setBusy(sessionId, originalEvent, projectPath) {
  const prompt = promptOf(sessionId);
  const starts = prompt.waiting && !prompt.running;
  prompt.waiting = false;
  if (!starts) return setState(sessionId, 'thinking', undefined, originalEvent, projectPath);
  prompt.running = true;
  prompt.finished = false;
  sessionStates.delete(sessionId || 'unknown');
  setState(sessionId, 'thinking', undefined, 'chat.message', projectPath);
}

// Idle does not say how the turn ended. OpenCode itself ends a turn on a completed reply that asks for no more tools.
function noteReply(info) {
  if (!info || info.role !== 'assistant') return;
  promptOf(info.sessionID).finished = Boolean(info.time && info.time.completed) && !info.error && !info.summary
    && info.finish !== 'tool-calls' && info.finish !== 'unknown';
}

// A stopped session drops its queued prompts; only a prompt sent just as a turn finishes still runs.
function setStopped(sessionId, state, originalEvent, projectPath) {
  const prompt = promptOf(sessionId);
  const interrupted = prompt.running && !prompt.finished;
  if (interrupted || !prompt.running) prompt.waiting = false;
  prompt.running = false;
  setState(sessionId, state, undefined, interrupted && state === 'idle' ? 'session.aborted' : originalEvent, projectPath);
}

function permissionPost(pathname, value) {
  return postJson(
    ${DEFAULT_LOCAL_PORTS.permission},
    pathname,
    '${headerCase(LOCAL_WIRE_HEADERS.permissionToken)}',
    readToken(permissionTokenPath),
    value,
  );
}

function normalizePermission(properties, projectPath) {
  if (!properties || typeof properties !== 'object') return null;
  const permissionId = properties.id || properties.requestID;
  const sessionId = properties.sessionID;
  const permission = properties.permission || properties.type;
  if (!permissionId || !sessionId || !permission) return null;
  const rawPatterns = properties.patterns || properties.pattern;
  const patterns = Array.isArray(rawPatterns)
    ? rawPatterns
    : (typeof rawPatterns === 'string' ? [rawPatterns] : []);
  return {
    source: SOURCE,
    instanceId,
    permissionId: String(permissionId),
    sessionId: String(sessionId),
    project: projectPath,
    permission: String(permission),
    title: typeof properties.title === 'string' ? properties.title : undefined,
    patterns: patterns.filter((item) => typeof item === 'string').slice(0, 5),
  };
}

function deliveryResultFromError(error) {
  const message = String(error && (error.message || error.data?.message || error));
  return /not found|already resolved|already replied/i.test(message)
    ? 'already_resolved'
    : 'rejected';
}

async function replyOpenCode(client, input, decision, directory) {
  const reply = decision === 'allow_once' ? 'once' : 'reject';
  try {
    let result;
    if (client && client.permission && typeof client.permission.reply === 'function') {
      result = await client.permission.reply({
        requestID: input.permissionId,
        reply,
        directory,
      });
    } else if (client && typeof client.postSessionIdPermissionsPermissionId === 'function') {
      result = await client.postSessionIdPermissionsPermissionId({
        path: { id: input.sessionId, permissionID: input.permissionId },
        body: { response: reply },
        query: { directory },
      });
    } else {
      return 'rejected';
    }
    if (result && result.error) return deliveryResultFromError(result.error);
    return 'delivered';
  } catch (error) {
    return deliveryResultFromError(error);
  }
}

async function pollPermission(client, input, directory) {
  const startedAt = Date.now();
  while (activePermissions.has(input.permissionId) && Date.now() - startedAt < 90000) {
    const response = await permissionPost('${LOCAL_WIRE_PATHS.permissionDecision}', input);
    if (response.status === 410 || response.status === 404) break;
    if (response.status !== 200 || !response.body || !response.body.decisionId) {
      await new Promise((resolve) => setTimeout(resolve, 450));
      continue;
    }

    const decisionId = String(response.body.decisionId);
    let result = decisionResults.get(decisionId);
    if (!result) {
      result = await replyOpenCode(client, input, response.body.decision, directory);
      decisionResults.set(decisionId, result);
    }
    const acknowledged = await permissionPost('${LOCAL_WIRE_PATHS.permissionResult}', {
      ...input,
      decisionId,
      result,
    });
    if (acknowledged.status === 204 || acknowledged.status === 409) {
      decisionResults.delete(decisionId);
      activePermissions.delete(input.permissionId);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 450));
  }
  activePermissions.delete(input.permissionId);
}

async function registerPermission(client, properties, projectPath, directory) {
  const input = normalizePermission(properties, projectPath);
  if (!input || activePermissions.has(input.permissionId)) return;
  activePermissions.set(input.permissionId, input);
  const response = await permissionPost('${LOCAL_WIRE_PATHS.permissionRequest}', input);
  if (response.status !== 200 && response.status !== 201) {
    activePermissions.delete(input.permissionId);
    return;
  }
  setState(input.sessionId, 'waiting-permission', undefined, 'permission.request', projectPath);
  void pollPermission(client, input, directory);
}

async function resolvePermission(properties) {
  const permissionId = properties && (properties.permissionID || properties.requestID || properties.id);
  if (!permissionId) return;
  const input = {
    source: SOURCE,
    instanceId,
    permissionId: String(permissionId),
  };
  await permissionPost('${LOCAL_WIRE_PATHS.permissionResolved}', input);
  activePermissions.delete(input.permissionId);
}

const DesktopPetPlugin = async ({ client, project, directory }) => {
  const projectPath = project && (project.worktree || project.path) || directory;
  return {
  'chat.message': async (input) => {
    promptOf(input && input.sessionID).waiting = true;
  },
  'tool.execute.before': async (input) => {
    setState(input && input.sessionID, 'tool-running', input && input.tool, 'tool.execute.before', projectPath);
  },
  'tool.execute.after': async (input) => {
    setState(input && input.sessionID, 'thinking', input && input.tool, 'tool.execute.after', projectPath);
  },
  // OpenCode lifecycle notifications arrive through the generic event hook.
  // They are not direct hook keys in the current plugin API.
  event: async ({ event }) => {
    const sessionId = event && event.properties && event.properties.sessionID;
    switch (event.type) {
      case 'session.status':
        switch (event.properties.status.type) {
          case 'busy':
          case 'retry':
            setBusy(sessionId, event.type, projectPath);
            break;
          case 'idle':
            setStopped(sessionId, 'idle', event.type, projectPath);
            break;
        }
        break;
      case 'session.idle':
        setStopped(sessionId, 'idle', event.type, projectPath);
        break;
      case 'session.error':
        // The user pressed stop: not a failure, and not a finished turn either.
        if (event.properties.error && event.properties.error.name === 'MessageAbortedError') {
          setStopped(sessionId, 'idle', 'session.aborted', projectPath);
        } else {
          setStopped(sessionId, 'error', event.type, projectPath);
        }
        break;
      case 'session.created':
      case 'session.updated':
        rememberChildSession(event.properties.info);
        break;
      case 'message.updated':
        noteReply(event.properties.info);
        break;
      case 'permission.updated':
      case 'permission.asked':
        await registerPermission(client, event.properties, projectPath, directory);
        break;
      case 'permission.replied':
        await resolvePermission(event.properties);
        setState(sessionId, 'thinking', undefined, event.type, projectPath);
        break;
    }
  },
  // This hook can announce waiting state, but has no stable permission ID;
  // only permission.updated/permission.asked may create a Broker request.
  'permission.ask': async (input) => {
    setState(input && input.sessionID, 'waiting-permission', undefined, 'permission.ask', projectPath);
  },
  dispose: async () => {
    await Promise.all([...activePermissions.values()].map((input) => (
      permissionPost('${LOCAL_WIRE_PATHS.permissionResolved}', input)
    )));
    activePermissions.clear();
    decisionResults.clear();
  },
  };
};

export default DesktopPetPlugin;
export { DesktopPetPlugin };
`
}
