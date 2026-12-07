import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const MCP_ENDPOINT = 'https://summit.spatialgineers.com/mcp';
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

app.use(express.json({ limit: '1mb' }));

app.use((req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=*, microphone=*');
  const blocked = ['/server.js', '/package.json', '/package-lock.json', '/metadata.json'];
  if (blocked.includes(req.path) || req.path.startsWith('/node_modules') || req.path.startsWith('/.')) {
    return res.status(404).send('Not found');
  }
  next();
});

const mcpCache = new Map();

// =========================================================================
// SPATIALGINEERS MCP v1.2.0 MARKDOWN PARSERS (Structured Data from Live MCP)
// =========================================================================
function parseAssetsMarkdown(rawText) {
  if (typeof rawText !== 'string') return [];
  const items = [];
  const lines = rawText.split('\n');
  for (const line of lines) {
    // Format: - apex drone · model · 3d: https://summit.spatialgineers.com/models/apex-drone.glb
    const match = line.match(/^\s*-\s+(.+?)\s+·\s+([^·]+?)\s+·\s+([^:]+?):\s+(https?:\/\/\S+)\s*$/);
    if (match) {
      items.push({
        name: match[1].trim(),
        type: match[2].trim(),
        category: match[3].trim(),
        url: match[4].trim(),
        source: match[4].includes('cdn.spatialgineers.com') ? 'cdn' : 'summit',
      });
    }
  }
  return items;
}

function parseDeadlinesMarkdown(rawText) {
  if (typeof rawText !== 'string') return [];
  const items = [];
  const lines = rawText.split('\n');
  for (const line of lines) {
    // Format: - **speakerTechCheck**: hasta el 8 de diciembre de 2026 (December 8, 2026) · cierra 2026-12-08T00:00:00-04:00
    const match = line.match(/^\s*-\s+\*\*([^*]+)\*\*:\s+(.+)$/);
    if (match) {
      const key = match[1].trim();
      const rest = match[2].trim();
      const [descPart, closesPart] = rest.split(/\s+·\s+cierra\s+/i);
      // Extract concise Spanish label before parenthetical English translation
      const spanishSummary = descPart.replace(/\s*\([^)]*\)\s*$/, '').trim();
      items.push({
        key,
        hasta: spanishSummary || descPart.trim(),
        fullText: descPart.trim(),
        closesAt: closesPart ? closesPart.trim() : null,
      });
    }
  }
  return items;
}

