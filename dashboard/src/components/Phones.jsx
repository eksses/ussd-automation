import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Smartphone,
  SlidersHorizontal,
  Home as HomeIcon,
  MessageSquare,
  Pause,
  Play,
  Ban,
  Trash2,
  Plus,
  Copy,
  Check,
  Battery,
  BatteryCharging,
  Thermometer,
  Signal,
  Lock,
  LockOpen,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  DownloadCloud,
  RefreshCw,
} from 'lucide-react';
import { api, getPublicServerUrl } from '../lib/api';
import { buildSetupUri, formatShortTime, parseCsvList, timeAgo } from '../lib/format';
import { useStore } from '../store/useStore';
import { StatusBadge } from './common/StatusBadge';
import { Sheet } from './common/Sheet';
import { ConfirmSheet } from './common/ConfirmSheet';
import { QrSvg } from './common/QrSvg';

const DEFAULT_CFG = {
  transport_mode: 'AUTO',
  execution_method: 'AUTO',
  default_sim_slot: -1,
  sms_forward_enabled: true,
  remote_debug_logs: false,
  auto_wake_and_home: true,
  dismiss_after_ussd: true,
  keep_awake_on_charge: false,
  paused: false,
  inter_command_delay_ms: 1500,
  poll_active_ms: 4000,
  poll_idle_ms: 12000,
  poll_deep_ms: 25000,
  grace_period_ms: 2000,
  step_cooldown_ms: 2000,
  step_input_delay_ms: 350,
  tier2_timeout_ms: 35000,
  settling_delay_ms: 600,
  sms_sender_allowlist: [],
};

