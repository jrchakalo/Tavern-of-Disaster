#!/usr/bin/env node
/**
 * Soak de sessão longa — 1 Mestre + 5 jogadores + TV simbólica.
 *
 * Executa o backend real com Mongo em memória e mantém uma mesa viva por
 * `SOAK_MINUTES` (padrão 30), alternando movimentos, rolagens, chat, pings,
 * turnos, pausas, trocas de cena e reconexões. No fim, todos ressincronizam e
 * precisam convergir na mesma revisão, tokens e iniciativa, sem actionError.
 *
 * Uso:
 *   cd tests/e2e && SOAK_MINUTES=30 node ../sim/soak.mjs
 */
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const E2E_DIR = path.resolve(__dirname, '..', 'e2e');
const REPO_ROOT = path.resolve(E2E_DIR, '..', '..');
const requireFromE2E = createRequire(path.join(E2E_DIR, 'package.json'));
const { io } = requireFromE2E('socket.io-client');
const { MongoMemoryServer } = requireFromE2E('mongodb-memory-server');
const BACKEND_DIR = path.join(REPO_ROOT, 'backend');
const JWT_SECRET = process.env.SOAK_JWT_SECRET ?? 'soak-secret';
const USERS = 6;
const DURATION_MIN = Math.max(1, Number(process.env.SOAK_MINUTES ?? 30));
const ITERATION_MS = Math.max(500, Number(process.env.SOAK_ITERATION_MS ?? 1500));
const ACK_TIMEOUT_MS = 8_000;

const log = (...args) => console.log('[soak]', ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mintJwt(userId, username) {
  const now = Math.floor(Date.now() / 1000);
  const enc = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = enc({ alg: 'HS256', typ: 'JWT' });
  const payload = enc({ user: { id: userId, username }, iat: now, exp: now + 12 * 60 * 60 });
  const signature = createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

async function httpJson(url, { method = 'GET', body, token } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, json, text };
}

async function findFreePort(base = 3410) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const candidate = base + Math.floor(Math.random() * 800);
    const free = await new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => server.close(() => resolve(true)));
      server.listen(candidate, '127.0.0.1');
    });
    if (free) return candidate;
  }
  throw new Error('Sem porta livre para o backend do soak.');
}

function hashTokens(tokens) {
  return createHash('sha256')
    .update(JSON.stringify([...tokens.values()]
      .map((token) => ({
        id: String(token._id),
        squareId: token.squareId ?? null,
        name: token.name ?? null,
        remainingMovement: token.remainingMovement ?? null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id))))
    .digest('hex')
    .slice(0, 16);
}

function hashInitiative(initiative) {
  return createHash('sha256')
    .update(JSON.stringify(initiative.map((entry) => ({
      id: String(entry._id ?? ''),
      tokenId: entry.tokenId ? String(entry.tokenId) : null,
      name: entry.characterName ?? null,
      current: !!entry.isCurrentTurn,
    }))))
    .digest('hex')
    .slice(0, 16);
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve(null);
    }, ACK_TIMEOUT_MS);
    socket.emit(event, payload, (ack) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ack);
    });
  });
}

