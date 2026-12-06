import { create } from 'zustand';
import { api, buildUiWsUrl, getToken, setToken } from '../lib/api';

let uiSocket = null;
let pollTimer = null;
let reconnectTimer = null;
let wsReprobeTimer = null;
let networkCleanup = null;
let socketGen = 0;

function stopRealtime() {
  socketGen += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (wsReprobeTimer) {
    clearInterval(wsReprobeTimer);
    wsReprobeTimer = null;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (networkCleanup) {
    networkCleanup();
    networkCleanup = null;
  }
  if (uiSocket) {
    try {
      uiSocket.close();
    } catch {
      // ignore
    }
    uiSocket = null;
  }
}

export const useStore = create((set, get) => ({
  token: getToken(),
  username: localStorage.getItem('epa_user') || '',
  loading: false,
  syncing: false,
  linkState: 'idle', // 'ws' | 'poll' | 'offline' | 'idle'
  lastSyncAt: null,
  lastSyncError: null,
  meta: { engine: '', version: '', node_version: '', realtime: '', storage: '' },
  credentials: {
    apiKey: null,
    apiKeyConfigured: false,
    webhookSigningConfigured: false,
    deviceAuthConfigured: false,
  },
  devices: [],
  payments: [],
  scripts: [],
  methods: [],
  ussdLogs: [],
  smsLogs: [],
  deviceLogs: [],
  auditLogs: [],
  toasts: [],

  toast: (message, tone = 'info') => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    set((s) => ({ toasts: [...s.toasts.slice(-2), { id, message, tone }] }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 3000);
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  setSession: (token, username = 'admin') => {
    setToken(token);
    if (token) localStorage.setItem('epa_user', username);
    else localStorage.removeItem('epa_user');
    set({ token, username });
  },

  logout: () => {
    stopRealtime();
    setToken('');
    localStorage.removeItem('epa_user');
    set({
      token: '',
      username: '',
      linkState: 'idle',
      devices: [],
      payments: [],
      scripts: [],
      methods: [],
      ussdLogs: [],
      smsLogs: [],
      deviceLogs: [],
      auditLogs: [],
      lastSyncAt: null,
      lastSyncError: null,
    });
  },

  syncAll: async (silent = false) => {
    if (!get().token) return;
    if (!silent) set({ syncing: true });
    try {
      const data = await api.sync();
      set((s) => ({
        syncing: false,
        loading: false,
        lastSyncAt: Date.now(),
        lastSyncError: null,
        linkState: s.linkState === 'offline' ? (data.realtime === 'polling' ? 'poll' : 'ws') : s.linkState,
        meta: {
          engine: data.engine || '',
          version: data.version || '',
          node_version: data.node_version || '',
          realtime: data.realtime || 'polling',
          storage: data.storage || '',
        },
        credentials: data.credentials || s.credentials,
        devices: Array.isArray(data.devices) ? data.devices : [],
        payments: Array.isArray(data.payments) ? data.payments : [],
        scripts: Array.isArray(data.scripts) ? data.scripts : [],
        methods: Array.isArray(data.methods) ? data.methods : [],
        ussdLogs: Array.isArray(data.ussd_logs) ? data.ussd_logs : [],
        smsLogs: Array.isArray(data.sms_logs) ? data.sms_logs : [],
        deviceLogs: Array.isArray(data.device_logs) ? data.device_logs : [],
        auditLogs: Array.isArray(data.audit_logs) ? data.audit_logs : s.auditLogs,
      }));
      return data;
    } catch (err) {
      set({
        syncing: false,
        loading: false,
        linkState: 'offline',
        lastSyncError: err.message || 'Sync failed',
      });
      if (!silent && err.status !== 401) {
        get().toast(err.message || 'Sync failed', 'error');
      }
      return null;
    }
  },

  startRealtime: async () => {
    stopRealtime();
    set({ loading: true });
    const data = await get().syncAll(true);
    if (!data || !get().token) return;

    const startPolling = () => {
      if (pollTimer) clearInterval(pollTimer);
      set({ linkState: 'poll' });
      pollTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && get().token) {
          get().syncAll(true);
        }
      }, 6000);
    };

    if (data.realtime === 'polling') {
      startPolling();
      return;
    }

    const gen = ++socketGen;
    let fails = 0;
    let hadConnectedOnce = false;

    const onOnline = () => {
      if (gen === socketGen && get().token) {
        get().syncAll(true);
      }
    };
    const onVisibility = () => {
      if (gen === socketGen && document.visibilityState === 'visible' && get().token) {
        get().syncAll(true);
      }
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    networkCleanup = () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
    };

    const startFallbackPolling = () => {
      startPolling();
      if (wsReprobeTimer) clearInterval(wsReprobeTimer);
      // M7: Re-probe WebSocket every 5 minutes when temporarily fallen back to polling
      wsReprobeTimer = setInterval(() => {
        if (gen !== socketGen || !get().token) return;
        if (document.visibilityState === 'visible' && get().linkState === 'poll') {
          fails = 0;
          openWs();
        }
      }, 300_000);
    };

    const openWs = () => {
      if (gen !== socketGen || !get().token) return;
      try {
        const ws = new WebSocket(buildUiWsUrl(get().token));
        uiSocket = ws;

        ws.onopen = () => {
          if (gen !== socketGen) return ws.close();
          const isReconnect = hadConnectedOnce;
          hadConnectedOnce = true;
          fails = 0;
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
          if (wsReprobeTimer) {
            clearInterval(wsReprobeTimer);
            wsReprobeTimer = null;
          }
          set({ linkState: 'ws' });
          // M7: Immediately re-sync missed events after reconnect
          if (isReconnect) get().syncAll(true);
        };

        ws.onmessage = (ev) => {
          if (gen !== socketGen) return;
          try {
            const msg = JSON.parse(ev.data);
            get()._applyEvent(msg);
          } catch {
            // ignore
          }
        };

        ws.onclose = () => {
          if (gen !== socketGen || !get().token) return;
          fails += 1;
          if (fails >= 2) {
            startFallbackPolling();
            return;
          }
          set({ linkState: 'offline' });
          reconnectTimer = setTimeout(openWs, 3000);
        };

        ws.onerror = () => {
          try { ws.close(); } catch { /* ignore */ }
        };
      } catch {
        startFallbackPolling();
      }
    };

    openWs();
  },

  stopRealtime: () => stopRealtime(),

  _applyEvent: (msg) => {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'DEVICE_STATUS': {
        if (!msg.device) return;
        set((s) => {
          const list = s.devices.filter((d) => d.device_id !== msg.device.device_id);
          list.push(msg.device);
          list.sort((a, b) => {
            if ((b.status === 'online') !== (a.status === 'online')) {
              return b.status === 'online' ? 1 : -1;
            }
            return (b.last_seen || 0) - (a.last_seen || 0);
          });
          return { devices: list };
        });
        break;
      }
      case 'DEVICE_CONFIG_UPDATED': {
        set((s) => ({
          devices: s.devices.map((d) =>
            d.device_id === msg.device_id ? { ...d, config: msg.config } : d
          ),
        }));
        break;
      }
      case 'DEVICE_SIMS': {
        if (!msg.device_id || !Array.isArray(msg.sims)) return;
        set((s) => ({
          devices: s.devices.map((d) =>
            d.device_id === msg.device_id ? { ...d, sims: msg.sims } : d
          ),
        }));
        break;
      }
      case 'DEVICE_REMOVED': {
        set((s) => ({
          devices: s.devices.filter((d) => d.device_id !== msg.device_id),
        }));
        break;
      }
      case 'PAYMENT_DETECTED': {
        if (!msg.payment) return;
        set((s) => {
          const id = msg.payment.internal_id || msg.payment.id;
          const rest = s.payments.filter((p) => (p.internal_id || p.id) !== id);
          return { payments: [msg.payment, ...rest].slice(0, 200) };
        });
        break;
      }
      case 'USSD_RESULT': {
        const entry = {
          id: `live_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          execution_id: msg.execution_id,
          device_id: msg.device_id || '',
          status: msg.status,
          response: msg.response || '',
          timestamp: msg.timestamp || Date.now(),
        };
        set((s) => ({ ussdLogs: [entry, ...s.ussdLogs].slice(0, 200) }));
        break;
      }
      case 'DEVICE_SMS': {
        const entry = {
          id: `sms_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          device_id: msg.device_id || '',
          sender: msg.sender || 'Unknown',
          body: msg.body || '',
          timestamp: msg.timestamp || Date.now(),
          is_payment: Boolean(msg.is_payment),
        };
        set((s) => ({ smsLogs: [entry, ...s.smsLogs].slice(0, 100) }));
        break;
      }
      case 'DEVICE_LOG': {
        const entry = {
          id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          device_id: msg.device_id || '',
          message: msg.message || '',
          timestamp: msg.timestamp || Date.now(),
        };
        set((s) => ({ deviceLogs: [entry, ...s.deviceLogs].slice(0, 200) }));
        break;
      }
      case 'API_HIT': {
        if (!msg.hit || !msg.hit.id) return;
        set((s) => ({
          auditLogs: [msg.hit, ...s.auditLogs.filter((a) => a.id !== msg.hit.id)].slice(0, 200),
        }));
        break;
      }
      default:
        break;
    }
  },
}));
