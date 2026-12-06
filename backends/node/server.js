'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

const {
  createApp,
  ENGINE_VERSION,
  processIncomingSms,
  processIncomingUssdResponse,
} = require('./core/app');
const { resolveDeviceIdentity, verifyAdminToken } = require('./core/auth');
const { SlidingWindowLimiter } = require('./core/ratelimit');
const { getSharedStore, normalizeTimestampMs } = require('./core/store');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function createStandaloneServer(options = {}) {
  const getStore = options.getStore || (() => getSharedStore({ isServerless: false }));
  const connectedDevices = new Map();
  const dashboardClients = new Set();
  const wsFrameLimiter = new SlidingWindowLimiter({ maxBuckets: 1000 });

  const isWsDeviceConnected = (deviceId) => {
    const ws = connectedDevices.get(deviceId);
    return Boolean(ws && ws.readyState === WebSocket.OPEN);
  };

  const dispatchToWsDevice = (deviceId, text) => {
    const ws = connectedDevices.get(deviceId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(text);
      return true;
    } catch {
      return false;
    }
  };

  const broadcastToUi = (event) => {
    if (dashboardClients.size === 0) return;
    let text;
    try {
      text = JSON.stringify(event);
    } catch {
      return;
    }
    for (const client of dashboardClients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(text);
        } catch {
          // Ignore broken socket; sweep handles cleanup
        }
      }
    }
  };

  const app = createApp({
    engine: 'node',
    realtime: 'websocket',
    isServerless: false,
    getStore,
    isWsDeviceConnected,
    dispatchToWsDevice,
    broadcastToUi,
    mountFallbackNotFound: false,
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: `Unknown route: ${req.method} ${req.originalUrl}` });
  });

  const fallbackHtml = path.resolve(__dirname, 'public', 'index.html');
  const pwaDist = path.resolve(__dirname, '..', '..', 'dashboard', 'dist');
  const hasPwa = fs.existsSync(path.join(pwaDist, 'index.html'));

  // Always expose lightweight embedded console at /console
  app.get('/console', (req, res) => {
    if (fs.existsSync(fallbackHtml)) return res.sendFile(fallbackHtml);
    res.status(404).send('Console not found');
  });

  if (hasPwa) {
    app.use(express.static(pwaDist, { maxAge: '1h', index: false }));
    app.get('*', (req, res) => {
      res.sendFile(path.join(pwaDist, 'index.html'));
    });
  } else {
    app.use(express.static(path.resolve(__dirname, 'public')));
    app.get('*', (req, res) => {
      res.sendFile(fallbackHtml);
    });
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname === '/ws') {
      const auth = resolveDeviceIdentity(
        req.headers,
        url.searchParams.get('token') || '',
        url.searchParams.get('device_id') || ''
      );
      if (!auth.ok) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        handleDeviceSocket(ws, auth.deviceId);
      });
      return;
    }

    if (url.pathname === '/ui') {
      const headerAuth = String(req.headers.authorization || '');
      const bearer = headerAuth.replace(/^Bearer\s+/i, '').trim();
      const token = (url.searchParams.get('token') || bearer).trim();
      if (!verifyAdminToken(token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        handleUiSocket(ws);
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  });

  async function handleDeviceSocket(ws, deviceId) {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const previous = connectedDevices.get(deviceId);
    connectedDevices.set(deviceId, ws);
    if (previous && previous !== ws && previous.readyState === WebSocket.OPEN) {
      try {
        previous.close(1000, 'Replaced by newer connection');
      } catch {
        // Ignore
      }
    }

    if (process.env.NODE_ENV !== 'test') {
      console.log(`[+] Device connected: ${deviceId}`);
    }

    try {
      const store = await getStore();
      await store.upsertDevice(deviceId, { transport: 'websocket' });
      const [device, config, actions] = await Promise.all([
        store.getDevice(deviceId, isWsDeviceConnected),
        store.getDeviceConfig(deviceId),
        store.drainDeviceActions(deviceId),
      ]);
      broadcastToUi({
        type: 'DEVICE_STATUS',
        device_id: deviceId,
        status: 'online',
        device,
        timestamp: Date.now(),
      });

      // Sync remote config immediately on connect
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'CONFIG_UPDATE', config }));
        for (const act of actions) {
          ws.send(JSON.stringify({ type: 'DEVICE_ACTION', action: act.action, timestamp: act.created_at }));
        }
        // Flush any queued HTTP commands unless device is paused
        if (!config.paused) {
          const pending = await store.claimPendingCommands(deviceId, 5);
          for (const cmd of pending) {
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(cmd));
          }
        }
      }
    } catch (err) {
      if (process.env.NODE_ENV !== 'test') console.error('[WS] init error:', err.message);
    }

    ws.on('message', async (raw) => {
      ws.isAlive = true;
      // Protect server against device frame flood storms (max 80 frames / 10s)
      const rate = wsFrameLimiter.check(`ws:${deviceId}`, 80, 10_000);
      if (!rate.allowed) return;

      let parsed;
      try {
        parsed = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;

      try {
        const store = await getStore();
        const msgType = String(parsed.type || '').trim().toUpperCase();

        if (msgType === 'DEVICE_INFO' || msgType === 'HEARTBEAT') {
          await store.upsertDevice(deviceId, { ...parsed, transport: 'websocket' });
          const device = await store.getDevice(deviceId, isWsDeviceConnected);
          const now = Date.now();
          if (Array.isArray(parsed.sims)) {
            broadcastToUi({ type: 'DEVICE_SIMS', device_id: deviceId, sims: device.sims, timestamp: now });
          }
          broadcastToUi({ type: 'DEVICE_STATUS', device_id: deviceId, status: 'online', device, timestamp: now });
          return;
        }

        if (msgType === 'DEVICE_SMS') {
          await processIncomingSms(store, deviceId, [parsed], broadcastToUi);
          return;
        }

        if (msgType === 'DEVICE_SMS_BATCH' && Array.isArray(parsed.messages)) {
          await processIncomingSms(store, deviceId, parsed.messages, broadcastToUi);
          return;
        }

        if (msgType === 'DEVICE_LOG' && parsed.message) {
          const message = String(parsed.message).slice(0, 2000);
          const timestamp = normalizeTimestampMs(parsed.timestamp);
          await store.addDeviceLogs(deviceId, [{ message, timestamp }]);
          broadcastToUi({ type: 'DEVICE_LOG', device_id: deviceId, message, timestamp });
          return;
        }

        // Accepts BOTH v2 { type: "USSD_RESPONSE", ... } AND legacy { execution_id, status, response }
        if (msgType === 'USSD_RESPONSE' || (parsed.execution_id && parsed.status)) {
          await processIncomingUssdResponse(store, deviceId, parsed, broadcastToUi);
        }
      } catch (err) {
        if (process.env.NODE_ENV !== 'test') {
          console.error(`[WS] Message error from ${deviceId}:`, err.message);
        }
      }
    });

    const onDisconnect = async () => {
      // Stale-socket guard: never clobber a newer active connection for same deviceId
      if (connectedDevices.get(deviceId) !== ws) return;
      connectedDevices.delete(deviceId);
      if (process.env.NODE_ENV !== 'test') {
        console.log(`[-] Device disconnected: ${deviceId}`);
      }
      try {
        const store = await getStore();
        await store.upsertDevice(deviceId, { last_seen: Date.now() });
        const device = await store.getDevice(deviceId, isWsDeviceConnected);
        broadcastToUi({
          type: 'DEVICE_STATUS',
          device_id: deviceId,
          status: 'offline',
          device,
          timestamp: Date.now(),
        });
      } catch {
        // Ignore on shutdown
      }
    };

    ws.on('close', onDisconnect);
    ws.on('error', () => {});
  }

  function handleUiSocket(ws) {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    dashboardClients.add(ws);
    ws.on('close', () => dashboardClients.delete(ws));
    ws.on('error', () => dashboardClients.delete(ws));
  }

  // 60s ping sweep cleans dead NAT/cellular sockets gently
  const pingInterval = setInterval(() => {
    for (const [, ws] of connectedDevices.entries()) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
    for (const ws of dashboardClients) {
      if (ws.isAlive === false) {
        ws.terminate();
        dashboardClients.delete(ws);
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 60_000);
  if (typeof pingInterval.unref === 'function') pingInterval.unref();

  async function close() {
    clearInterval(pingInterval);
    for (const ws of connectedDevices.values()) {
      try { ws.close(1000, 'Server shutdown'); } catch { /* ignore */ }
    }
    for (const ws of dashboardClients) {
      try { ws.close(1000, 'Server shutdown'); } catch { /* ignore */ }
    }
    connectedDevices.clear();
    dashboardClients.clear();
    await new Promise((resolve) => server.close(resolve));
  }

  return { app, server, wss, close, connectedDevices, dashboardClients };
}

if (require.main === module) {
  loadEnvFile(path.resolve(__dirname, '..', '..', '.env'));
  loadEnvFile(path.resolve(__dirname, '.env'));

  const PORT = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';
  const instance = createStandaloneServer();

  getSharedStore({ isServerless: false })
    .then((store) => {
      instance.server.listen(PORT, HOST, () => {
        console.log(`EPA Gateway (Node ${process.version}, v${ENGINE_VERSION}) on http://${HOST}:${PORT}`);
        console.log(`Storage: ${store.kind} | Realtime: WebSocket + HTTP Poll`);
        const nets = os.networkInterfaces();
        for (const name of Object.keys(nets)) {
          for (const net of nets[name] || []) {
            if (net.family === 'IPv4' && !net.internal) {
              console.log(`  LAN: http://${net.address}:${PORT}  (WS: ws://${net.address}:${PORT}/ws)`);
            }
          }
        }
      });
    })
    .catch((err) => {
      console.error('Failed to initialize storage:', err.message);
      process.exit(1);
    });

  const shutdown = () => {
    instance.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createStandaloneServer };