function connectSocket(url, token, label) {
  return new Promise((resolve, reject) => {
    const socket = io(url, {
      auth: { token },
      transports: ['websocket', 'polling'],
      tryAllTransports: true,
      reconnection: false,
      timeout: 10_000,
    });
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`socket ${label} não conectou`));
    }, 12_000);
    socket.on('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.on('connect_error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function makeState(label, user) {
  return {
    label,
    user,
    socket: null,
    revision: -1,
    tokens: new Map(),
    initiative: [],
    sceneId: null,
    snapshots: 0,
    patches: 0,
    actionErrors: [],
  };
}

function attach(state) {
  state.socket.onAny((event, payload) => {
    if (event === 'sessionSnapshot') {
      state.snapshots += 1;
      state.revision = Math.max(state.revision, payload.revision ?? state.revision);
      state.tokens = new Map((payload.tokens ?? []).map((token) => [String(token._id), token]));
      state.initiative = payload.initiative ?? [];
      if (payload.activeScene?._id) state.sceneId = String(payload.activeScene._id);
      return;
    }
    if (event === 'sessionPatch') {
      state.patches += 1;
      const revision = payload.revision ?? state.revision;
      if (revision <= state.revision) return;
      state.revision = revision;
      const changes = payload.changes ?? {};
      if (Array.isArray(changes.tokens)) {
        state.tokens = new Map(changes.tokens.map((token) => [String(token._id), token]));
      }
      for (const update of changes.tokenUpdates ?? []) {
        const current = state.tokens.get(String(update.tokenId));
        if (current) state.tokens.set(String(update.tokenId), { ...current, ...update.patch });
      }
      for (const removed of changes.tokensRemoved ?? []) state.tokens.delete(String(removed));
      if (Array.isArray(changes.initiative)) state.initiative = changes.initiative;
      if (changes.activeScene?._id) state.sceneId = String(changes.activeScene._id);
      return;
    }
    if (event === 'actionError') state.actionErrors.push(payload);
  });
}

async function join(socket, tableId) {
  const ack = await emitWithAck(socket, 'joinTable', { tableId });
  return ack?.ok === true;
}

async function resync(state, tableId) {
  const ack = await emitWithAck(state.socket, 'requestResync', { tableId });
  await sleep(150);
  return ack?.ok === true;
}

async function main() {
  let mongo;
  let backend;
  let tmpDir;
  let baseUrl;
  let tableId;
  let inviteCode;
  let sceneIds = [];
  const users = [];
  const states = [];
  const backendLog = [];
  const startedAt = Date.now();
  const deadline = startedAt + DURATION_MIN * 60_000;
  let backendExited = null;
  let rssSamples = [];

  const cleanup = async () => {
    for (const state of states) {
      try { state.socket?.close(); } catch { /* já fechado */ }
    }
    if (backend?.pid) {
      try { process.kill(-backend.pid, 'SIGTERM'); } catch { /* já saiu */ }
      await sleep(1_000);
      try { process.kill(-backend.pid, 'SIGKILL'); } catch { /* já saiu */ }
    }
    try { await mongo?.stop(); } catch { /* já parado */ }
    try { if (tmpDir) await rm(tmpDir, { recursive: true, force: true }); } catch { /* já removido */ }
  };

  try {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'tavern-soak-'));
    const port = await findFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    mongo = await MongoMemoryServer.create();
    backend = spawn('npm', ['run', 'start:test'], {
      cwd: BACKEND_DIR,
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: 'test',
        JWT_SECRET,
        MONGO_URI: mongo.getUri(),
        STORAGE_DRIVER: 'local',
        LOCAL_UPLOAD_DIR: path.join(tmpDir, 'uploads'),
        LOGIN_RATE_LIMIT_POINTS: '10000',
        CREATE_RATE_LIMIT_POINTS: '10000',
        RATE_LIMIT_DURATION_SECONDS: '300',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const capture = (chunk) => {
      backendLog.push(chunk.toString());
      if (backendLog.length > 400) backendLog.shift();
    };
    backend.stdout?.on('data', capture);
    backend.stderr?.on('data', capture);
    backend.on('exit', (code, signal) => { backendExited = { code, signal }; });

    const readyDeadline = Date.now() + 120_000;
    let ready = false;
    while (Date.now() < readyDeadline) {
      if (backendExited) throw new Error(`backend saiu (${JSON.stringify(backendExited)})`);
      try {
        const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2_000) });
        if (response.ok) { ready = true; break; }
      } catch { /* subindo */ }
      await sleep(500);
    }
    if (!ready) throw new Error('backend não respondeu /health em 120s');
    log(`backend ${baseUrl} no ar; duração ${DURATION_MIN} min`);

    for (let index = 0; index < USERS; index += 1) {
      const role = index === 0 ? 'dm' : `player${index}`;
      const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const username = `${role}-${unique}`.slice(0, 50);
      const email = `${role}-${unique}@soak.test`;
      const password = 'Test123!';
      const registered = await httpJson(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        body: { username, email, password },
      });
      if (registered.status !== 201) throw new Error(`register ${email}: ${registered.status}`);
      const id = registered.json.user.id;
      users.push({ id, username, token: mintJwt(id, username), role: index === 0 ? 'DM' : 'PLAYER' });
    }

    const created = await httpJson(`${baseUrl}/api/tables/create`, {
      method: 'POST',
      token: users[0].token,
      body: { name: `Soak ${new Date().toISOString()}` },
    });
    if (created.status !== 201) throw new Error(`create table: ${created.status} ${created.text}`);
    tableId = created.json._id;
    inviteCode = created.json.inviteCode;
    for (const user of users.slice(1)) {
      const joined = await httpJson(`${baseUrl}/api/tables/join`, {
        method: 'POST',
        token: user.token,
        body: { inviteCode },
      });
      if (joined.status !== 200) throw new Error(`join ${user.username}: ${joined.status}`);
    }

    for (const user of users) {
      const state = makeState(user.role === 'DM' ? 'dm' : user.username, user);
      state.socket = await connectSocket(baseUrl, user.token, state.label);
      attach(state);
      if (!(await join(state.socket, tableId))) throw new Error(`joinTable ${state.label}`);
      states.push(state);
    }
    const dm = states[0];
    await sleep(500);
    if (!dm.sceneId) throw new Error('snapshot inicial sem cena ativa');
    sceneIds = [dm.sceneId];

    // Segunda cena para alternar sem recriar a cada ciclo.
    const secondScene = await httpJson(`${baseUrl}/api/tables/${tableId}/scenes`, {
      method: 'POST',
      token: users[0].token,
      body: {
        name: 'Soak — segunda cena',
        imageUrl: '',
        type: 'battlemap',
        gridWidth: 20,
        gridHeight: 20,
        metersPerSquare: 1.5,
        activate: false,
      },
    });
    if (secondScene.status === 201 && secondScene.json?._id) sceneIds.push(String(secondScene.json._id));
    log(`mesa ${tableId}; cenas ${sceneIds.length}; clientes ${states.length}`);

    await emitWithAck(dm.socket, 'requestUpdateSessionStatus', { tableId, newStatus: 'LIVE' });
    await sleep(300);
    await emitWithAck(dm.socket, 'requestPlaceToken', {
      tableId,
      sceneId: dm.sceneId,
      squareId: 'sq-25',
      name: 'Soak Hero',
      size: 'Pequeno/Médio',
      movement: 999,
    });
    await sleep(300);
    await resync(dm, tableId);
    let tokenId = [...dm.tokens.keys()][0];
    if (!tokenId) throw new Error('token de soak não foi criado');
    await emitWithAck(dm.socket, 'requestAddCharacterToInitiative', {
      tableId,
      sceneId: dm.sceneId,
      tokenId,
    });
    await sleep(250);
    await resync(dm, tableId);
    log(`token ${tokenId}; iniciativa ${dm.initiative.length}`);

    let iteration = 0;
    let lastCheckpoint = Date.now();
    let lastRssAt = 0;
    while (Date.now() < deadline && !backendExited) {
      iteration += 1;
      const roll = Math.random();
      try {
        if (roll < 0.38) {
          const target = `sq-${Math.floor(Math.random() * 400)}`;
          const ack = await emitWithAck(dm.socket, 'requestMoveToken', {
            tableId,
            tokenId,
            targetSquareId: target,
          });
          if (!ack?.ok) dm.actionErrors.push({ event: 'move', ack });
        } else if (roll < 0.60) {
          const actor = states[1 + (iteration % (states.length - 1))];
          const ack = await emitWithAck(actor.socket, 'requestRollDice', {
            tableId,
            expression: `1d20+${iteration % 7}`,
            metadata: `Soak ${iteration}`,
          });
          if (!ack?.ok) actor.actionErrors.push({ event: 'roll', ack });
        } else if (roll < 0.74) {
          const actor = states[1 + (iteration % (states.length - 1))];
          const ack = await emitWithAck(actor.socket, 'requestSendChatMessage', {
            tableId,
            text: `soak ${iteration}`,
          });
          if (!ack?.ok) actor.actionErrors.push({ event: 'chat', ack });
        } else if (roll < 0.84) {
          const actor = states[1 + (iteration % (states.length - 1))];
          const pingSquare = Math.floor(Math.random() * 400);
          const ack = await emitWithAck(actor.socket, 'requestPing', {
            tableId,
            sceneId: dm.sceneId,
            squareId: `sq-${pingSquare}`,
            x: pingSquare % 20,
            y: Math.floor(pingSquare / 20),
          });
          if (!ack?.ok) actor.actionErrors.push({ event: 'ping', ack });
        } else if (roll < 0.92) {
          // Sem iniciativa povoada, nextTurn é validação esperada; o soak não
          // cria fichas/entradas para manter o foco no estado da mesa.
          if (dm.initiative.length === 0) {
            await sleep(0);
          } else {
            const ack = await emitWithAck(dm.socket, 'requestNextTurn', {
              tableId,
              sceneId: dm.sceneId,
              expectedRevision: Math.max(0, dm.revision),
            });
            // Conflito aqui é esperado se outro cliente avançou; não conta como erro.
            if (!ack?.ok && ack?.error?.code !== 'CONFLICT') dm.actionErrors.push({ event: 'turn', ack });
          }
        } else if (roll < 0.96 && sceneIds.length > 1) {
          const target = sceneIds.find((id) => id !== dm.sceneId) ?? sceneIds[0];
          const ack = await emitWithAck(dm.socket, 'requestSetActiveScene', {
            tableId,
            sceneId: target,
            expectedRevision: Math.max(0, dm.revision),
          });
          if (!ack?.ok && ack?.error?.code !== 'CONFLICT') dm.actionErrors.push({ event: 'scene', ack });
        } else {
          const pausing = Math.random() < 0.5;
          const ack = await emitWithAck(dm.socket, 'requestUpdateSessionStatus', {
            tableId,
            newStatus: pausing ? 'PAUSED' : 'LIVE',
            pauseSeconds: pausing ? 10 : undefined,
          });
          if (!ack?.ok) dm.actionErrors.push({ event: 'status', ack });
        }

        if (iteration % 25 === 0) {
          const victim = states[1 + (iteration % (states.length - 1))];
          victim.socket.close();
          victim.socket = await connectSocket(baseUrl, victim.user.token, victim.label);
          attach(victim);
          await join(victim.socket, tableId);
          await resync(victim, tableId);
        }
        if (iteration % 17 === 0) {
          await resync(states[1 + (iteration % (states.length - 1))], tableId);
        }
      } catch (error) {
        dm.actionErrors.push({ event: 'iteration', message: error instanceof Error ? error.message : String(error) });
      }

      const now = Date.now();
      if (now - lastRssAt > 60_000) {
        lastRssAt = now;
        try {
          const rss = Number((await import('node:fs')).readFileSync(`/proc/${backend.pid}/status`, 'utf8')
            .match(/VmRSS:\s+(\d+)/)?.[1] ?? 0);
          rssSamples.push({ at: new Date().toISOString(), rssKb: rss, iteration });
          log(`rss ${Math.round(rss / 1024)} MB; iteração ${iteration}`);
        } catch { /* sem /proc */ }
      }
      if (now - lastCheckpoint > 5 * 60_000) {
        lastCheckpoint = now;
        const revisions = states.map((state) => state.revision);
        log(`checkpoint: ${iteration} iterações; revisões ${Math.min(...revisions)}..${Math.max(...revisions)}`);
      }
      await sleep(ITERATION_MS);
    }

    // Volta à cena do token para a convergência comparar estado não vazio.
    if (sceneIds.length > 1 && dm.sceneId !== sceneIds[0]) {
      await emitWithAck(dm.socket, 'requestSetActiveScene', {
        tableId,
        sceneId: sceneIds[0],
        expectedRevision: Math.max(0, dm.revision),
      });
      await sleep(500);
    }
    // Convergência final: todos ressincronizam e comparam estado canônico.
    for (const state of states) await resync(state, tableId);
    await sleep(1_500);
    const revisions = states.map((state) => state.revision);
    const tokenHashes = states.map((state) => hashTokens(state.tokens));
    const initiativeHashes = states.map((state) => hashInitiative(state.initiative));
    const actionErrors = states.reduce((total, state) => total + state.actionErrors.length, 0);
    const disconnected = states.filter((state) => !state.socket.connected).length;
    const revisionOk = Math.max(...revisions) - Math.min(...revisions) === 0 && revisions[0] > 0;
    const stateOk = new Set(tokenHashes).size === 1 && new Set(initiativeHashes).size === 1;
    const pass = revisionOk && stateOk && actionErrors === 0 && disconnected === 0 && !backendExited;

    const report = {
      result: pass ? 'PASS' : 'FAIL',
      durationMs: Date.now() - startedAt,
      iterations: iteration,
      clients: states.length,
      tableId,
      revision: revisions[0],
      tokenHash: tokenHashes[0],
      initiativeHash: initiativeHashes[0],
      actionErrors,
      disconnected,
      backendExited,
      rssSamples,
      perClient: states.map((state) => ({
        label: state.label,
        revision: state.revision,
        snapshots: state.snapshots,
        patches: state.patches,
        actionErrors: state.actionErrors.length,
        firstErrors: state.actionErrors.slice(0, 3),
        connected: state.socket.connected,
      })),
    };
    console.log('===== SOAK (JSON) =====');
    console.log(JSON.stringify(report, null, 2));
    console.log('===== FIM DO SOAK =====');
    if (!pass) process.exitCode = 1;
    log(pass ? 'PASS: mesa convergiu sem erros de ação.' : 'FAIL: divergência ou erros no soak.');
  } catch (error) {
    console.error('[soak] FATAL', error);
    if (backendLog.length) console.error(backendLog.join('').slice(-4000));
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

await main();