function parseSearchMarkdown(rawText) {
  if (typeof rawText !== 'string') return [];
  const results = [];
  // Sections start with: ## Title · doc `docId`
  const blocks = rawText.split(/\n(?=##\s+)/);
  for (const block of blocks) {
    const headerMatch = block.match(/^##\s+(.+?)\s+·\s+doc\s+`([^`]+)`\s*\n?([\s\S]*)$/);
    if (headerMatch) {
      const title = headerMatch[1].trim();
      const docId = headerMatch[2].trim();
      const body = headerMatch[3]
        .replace(/Siguiente:[\s\S]*$/i, '')
        .trim();
      results.push({
        id: docId,
        section: title,
        title,
        snippet: body.slice(0, 420),
      });
    }
  }
  return results;
}

function parseDocsListMarkdown(rawText) {
  if (typeof rawText !== 'string') return [];
  const docs = [];
  const blocks = rawText.split(/\n(?=##\s+`)/);
  for (const block of blocks) {
    const headerMatch = block.match(/^##\s+`([^`]+)`\s+·\s+(.+)\n([\s\S]*)$/);
    if (headerMatch) {
      const id = headerMatch[1].trim();
      const description = headerMatch[2].trim();
      const sections = [];
      for (const line of headerMatch[3].split('\n')) {
        const secMatch = line.match(/^\s*-\s+(.+)$/);
        if (secMatch) sections.push(secMatch[1].trim());
      }
      docs.push({ id, description, sections });
    }
  }
  return docs;
}

function parseSkillsListMarkdown(rawText) {
  if (typeof rawText !== 'string') return [];
  const skills = [];
  const lines = rawText.split('\n');
  for (const line of lines) {
    // Format from sgx_list_skills or sgx_search_skills:
    // - `sgx-shaders`: Los efectos WebGL...
    // - `threejs-fundamentals` (terceros): Three.js scene setup...
    const m = line.match(/^\s*-\s+`([^`]+)`(?:\s+\(([^)]+)\))?:\s+(.+)$/);
    if (m) {
      skills.push({
        id: m[1].trim(),
        collection: (m[2] || 'spatialgineers').trim(),
        description: m[3].trim(),
      });
    }
  }
  return skills;
}

async function callSpatialgineersMcp(toolName, args = {}) {
  const cacheKey = `${toolName}:${JSON.stringify(args)}`;
  const cached = mcpCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.value;
  }

  const response = await fetch(MCP_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`MCP HTTP ${response.status}`);
  }

  const payload = await response.json();
  const text = payload?.result?.content?.[0]?.text ?? '';
  let parsed = null;

  if (typeof text === 'string') {
    try {
      parsed = JSON.parse(text);
    } catch {
      // MCP v1.2.0 returns rich Markdown; parse into structured fields alongside raw text
      if (toolName === 'sgx_assets') {
        parsed = { assets: parseAssetsMarkdown(text), raw: text };
      } else if (toolName === 'sgx_deadlines') {
        parsed = { deadlines: parseDeadlinesMarkdown(text), raw: text };
      } else if (toolName === 'sgx_search') {
        parsed = { results: parseSearchMarkdown(text), raw: text };
      } else if (toolName === 'sgx_list_docs') {
        parsed = { docs: parseDocsListMarkdown(text), raw: text };
      } else if (toolName === 'sgx_list_skills' || toolName === 'sgx_search_skills') {
        parsed = { skills: parseSkillsListMarkdown(text), raw: text };
      } else {
        parsed = { raw: text, content: text };
      }
    }
  }

  mcpCache.set(cacheKey, { ts: Date.now(), value: parsed });
  return parsed;
}

// Endpoint to call any Spatialgineers MCP v1.2.0 tool from the frontend
app.post('/api/mcp', async (req, res) => {
  try {
    const { tool, arguments: args = {} } = req.body || {};
    const allowedTools = new Set([
      'sgx_start',
      'sgx_become_specialist',
      'sgx_become_guild_specialist',
      'sgx_design_system',
      'sgx_assets',
      'sgx_deadlines',
      'sgx_search',
      'sgx_list_docs',
      'sgx_get_doc',
      'sgx_list_skills',
      'sgx_search_skills',
      'sgx_get_skill',
    ]);

    if (!tool || !allowedTools.has(tool)) {
      return res.status(400).json({ error: 'Herramienta MCP no válida' });
    }

    const data = await callSpatialgineersMcp(tool, args);
    return res.json({ ok: true, tool, data });
  } catch (err) {
    console.error('[SGX MCP Error]:', err);
    return res.status(502).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Error conectando al MCP de Spatialgineers',
    });
  }
});

// Bootstrap endpoint returning live MCP v1.2.0 3D assets, textures, deadlines, docs & Spatialgineers skills
app.get('/api/mcp/bootstrap', async (_req, res) => {
  try {
    const [assets3d, textureAssets, deadlines, docsList, sgxSkills] = await Promise.all([
      callSpatialgineersMcp('sgx_assets', { category: '3d', limit: 30 }),
      callSpatialgineersMcp('sgx_assets', { category: 'texturas', limit: 20 }),
      callSpatialgineersMcp('sgx_deadlines', {}),
      callSpatialgineersMcp('sgx_list_docs', {}),
      callSpatialgineersMcp('sgx_list_skills', { collection: 'spatialgineers' }),
    ]);

    return res.json({
      ok: true,
      version: '1.2.0',
      endpoint: MCP_ENDPOINT,
      assets3d: assets3d?.assets || [],
      textures: textureAssets?.assets || [],
      deadlines: deadlines?.deadlines || [],
      docs: docsList?.docs || [],
      skills: sgxSkills?.skills || [],
    });
  } catch (err) {
    console.error('[SGX MCP Bootstrap Error]:', err);
    return res.status(502).json({
      ok: false,
      error: 'No se pudo sincronizar con summit.spatialgineers.com/mcp',
    });
  }
});

// Safe CORS asset proxy for Spatialgineers CDN & Summit 3D GLB models and textures
app.get('/api/asset', async (req, res) => {
  try {
    const targetUrl = String(req.query.url || '');
    if (!targetUrl) {
      return res.status(400).send('Missing url parameter');
    }
    const parsedUrl = new URL(targetUrl);
    const allowedHosts = new Set([
      'cdn.spatialgineers.com',
      'summit.spatialgineers.com',
      'static.wixstatic.com',
    ]);
    if (!allowedHosts.has(parsedUrl.hostname)) {
      return res.status(403).send('Host not permitted');
    }

    const upstream = await fetch(parsedUrl.toString());
    if (!upstream.ok) {
      return res.status(upstream.status).send(`Upstream error ${upstream.status}`);
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const arrayBuffer = await upstream.arrayBuffer();
    return res.send(Buffer.from(arrayBuffer));
  } catch (err) {
    console.error('[SGX Asset Proxy Error]:', err);
    return res.status(500).send('Failed to proxy asset');
  }
});

// =========================================================================
// SGX-CONTROL-REMOTO & SGX-PHONE-PAD REAL-TIME RELAY (SSE + HTTP State Sync)
// =========================================================================
const remoteRooms = new Map();
const CONTROLLER_TIMEOUT_MS = 10000;

function sanitizeRoomCode(raw) {
  const cleaned = String(raw || 'SGX1')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
  return cleaned || 'SGX1';
}

function clampAxis(val, min = -1, max = 1) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, Math.round(n * 1000) / 1000));
}

function getOrCreateRoom(roomCode) {
  const code = sanitizeRoomCode(roomCode);
  let room = remoteRooms.get(code);
  if (!room) {
    room = {
      code,
      screenState: {
        role: 'screen',
        s: 'inspect',
        model: 'SGX ICON 3D',
        pillar: 'showcase',
        pillarName: 'SGX.SHOWCASE',
        pillarColor: '#00DDFF',
        explode: 0,
        pieces: 1,
        waypointIdx: 1,
        waypointTotal: 1,
        waypointLabel: 'ORIGEN',
        isGuildHall: false,
        isHolo: false,
        isTouring: false,
        caps: [],
        ts: Date.now(),
      },
      controllers: new Map(), // cid -> { cid, name, joinedAt, lastSeen, state }
      turnCid: null,
      clients: new Set(), // { res, cid, role }
    };
    remoteRooms.set(code, room);
  }
  return room;
}

function pruneAndComputeQueue(room) {
  const now = Date.now();
  for (const [cid, ctrl] of room.controllers.entries()) {
    if (now - ctrl.lastSeen > CONTROLLER_TIMEOUT_MS) {
      room.controllers.delete(cid);
    }
  }
  const ordered = Array.from(room.controllers.values()).sort((a, b) => a.joinedAt - b.joinedAt);
  const q = ordered.slice(0, 12).map((c) => ({ cid: c.cid, name: c.name, mode: c.state?.mode || 'pad' }));
  if (!room.turnCid || !room.controllers.has(room.turnCid)) {
    room.turnCid = q[0]?.cid || null;
  }
  return { q, turn: room.turnCid };
}

function broadcastToRoom(room, eventType, payload) {
  const dataStr = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of room.clients) {
    try {
      client.res.write(dataStr);
    } catch {
      room.clients.delete(client);
    }
  }
}

app.get('/api/remote/room', (req, res) => {
  const room = getOrCreateRoom(req.query.room);
  const { q, turn } = pruneAndComputeQueue(room);
  const activeCtrl = turn ? room.controllers.get(turn)?.state || null : null;
  return res.json({
    ok: true,
    room: room.code,
    screen: { ...room.screenState, q, turn },
    activeControl: activeCtrl,
    q,
    turn,
    serverTs: Date.now(),
  });
});

app.get('/api/remote/stream', (req, res) => {
  const room = getOrCreateRoom(req.query.room);
  const cid = String(req.query.cid || `c_${Date.now()}`).slice(0, 24);
  const role = req.query.role === 'control' ? 'control' : 'screen';
  const name = String(req.query.name || `PAD-${cid.slice(-3).toUpperCase()}`).slice(0, 16);

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  if (role === 'control') {
    const existing = room.controllers.get(cid);
    room.controllers.set(cid, {
      cid,
      name,
      joinedAt: existing?.joinedAt || Date.now(),
      lastSeen: Date.now(),
      state: existing?.state || {
        role: 'control',
        cid,
        name,
        mode: 'pad',
        ix: 0,
        iz: 0,
        gx: 0,
        gy: 0,
        gz: 0,
        hx: 0,
        hy: 0,
        pinch: 0,
        gesture: 'IDLE',
        explode: -1,
        act: 0,
        cmd: '',
        arg: '',
      },
    });
  }

  const clientEntry = { res, cid, role };
  room.clients.add(clientEntry);

  const { q, turn } = pruneAndComputeQueue(room);
  const initPayload = {
    room: room.code,
    screen: { ...room.screenState, q, turn },
    activeControl: turn ? room.controllers.get(turn)?.state || null : null,
    q,
    turn,
    serverTs: Date.now(),
  };
  res.write(`event: init\ndata: ${JSON.stringify(initPayload)}\n\n`);

  if (role === 'control') {
    broadcastToRoom(room, 'queue_update', { q, turn, serverTs: Date.now() });
  }

  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(keepAlive);
    room.clients.delete(clientEntry);
    if (role === 'control') {
      room.controllers.delete(cid);
      const updated = pruneAndComputeQueue(room);
      broadcastToRoom(room, 'queue_update', { ...updated, serverTs: Date.now() });
    }
  });
});

app.post('/api/remote/state', (req, res) => {
  const body = req.body || {};
  const room = getOrCreateRoom(body.room);
  const role = body.role === 'control' ? 'control' : 'screen';
  const now = Date.now();

  if (role === 'control') {
    const cid = String(body.cid || 'ctrl_1').slice(0, 24);
    const name = String(body.name || `PAD-${cid.slice(-3).toUpperCase()}`).slice(0, 16);
    const existing = room.controllers.get(cid);

    const sanitizedControl = {
      role: 'control',
      cid,
      name,
      mode: ['pad', 'gyro', 'mediapipe'].includes(body.mode) ? body.mode : 'pad',
      ix: clampAxis(body.ix, -1, 1),
      iz: clampAxis(body.iz, -1, 1),
      gx: clampAxis(body.gx, -1, 1),
      gy: clampAxis(body.gy, -1, 1),
      gz: clampAxis(body.gz, -1, 1),
      hx: clampAxis(body.hx, 0, 1),
      hy: clampAxis(body.hy, 0, 1),
      pinch: clampAxis(body.pinch, 0, 1),
      handActive: Boolean(body.handActive),
      gesture: String(body.gesture || 'IDLE').slice(0, 20),
      explode: typeof body.explode === 'number' && body.explode >= 0 ? clampAxis(body.explode, 0, 1) : -1,
      act: Math.max(0, Math.floor(Number(body.act) || 0)),
      cmd: String(body.cmd || '').slice(0, 24),
      arg: String(body.arg || '').slice(0, 32),
      clientTs: Number(body.clientTs) || now,
      serverTs: now,
    };

    room.controllers.set(cid, {
      cid,
      name,
      joinedAt: existing?.joinedAt || now,
      lastSeen: now,
      state: sanitizedControl,
    });

    const { q, turn } = pruneAndComputeQueue(room);
    const payload = {
      room: room.code,
      control: sanitizedControl,
      isTurn: turn === cid,
      turn,
      q,
      serverTs: now,
    };
    broadcastToRoom(room, 'control_state', payload);
    return res.json({ ok: true, turn, q, isTurn: turn === cid, serverTs: now, clientTs: sanitizedControl.clientTs });
  }

  // role === 'screen' (La pantalla manda — sgx-control-remoto Rule 1)
  if (body.nextTurn && room.controllers.size > 1) {
    const ordered = Array.from(room.controllers.values()).sort((a, b) => a.joinedAt - b.joinedAt);
    const idx = ordered.findIndex((c) => c.cid === room.turnCid);
    room.turnCid = ordered[(idx + 1) % ordered.length]?.cid || null;
  }

  const { q, turn } = pruneAndComputeQueue(room);
  room.screenState = {
    role: 'screen',
    s: String(body.s || 'inspect').slice(0, 16),
    model: String(body.model || room.screenState.model).slice(0, 40),
    pillar: String(body.pillar || room.screenState.pillar).slice(0, 20),
    pillarName: String(body.pillarName || room.screenState.pillarName).slice(0, 24),
    pillarColor: String(body.pillarColor || room.screenState.pillarColor).slice(0, 16),
    explode: clampAxis(body.explode ?? room.screenState.explode, 0, 1),
    pieces: Math.max(1, Math.min(64, Math.floor(Number(body.pieces) || 1))),
    waypointIdx: Math.max(1, Math.floor(Number(body.waypointIdx) || 1)),
    waypointTotal: Math.max(1, Math.floor(Number(body.waypointTotal) || 1)),
    waypointLabel: String(body.waypointLabel || 'ORIGEN').slice(0, 28),
    isGuildHall: Boolean(body.isGuildHall),
    isHolo: Boolean(body.isHolo),
    isTouring: Boolean(body.isTouring),
    rotX: clampAxis(body.rotX ?? 0, -6.5, 6.5),
    rotY: clampAxis(body.rotY ?? 0, -6.5, 6.5),
    caps: Array.isArray(body.caps) ? body.caps.slice(0, 40) : [],
    turn,
    q,
    ts: now,
  };

  broadcastToRoom(room, 'screen_state', room.screenState);
  return res.json({ ok: true, turn, q, serverTs: now });
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use(express.static(__dirname));

app.listen(PORT, HOST, () => {
  console.log(`SGX HighVis server running at http://${HOST}:${PORT}`);
});
