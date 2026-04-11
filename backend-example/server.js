const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// Multi-device tracking
// Key: JWT or Token, Value: WebSocket connection
const connectedDevices = new Map();

// UI dashboard connections
const dashboardClients = new Set();

wss.on('connection', (ws, req) => {
    // Determine if it's the dashboard UI or an Android App connecting
    const url = new URL(req.url, `http://${req.headers.host}`);
    
    if (url.pathname === '/ui') {
        // UI connected
        dashboardClients.add(ws);
        console.log('UI Dashboard Connected.');
        broadcastToDashboards({ type: 'LOG', message: 'Dashboard connected to server.' });
        
        ws.on('close', () => dashboardClients.delete(ws));
        return;
    }

    // Otherwise, assume it's an Android Device
    // In production, validate req.headers['authorization']
    const deviceAuth = req.headers['authorization'] || `Unknown-${Math.random().toString(36).substr(2, 5)}`;
    connectedDevices.set(deviceAuth, ws);
    
    console.log(`[+] Device connected: ${deviceAuth}`);
    broadcastToDashboards({ type: 'DEVICE_STATUS', device: deviceAuth, status: 'CONNECTED' });

    ws.on('message', (message) => {
        console.log(`[!] Message from ${deviceAuth}:`, message.toString());
        // Forward message to the UI
        broadcastToDashboards({ type: 'DEVICE_MSG', device: deviceAuth, payload: message.toString() });
    });

    ws.on('close', () => {
        console.log(`[-] Device disconnected: ${deviceAuth}`);
        connectedDevices.delete(deviceAuth);
        broadcastToDashboards({ type: 'DEVICE_STATUS', device: deviceAuth, status: 'DISCONNECTED' });
    });
});

// REST fallback for Webhooks
app.post('/api/ussd/response', (req, res) => {
    console.log('[REST] Persistent fallback payload received:', req.body);
    broadcastToDashboards({ type: 'REST_MSG', payload: req.body });
    res.json({ success: true });
});

// API triggered by the UI to send USSD to a device
app.post('/api/trigger', (req, res) => {
    const { device, ussd_code, steps, timeout } = req.body;
    
    const targetWs = connectedDevices.get(device);
    if (!targetWs) {
        return res.status(404).json({ error: "Device not found or offline" });
    }

    const payload = {
        execution_id: "exec_" + Date.now(),
        ussd_code,
        steps: steps || [],
        timeout: timeout || 15000
    };

    targetWs.send(JSON.stringify(payload));
    broadcastToDashboards({ type: 'LOG', message: `Sent payload to ${device}: ${JSON.stringify(payload)}` });
    
    res.json({ success: true, payload });
});

app.get('/api/devices', (req, res) => {
    res.json({ devices: Array.from(connectedDevices.keys()) });
});

function broadcastToDashboards(data) {
    dashboardClients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(data));
        }
    });
}

const PORT = 3000;
server.listen(PORT, () => {
    console.log(`🚀 Master Backend listening on http://localhost:${PORT}`);
});
