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
  activeCommands: [],
  smsLogs: [],
  smsTotal: 0,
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
      activeCommands: [],
      smsLogs: [],
      smsTotal: 0,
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
        activeCommands: Array.isArray(data.active_commands) ? data.active_commands : [],
        smsLogs: Array.isArray(data.sms_logs) ? data.sms_logs : [],
        smsTotal:
          typeof data.sms_total === 'number'
            ? data.sms_total
            : Array.isArray(data.sms_logs)
            ? data.sms_logs.length
            : 0,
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
      case 'COMMAND_DISPATCHED': {
        if (!msg.execution_id) return;
        const item = {
          execution_id: msg.execution_id,
          device_id: msg.device_id || '',
          ussd_code: msg.ussd_code || '',
          steps: Array.isArray(msg.steps) ? msg.steps : [],
          step_count: Array.isArray(msg.steps) ? msg.steps.length : 0,
          delivery: msg.delivery || 'http_poll',
          status: msg.delivery === 'websocket' ? 'dispatched' : 'queued',
          created_at: msg.timestamp || Date.now(),
          updated_at: msg.timestamp || Date.now(),
          final_response: null,
        };
        set((s) => ({
          activeCommands: [
            item,
            ...s.activeCommands.filter((c) => c.execution_id !== msg.execution_id),
          ].slice(0, 50),
        }));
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
        const isTerminal = ['success', 'success_forced', 'failed', 'error', 'timeout', 'cancelled'].includes(
          String(msg.status || '').toLowerCase()
        );
        set((s) => ({
          ussdLogs: [entry, ...s.ussdLogs].slice(0, 200),
          activeCommands: isTerminal
            ? s.activeCommands.filter((c) => c.execution_id !== msg.execution_id)
            : s.activeCommands.map((c) =>
                c.execution_id === msg.execution_id
                  ? {
                      ...c,
                      status: msg.status || c.status,
                      updated_at: entry.timestamp,
                      final_response: msg.response || c.final_response,
                    }
                  : c
              ),
        }));
        break;
      }
      case 'EXECUTION_DELETED': {
        if (!msg.execution_id) return;
        set((s) => ({
          activeCommands: s.activeCommands.filter((c) => c.execution_id !== msg.execution_id),
          ussdLogs: s.ussdLogs.filter((l) => l.execution_id !== msg.execution_id),
        }));
        break;
      }
      case 'QUEUE_CLEARED': {
        const ids = new Set(Array.isArray(msg.execution_ids) ? msg.execution_ids : []);
        set((s) => ({
          activeCommands: msg.device_id
            ? s.activeCommands.filter((c) => c.device_id !== msg.device_id && !ids.has(c.execution_id))
            : [],
          ussdLogs: msg.purge ? s.ussdLogs.filter((l) => !ids.has(l.execution_id)) : s.ussdLogs,
        }));
        break;
      }
      case 'DEVICE_SMS': {
        const entry = {
          id: msg.id || `sms_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          device_id: msg.device_id || '',
          sender: msg.sender || 'Unknown',
          body: msg.body || '',
          sim_slot: msg.sim_slot ?? null,
          timestamp: msg.timestamp || Date.now(),
          is_payment: Boolean(msg.is_payment),
        };
        set((s) => {
          const rest = s.smsLogs.filter((x) => x.id !== entry.id);
          const next = [entry, ...rest]
            .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
            .slice(0, 200);
          return {
            smsLogs: next,
            smsTotal: rest.length === s.smsLogs.length ? (s.smsTotal || s.smsLogs.length) + 1 : s.smsTotal,
          };
        });
        break;
      }
      case 'SMS_SYNCED': {
        get().syncAll(true);
        break;
      }
      case 'SMS_DELETED': {
        if (!msg.id) return;
        set((s) => ({
          smsLogs: s.smsLogs.filter((x) => x.id !== msg.id),
          smsTotal: Math.max(0, (s.smsTotal || s.smsLogs.length) - 1),
        }));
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