export function Phones() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const devices = useStore((s) => s.devices);
  const credentials = useStore((s) => s.credentials);
  const auditLogs = useStore((s) => s.auditLogs);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const recentDeviceHits = auditLogs
    .filter((r) => {
      if (r.action !== 'http.hit' && r.action !== 'http.error') return false;
      const t = String(r.target || '');
      return (
        r.role === 'device' ||
        t.includes('/api/device/') ||
        t.includes('/api/ussd/pending') ||
        t.includes('/api/ussd/response') ||
        t === 'GET /api/health'
      );
    })
    .slice(0, 8);

  const [pairOpen, setPairOpen] = useState(params.get('pair') === '1');
  const [pairId, setPairId] = useState('phone-1');
  const [pairToken, setPairToken] = useState('');
  const [copied, setCopied] = useState(false);

  const [cfgDevice, setCfgDevice] = useState(null);
  const [cfgForm, setCfgForm] = useState(DEFAULT_CFG);
  const [allowlistDraft, setAllowlistDraft] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [savingCfg, setSavingCfg] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(null);

  useEffect(() => {
    if (params.get('pair') === '1') {
      setPairOpen(true);
      setParams({}, { replace: true });
    }
  }, [params, setParams]);

  const openConfig = async (device) => {
    setCfgDevice(device);
    setShowAdvanced(false);
    const merged = { ...DEFAULT_CFG, ...(device.config || {}) };
    setCfgForm(merged);
    setAllowlistDraft((merged.sms_sender_allowlist || []).join(', '));
    try {
      const res = await api.getDeviceConfig(device.device_id);
      if (res?.config) {
        const fresh = { ...DEFAULT_CFG, ...res.config };
        setCfgForm(fresh);
        setAllowlistDraft((fresh.sms_sender_allowlist || []).join(', '));
      }
    } catch {
      // keep snapshot
    }
  };

  const saveConfig = async (e) => {
    e.preventDefault();
    if (!cfgDevice || savingCfg) return;
    setSavingCfg(true);
    try {
      const payload = {
        ...cfgForm,
        sms_sender_allowlist: parseCsvList(allowlistDraft),
      };
      const res = await api.saveDeviceConfig(cfgDevice.device_id, payload);
      toast(
        res.delivery === 'websocket' ? 'Config pushed live' : 'Saved (applies on next beat)',
        'success'
      );
      setCfgDevice(null);
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setSavingCfg(false);
    }
  };

  const sendAction = async (deviceId, action, label) => {
    const key = `${deviceId}:${action}`;
    setBusyAction(key);
    try {
      const res = await api.deviceAction(deviceId, action);
      toast(
        res.delivery === 'websocket' ? `${label} sent` : `${label} queued`,
        'success'
      );
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusyAction('');
    }
  };

  const togglePause = async (device) => {
    const nextPaused = !device.config?.paused;
    try {
      await api.saveDeviceConfig(device.device_id, { paused: nextPaused });
      toast(nextPaused ? 'Paused' : 'Resumed', 'success');
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const removeDevice = (device) => setConfirmRemove(device);

  const confirmRemoveDevice = async () => {
    const device = confirmRemove;
    if (!device) return;
    setConfirmRemove(null);
    try {
      await api.deleteDevice(device.device_id);
      toast('Removed', 'success');
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const setupUri = buildSetupUri(getPublicServerUrl(), pairId, pairToken);

  const copyUri = async () => {
    try {
      await navigator.clipboard.writeText(setupUri);
      setCopied(true);
      toast('Setup code copied', 'success');
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast('Copy failed', 'error');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-lg font-bold tracking-tight">Phones</h1>
        <button
          type="button"
          onClick={() => setPairOpen(true)}
          className="h-10 px-3.5 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 tap"
        >
          <Plus className="w-4 h-4" />
          <span>Pair</span>
        </button>
      </div>

      {devices.length === 0 ? (
        <div className="card p-10 text-center space-y-3">
          <div className="w-12 h-12 rounded-2xl bg-slate-100 text-slate-400 flex items-center justify-center mx-auto">
            <Smartphone className="w-6 h-6" />
          </div>
          <p className="text-sm font-medium text-slate-600">No phones connected</p>
          <button
            type="button"
            onClick={() => setPairOpen(true)}
            className="h-10 px-4 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1.5 tap"
          >
            <Plus className="w-4 h-4" />
            <span>Pair Phone</span>
          </button>
        </div>
      ) : (
        <div className="grid md:grid-cols-2 gap-3">
          {devices.map((d) => {
            const paused = Boolean(d.config?.paused);
            const BatIcon = d.is_charging ? BatteryCharging : Battery;
            const hot = typeof d.battery_temp_c === 'number' && d.battery_temp_c >= 45;
            return (
              <article key={d.device_id} className="card p-4 space-y-3">
                {/* Header */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-sm text-slate-900 truncate">
                        {d.device_id}
                      </span>
                      <span className="text-[10px] font-medium uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">
                        {d.transport === 'websocket' ? 'WS' : 'Poll'}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 truncate mt-0.5">
                      {[d.model, d.app_version ? `v${d.app_version}` : null, timeAgo(d.last_seen)]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>
                  <StatusBadge status={paused ? 'paused' : d.status} />
                </div>

                {/* Compact Hardware Icon Chips */}
                <div className="flex flex-wrap gap-1.5 text-[11px] font-medium">
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border ${
                      d.is_charging
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                        : 'bg-slate-50 border-slate-200 text-slate-600'
                    }`}
                  >
                    <BatIcon className="w-3.5 h-3.5" />
                    {d.battery_level != null ? `${d.battery_level}%` : '—'}
                  </span>

                  {d.battery_temp_c != null && (
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border ${
                        hot
                          ? 'bg-rose-50 border-rose-200 text-rose-700'
                          : 'bg-slate-50 border-slate-200 text-slate-600'
                      }`}
                    >
                      <Thermometer className="w-3.5 h-3.5" />
                      {d.battery_temp_c}°C
                    </span>
                  )}

                  <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border bg-slate-50 border-slate-200 text-slate-600">
                    <Signal className="w-3.5 h-3.5" />
                    {d.signal_level != null ? `${d.signal_level}/4` : '—'}
                  </span>

                  {d.is_device_secure !== null && d.is_device_secure !== undefined && (
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border ${
                        d.is_device_secure
                          ? 'bg-amber-50 border-amber-200 text-amber-700'
                          : 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      }`}
                      title={
                        d.is_device_secure
                          ? 'Remove lock PIN for unattended multi-step USSD'
                          : 'Ready for unattended wake & unlock'
                      }
                    >
                      {d.is_device_secure ? (
                        <Lock className="w-3.5 h-3.5" />
                      ) : (
                        <LockOpen className="w-3.5 h-3.5" />
                      )}
                      {d.is_device_secure ? 'PIN' : 'Open'}
                    </span>
                  )}
                </div>

                {/* SIM chips */}
                {Array.isArray(d.sims) && d.sims.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {d.sims.map((sim) => (
                      <span
                        key={sim.slot}
                        className="text-[11px] bg-slate-100 text-slate-700 px-2 py-0.5 rounded-md"
                      >
                        SIM {sim.slot + 1} · {sim.carrier || 'SIM'}
                        {sim.number ? ` (${sim.number})` : ''}
                      </span>
                    ))}
                  </div>
                )}

                {/* Tactile Icon Action Row */}
                <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    onClick={() => openConfig(d)}
                    className="flex-1 h-9 px-2.5 rounded-xl bg-slate-900 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 tap"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>Config</span>
                  </button>

                  <IconAction
                    icon={HomeIcon}
                    title="Wake & Home"
                    busy={busyAction === `${d.device_id}:wake_home`}
                    onClick={() => sendAction(d.device_id, 'wake_home', 'Wake & Home')}
                  />
                  <IconAction
                    icon={Ban}
                    title="Stop USSD & Clear Queue"
                    tone="danger"
                    busy={busyAction === `${d.device_id}:clear_queue`}
                    onClick={async () => {
                      setBusyAction(`${d.device_id}:clear_queue`);
                      try {
                        await api.clearExecutions(d.device_id, false);
                        toast('Stop USSD sent & queue cleared', 'info');
                        syncAll(true);
                      } catch (err) {
                        toast(err.message, 'error');
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                  />
                  <IconAction
                    icon={MessageSquare}
                    title="Open SMS Box"
                    onClick={() => navigate(`/sms?device=${encodeURIComponent(d.device_id)}`)}
                  />
                  <IconAction
                    icon={DownloadCloud}
                    title="Sync All SMS"
                    busy={busyAction === `${d.device_id}:sync_all_sms`}
                    onClick={() => sendAction(d.device_id, 'sync_all_sms', 'Full SMS sync')}
                  />
                  <IconAction
                    icon={RefreshCw}
                    title="Refresh SIMs"
                    busy={busyAction === `${d.device_id}:refresh_sims`}
                    onClick={() => sendAction(d.device_id, 'refresh_sims', 'Refresh')}
                  />
                  <IconAction
                    icon={paused ? Play : Pause}
                    title={paused ? 'Resume' : 'Pause'}
                    tone={paused ? 'amber' : 'default'}
                    onClick={() => togglePause(d)}
                  />
                  <IconAction
                    icon={Trash2}
                    title="Remove"
                    tone="danger"
                    onClick={() => removeDevice(d)}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Recent Phone / Server Hits Card */}
      <section className="card overflow-hidden">
        <button
          type="button"
          onClick={() => navigate('/run?tab=feed&feed=hits')}
          className="w-full px-4 py-3 flex items-center justify-between border-b border-slate-100"
        >
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Recent Phone Hits ({recentDeviceHits.length})
          </span>
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-400">
            All logs
            <ChevronRight className="w-4 h-4" />
          </span>
        </button>
        {recentDeviceHits.length === 0 ? (
          <div className="p-4 text-center space-y-1">
            <div className="text-xs text-slate-500">No phone requests received yet</div>
            <p className="text-[11px] text-slate-400 font-mono break-all">
              Server URL: {getPublicServerUrl()}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {recentDeviceHits.map((h) => {
              const code = parseInt(String(h.detail || ''), 10) || 0;
              const isErr = h.action === 'http.error' || code >= 400;
              return (
                <div key={h.id} className="px-4 py-2 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="font-mono font-medium text-slate-800 truncate">{h.target}</div>
                    <div className="font-mono text-[11px] text-slate-500 truncate">
                      {h.actor || 'anon'} · {h.detail}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-0.5 shrink-0">
                    <span
                      className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border ${
                        isErr
                          ? 'bg-rose-50 text-rose-700 border-rose-200'
                          : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      }`}
                    >
                      {code || (isErr ? 'ERR' : 'OK')}
                    </span>
                    <span className="text-[10px] text-slate-400">{formatShortTime(h.timestamp)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 1-Tap Pair Phone Sheet */}
      <Sheet open={pairOpen} onClose={() => setPairOpen(false)} title="Pair Phone" icon={Smartphone}>
        <div className="space-y-3.5">
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-0.5">
            <div className="text-[11px] font-semibold text-slate-600">
              Server URL (same for Dashboard &amp; API)
            </div>
            <div className="font-mono text-xs text-slate-900 break-all">
              {getPublicServerUrl()}
            </div>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Phone ID</label>
            <input
              type="text"
              value={pairId}
              onChange={(e) => setPairId(e.target.value)}
              placeholder="phone-1"
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
            />
          </div>
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="block text-xs font-medium text-slate-500">
                Device Token
              </label>
              {credentials.deviceAuthConfigured && (
                <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200">
                  Required (DEVICE_TOKEN)
                </span>
              )}
            </div>
            <input
              type="text"
              value={pairToken}
              onChange={(e) => setPairToken(e.target.value)}
              placeholder={
                credentials.deviceAuthConfigured
                  ? 'Must match DEVICE_TOKEN env var'
                  : 'Optional (open local dev)'
              }
              className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
            />
          </div>
          <div className="flex justify-center pt-1">
            <QrSvg value={setupUri} size={172} />
          </div>
          <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 font-mono text-[11px] text-slate-700 break-all">
            {setupUri}
          </div>
          <button
            type="button"
            onClick={copyUri}
            className="w-full h-11 rounded-xl bg-slate-900 text-white text-sm font-semibold flex items-center justify-center gap-2 tap"
          >
            {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
            <span>{copied ? 'Copied' : 'Copy Setup Code'}</span>
          </button>
          <p className="text-[11px] text-slate-400 text-center">
            Scan QR with phone camera or paste into Android app → Quick Pair
          </p>
        </div>
      </Sheet>

      {/* Remote Device Configuration Sheet */}
      <Sheet
        open={Boolean(cfgDevice)}
        onClose={() => setCfgDevice(null)}
        title={cfgDevice ? cfgDevice.device_id : 'Config'}
        icon={SlidersHorizontal}
      >
        <form onSubmit={saveConfig} className="space-y-4">
          <PillRow
            label="Link"
            value={cfgForm.transport_mode}
            options={[
              ['AUTO', 'Auto'],
              ['WEBSOCKET', 'WS'],
              ['HTTP_POLL', 'Poll'],
            ]}
            onChange={(v) => setCfgForm((f) => ({ ...f, transport_mode: v }))}
          />
          <PillRow
            label="USSD"
            value={cfgForm.execution_method}
            options={[
              ['AUTO', 'Auto'],
              ['ACCESSIBILITY', 'Menu'],
              ['TELEPHONY', 'Fast'],
            ]}
            onChange={(v) => setCfgForm((f) => ({ ...f, execution_method: v }))}
          />
          <PillRow
            label="SIM"
            value={String(cfgForm.default_sim_slot)}
            options={[
              ['-1', 'Auto'],
              ['0', 'SIM 1'],
              ['1', 'SIM 2'],
            ]}
            onChange={(v) => setCfgForm((f) => ({ ...f, default_sim_slot: Number(v) }))}
          />

          <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl px-3">
            <SwitchRow
              label="Wake & Home before USSD"
              checked={cfgForm.auto_wake_and_home}
              onChange={(v) => setCfgForm((f) => ({ ...f, auto_wake_and_home: v }))}
            />
            <SwitchRow
              label="Auto-dismiss dialog"
              checked={cfgForm.dismiss_after_ussd}
              onChange={(v) => setCfgForm((f) => ({ ...f, dismiss_after_ussd: v }))}
            />
            <SwitchRow
              label="Stay awake while charging"
              checked={cfgForm.keep_awake_on_charge}
              onChange={(v) => setCfgForm((f) => ({ ...f, keep_awake_on_charge: v }))}
            />
            <SwitchRow
              label="SMS forwarding"
              checked={cfgForm.sms_forward_enabled}
              onChange={(v) => setCfgForm((f) => ({ ...f, sms_forward_enabled: v }))}
            />
            <SwitchRow
              label="Remote debug logs"
              checked={cfgForm.remote_debug_logs}
              onChange={(v) => setCfgForm((f) => ({ ...f, remote_debug_logs: v }))}
            />
            <SwitchRow
              label="Pause commands"
              checked={cfgForm.paused}
              onChange={(v) => setCfgForm((f) => ({ ...f, paused: v }))}
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">
              SMS Sender Allowlist (optional, comma-separated)
            </label>
            <input
              type="text"
              value={allowlistDraft}
              onChange={(e) => setAllowlistDraft(e.target.value)}
              placeholder="e.g. bKash, NAGAD (empty = forward all)"
              className="w-full h-10 px-3 rounded-xl border border-slate-200 text-xs font-mono outline-none focus:border-slate-900"
            />
          </div>

          <button
            type="button"
            onClick={() => setShowAdvanced((v) => !v)}
            className="w-full py-1.5 flex items-center justify-between text-xs font-medium text-slate-500"
          >
            <span>Timings & Polling (ms)</span>
            {showAdvanced ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {showAdvanced && (
            <div className="grid grid-cols-2 gap-2.5">
              {[
                ['inter_command_delay_ms', 'Gap'],
                ['step_cooldown_ms', 'Cooldown'],
                ['step_input_delay_ms', 'Input'],
                ['settling_delay_ms', 'Settle'],
                ['grace_period_ms', 'Grace'],
                ['tier2_timeout_ms', 'Timeout'],
                ['poll_active_ms', 'Poll Active'],
                ['poll_idle_ms', 'Poll Idle'],
                ['poll_deep_ms', 'Poll Deep'],
              ].map(([key, label]) => (
                <label key={key} className="block">
                  <span className="text-[11px] text-slate-500">{label}</span>
                  <input
                    type="number"
                    value={cfgForm[key]}
                    onChange={(e) =>
                      setCfgForm((f) => ({ ...f, [key]: Number(e.target.value) || 0 }))
                    }
                    className="mt-0.5 w-full h-9 px-2.5 rounded-lg border border-slate-200 text-xs outline-none focus:border-slate-900"
                  />
                </label>
              ))}
            </div>
          )}

          <button
            type="submit"
            disabled={savingCfg}
            className="w-full h-11 rounded-xl bg-slate-900 text-white text-sm font-semibold disabled:opacity-60 tap"
          >
            {savingCfg ? 'Syncing…' : 'Push Config'}
          </button>
        </form>
      </Sheet>

      <ConfirmSheet
        open={Boolean(confirmRemove)}
        onClose={() => setConfirmRemove(null)}
        onConfirm={confirmRemoveDevice}
        title="Remove Phone"
        message={
          confirmRemove
            ? `Remove "${confirmRemove.device_id}" and disconnect any active WebSocket session?`
            : ''
        }
        confirmLabel="Remove"
      />
    </div>
  );
}

function IconAction({ icon: Icon, title, onClick, busy, tone = 'default' }) {
  const cls =
    tone === 'danger'
      ? 'text-slate-400 hover:bg-rose-50 hover:text-rose-600'
      : tone === 'amber'
      ? 'bg-amber-50 text-amber-700 border-amber-200'
      : 'text-slate-600 hover:bg-slate-100';
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      title={title}
      aria-label={title}
      className={`w-9 h-9 rounded-xl border border-slate-200 flex items-center justify-center shrink-0 tap disabled:opacity-50 ${cls}`}
    >
      <Icon className={`w-4 h-4 ${busy ? 'animate-spin' : ''}`} />
    </button>
  );
}

function PillRow({ label, value, options, onChange }) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs font-medium text-slate-500 w-12 shrink-0">{label}</span>
      <div className="flex-1 grid grid-cols-3 gap-1.5 bg-slate-100 p-1 rounded-xl">
        {options.map(([val, title]) => {
          const active = value === val;
          return (
            <button
              key={val}
              type="button"
              onClick={() => onChange(val)}
              className={`h-8 rounded-lg text-xs font-medium tap ${
                active ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500'
              }`}
            >
              {title}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SwitchRow({ label, checked, onChange }) {
  return (
    <label className="flex items-center justify-between py-2.5 cursor-pointer select-none">
      <span className="text-[13px] text-slate-800">{label}</span>
      <input
        type="checkbox"
        checked={Boolean(checked)}
        onChange={(e) => onChange(e.target.checked)}
        className="w-4 h-4 accent-slate-900 rounded"
      />
    </label>
  );
}
