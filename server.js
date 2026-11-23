import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const MCP_ENDPOINT = 'https://summit.spatialgineers.com/mcp';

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

async function callSpatialgineersMcp(toolName, args = {}) {
  const cacheKey = `${toolName}:${JSON.stringify(args)}`;
  if (mcpCache.has(cacheKey)) {
    return mcpCache.get(cacheKey);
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
  const text = payload?.result?.content?.[0]?.text;
  let parsed = text;
  if (typeof text === 'string') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }

  mcpCache.set(cacheKey, parsed);
  return parsed;
}

// Endpoint to call any Spatialgineers MCP tool from the frontend
app.post('/api/mcp', async (req, res) => {
  try {
    const { tool, arguments: args = {} } = req.body || {};
    const allowedTools = new Set([
      'sgx_become_specialist',
      'sgx_design_system',
      'sgx_assets',
      'sgx_deadlines',
      'sgx_search',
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

// Bootstrap endpoint returning official MCP assets + deadlines + specialist summary in one call
app.get('/api/mcp/bootstrap', async (_req, res) => {
  try {
    const [assets3d, marcaAssets, deadlines] = await Promise.all([
      callSpatialgineersMcp('sgx_assets', { category: '3d' }),
      callSpatialgineersMcp('sgx_assets', { category: 'marca' }),
      callSpatialgineersMcp('sgx_deadlines', {}),
    ]);
    return res.json({
      ok: true,
      endpoint: MCP_ENDPOINT,
      assets3d: assets3d?.assets || assets3d?.modelos_3d || [],
      marcaAssets: marcaAssets?.assets || [],
      deadlines: deadlines?.deadlines || deadlines || [],
    });
  } catch (err) {
    console.error('[SGX MCP Bootstrap Error]:', err);
    return res.status(502).json({
      ok: false,
      error: 'No se pudo sincronizar con summit.spatialgineers.com/mcp',
    });
  }
});

// Safe CORS asset proxy for Spatialgineers CDN & Summit 3D GLB models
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

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use(express.static(__dirname));

app.listen(PORT, HOST, () => {
  console.log(`SGX HighVis server running at http://${HOST}:${PORT}`);
});
