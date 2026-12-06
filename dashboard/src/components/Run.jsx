import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Play,
  Hash,
  Terminal,
  Plus,
  Pencil,
  Trash2,
  X,
  Ban,
  MessageSquare,
  FileText,
  Activity,
  Radio,
  RefreshCw,
} from 'lucide-react';
import { api } from '../lib/api';
import { extractTemplateVars, formatTime, isSensitiveVarName, makeIdempKey } from '../lib/format';
import { useStore } from '../store/useStore';
import { StatusBadge } from './common/StatusBadge';
import { Sheet } from './common/Sheet';
import { ConfirmSheet } from './common/ConfirmSheet';

export function Run() {
  const [params, setParams] = useSearchParams();
  const initialTab = ['scripts', 'dial', 'feed'].includes(params.get('tab'))
    ? params.get('tab')
    : 'scripts';
  const initialFeed = ['hits', 'ussd', 'sms', 'logs'].includes(params.get('feed'))
    ? params.get('feed')
    : 'hits';

  const [tab, setTab] = useState(initialTab);
  const [feedTab, setFeedTab] = useState(initialFeed);
  const [hitFilter, setHitFilter] = useState('all'); // 'all' | 'device' | 'errors'

  const devices = useStore((s) => s.devices);
  const scripts = useStore((s) => s.scripts);
  const ussdLogs = useStore((s) => s.ussdLogs);
  const smsLogs = useStore((s) => s.smsLogs);
  const deviceLogs = useStore((s) => s.deviceLogs);
  const auditLogs = useStore((s) => s.auditLogs);
  const syncing = useStore((s) => s.syncing);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const httpHits = auditLogs.filter((r) => r.action === 'http.hit' || r.action === 'http.error');
  const visibleHits = httpHits.filter((r) => {
    if (hitFilter === 'errors') return r.action === 'http.error';
    if (hitFilter === 'device') {
      const t = String(r.target || '');
      return (
        r.role === 'device' ||
        t.includes('/api/device/') ||
        t.includes('/api/ussd/pending') ||
        t.includes('/api/ussd/response')
      );
    }
    return true;
  });

  const onlineDevices = devices.filter((d) => d.status === 'online');
  const [deviceId, setDeviceId] = useState('');
  const [simSlot, setSimSlot] = useState('');

  // Manual dialer state
  const [code, setCode] = useState('*121#');
  const [stepDraft, setStepDraft] = useState('');
  const [steps, setSteps] = useState([]);
  const [running, setRunning] = useState(false);
  const [lastExec, setLastExec] = useState(null);

  // Script run modal (for {{VARS}})
  const [runTarget, setRunTarget] = useState(null);
  const [varVals, setVarVals] = useState({});

  // Script edit modal
  const [editScript, setEditScript] = useState(null);
  const [sName, setSName] = useState('');
  const [sCode, setSCode] = useState('');
  const [sSteps, setSSteps] = useState([]);
  const [sStepDraft, setSStepDraft] = useState('');
  const [sSuccessPattern, setSSuccessPattern] = useState('');
  const [savingScript, setSavingScript] = useState(false);
  const [confirmDeleteScript, setConfirmDeleteScript] = useState(null);

  useEffect(() => {
    if (!deviceId && onlineDevices.length > 0) {
      setDeviceId(onlineDevices[0].device_id);
    } else if (!deviceId && devices.length > 0) {
      setDeviceId(devices[0].device_id);
    }
  }, [devices, onlineDevices, deviceId]);

  useEffect(() => {
    const t = params.get('tab');
    if (t && ['scripts', 'dial', 'feed'].includes(t)) setTab(t);
    const f = params.get('feed');
    if (f && ['hits', 'ussd', 'sms', 'logs'].includes(f)) setFeedTab(f);
  }, [params]);

  // Poll execution status when waiting on an HTTP-polled or active run
  useEffect(() => {
    if (!lastExec || !['queued', 'dispatched', 'running'].includes(lastExec.status)) return;
    const timer = setInterval(async () => {
      try {
        const res = await api.getExecution(lastExec.execution_id);
        setLastExec(res);
      } catch {
        // ignore
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [lastExec]);

  const switchTab = (next) => {
    setTab(next);
    setParams(next === 'scripts' ? {} : { tab: next }, { replace: true });
  };

  const dispatchCommand = async (payload) => {
    if (!deviceId) {
      toast('Select a phone first', 'error');
      return;
    }
    setRunning(true);
    try {
      const req = {
        ...payload,
        device_id: deviceId,
        sim_slot: simSlot === '' ? undefined : Number(simSlot),
      };
      const res = await api.trigger(req, makeIdempKey());
      setLastExec({
        execution_id: res.execution_id,
        status: res.delivery === 'websocket' ? 'dispatched' : 'queued',
        delivery: res.delivery,
        ussd_code: res.payload?.ussd_code,
        final_response: null,
      });
      toast(res.delivery === 'websocket' ? 'Sent' : 'Queued', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setRunning(false);
    }
  };

  const cancelCurrent = async () => {
    if (!lastExec?.execution_id) return;
    try {
      await api.cancelExecution(lastExec.execution_id);
      setLastExec((e) => (e ? { ...e, status: 'cancelled' } : null));
      toast('Cancelled', 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const startScript = (sc) => {
    const vars = extractTemplateVars(sc.ussd_code, sc.steps);
    if (vars.length === 0) {
      dispatchCommand({ script_id: sc.id });
    } else {
      const init = {};
      vars.forEach((v) => { init[v] = ''; });
      setVarVals(init);
      setRunTarget({ script: sc, vars });
    }
  };

  const openEditor = (sc = null) => {
    setEditScript(sc || { isNew: true });
    setSName(sc?.name || '');
    setSCode(sc?.ussd_code || '*');
    setSSteps(Array.isArray(sc?.steps) ? sc.steps.slice() : []);
    setSStepDraft('');
    setSSuccessPattern(sc?.success_pattern || '');
  };

  const saveScript = async (e) => {
    e.preventDefault();
    if (savingScript) return;
    setSavingScript(true);
    try {
      await api.saveScript({
        id: editScript?.isNew ? undefined : editScript?.id,
        name: sName.trim(),
        ussd_code: sCode.trim(),
        steps: sSteps,
        success_pattern: sSuccessPattern.trim(),
      });
      toast('Saved', 'success');
      setEditScript(null);
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setSavingScript(false);
    }
  };

  const removeScript = (sc) => setConfirmDeleteScript(sc);

  const confirmRemoveScript = async () => {
    const sc = confirmDeleteScript;
    if (!sc) return;
    setConfirmDeleteScript(null);
    try {
      await api.deleteScript(sc.id);
      toast('Deleted', 'success');
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const addManualStep = () => {
    const val = stepDraft.trim();
    if (!val || steps.length >= 15) return;
    setSteps((s) => [...s, val]);
    setStepDraft('');
  };

  const selectedDevice = devices.find((d) => d.device_id === deviceId);

  return (
    <div className="space-y-3.5">
      {/* Compact segmented top control */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex-1 sm:flex-none grid grid-cols-3 gap-1 bg-white border border-slate-200 p-1 rounded-xl">
          {[
            ['scripts', 'Scripts', Play],
            ['dial', 'Dial', Hash],
            ['feed', 'Feed', Terminal],
          ].map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => switchTab(id)}
              className={`h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 tap ${
                tab === id ? 'bg-slate-900 text-white' : 'text-slate-500'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {tab === 'scripts' && (
          <button
            type="button"
            onClick={() => openEditor(null)}
            className="h-10 px-3 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1 tap shrink-0"
          >
            <Plus className="w-4 h-4" />
            <span className="hidden sm:inline">New</span>
          </button>
        )}
      </div>

      {/* Shared Target Phone + SIM selector for Scripts & Dial */}
      {tab !== 'feed' && (
        <div className="flex gap-2">
          <select
            value={deviceId}
            onChange={(e) => setDeviceId(e.target.value)}
            aria-label="Target phone"
            className="flex-1 h-10 px-3 rounded-xl bg-white border border-slate-200 text-xs font-medium outline-none focus:border-slate-900"
          >
            {devices.length === 0 && <option value="">No phones</option>}
            {devices.map((d) => (
              <option key={d.device_id} value={d.device_id}>
                {d.status === 'online' ? '● ' : '○ '}
                {d.device_id}
                {d.config?.paused ? ' (Paused)' : ''}
              </option>
            ))}
          </select>
          <select
            value={simSlot}
            onChange={(e) => setSimSlot(e.target.value)}
            aria-label="SIM slot"
            className="w-28 h-10 px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-medium outline-none focus:border-slate-900"
          >
            <option value="">Auto SIM</option>
            {(selectedDevice?.sims?.length ? selectedDevice.sims : [{ slot: 0 }, { slot: 1 }]).map(
              (s) => (
                <option key={s.slot} value={String(s.slot)}>
                  SIM {s.slot + 1}
                  {s.carrier ? ` · ${s.carrier}` : ''}
                </option>
              )
            )}
          </select>
        </div>
      )}

      {/* Live status pill for latest execution */}
      {lastExec && tab !== 'feed' && (
        <div className="card p-3 flex items-start justify-between gap-3 bg-slate-50/70">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-semibold text-slate-900">
                {lastExec.ussd_code || lastExec.execution_id}
              </span>
              <StatusBadge status={lastExec.status} />
            </div>
            {lastExec.final_response && (
              <p className="text-xs text-slate-600 mt-1 whitespace-pre-wrap break-words">
                {lastExec.final_response}
              </p>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {lastExec.status === 'queued' && (
              <button
                type="button"
                onClick={cancelCurrent}
                title="Cancel queued"
                className="h-7 px-2 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-[11px] font-medium inline-flex items-center gap-1 tap"
              >
                <Ban className="w-3 h-3" />
                Cancel
              </button>
            )}
            <button
              type="button"
              onClick={() => setLastExec(null)}
              className="w-7 h-7 rounded-lg text-slate-400 hover:bg-slate-200/60 flex items-center justify-center"
              aria-label="Close"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* TAB 1: Scripts */}
      {tab === 'scripts' && (
        <div className="grid sm:grid-cols-2 gap-2.5">
          {scripts.map((sc) => {
            const vars = extractTemplateVars(sc.ussd_code, sc.steps);
            return (
              <div key={sc.id} className="card p-4 flex flex-col gap-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-semibold text-sm text-slate-900 truncate">{sc.name}</div>
                    <div className="font-mono text-xs text-slate-500 mt-0.5">
                      {sc.ussd_code}
                      {sc.steps?.length > 0 ? ` → ${sc.steps.length} steps` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => openEditor(sc)}
                      aria-label="Edit"
                      className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeScript(sc)}
                      aria-label="Delete"
                      className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                {vars.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {vars.map((v) => (
                      <span
                        key={v}
                        className="text-[10px] font-mono bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded"
                      >
                        {v}
                      </span>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  disabled={running || !deviceId}
                  onClick={() => startScript(sc)}
                  className="mt-auto h-10 rounded-xl bg-slate-900 text-white text-xs font-semibold flex items-center justify-center gap-1.5 disabled:opacity-40 tap"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Run</span>
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* TAB 2: Direct USSD Dialer */}
      {tab === 'dial' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const clean = code.trim();
            if (!clean) return;
            dispatchCommand({ ussd_code: clean, steps });
          }}
          className="card p-4 space-y-3.5 max-w-lg"
        >
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Code</label>
            <input
              type="text"
              inputMode="tel"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="*247#"
              required
              className="w-full h-12 px-4 rounded-xl border border-slate-200 font-mono text-lg font-semibold tracking-wide outline-none focus:border-slate-900"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">
              Menu Steps (optional)
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={stepDraft}
                onChange={(e) => setStepDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addManualStep();
                  }
                }}
                placeholder="e.g. 1"
                className="flex-1 h-10 px-3 rounded-xl border border-slate-200 text-sm font-mono outline-none focus:border-slate-900"
              />
              <button
                type="button"
                onClick={addManualStep}
                className="h-10 px-3.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700 tap"
              >
                + Step
              </button>
            </div>
            {steps.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {steps.map((st, idx) => (
                  <span
                    key={`${idx}-${st}`}
                    className="inline-flex items-center gap-1 pl-2.5 pr-1 py-1 rounded-lg bg-slate-100 text-xs font-mono text-slate-800"
                  >
                    <span className="text-slate-400">{idx + 1}.</span>
                    {st}
                    <button
                      type="button"
                      onClick={() => setSteps((list) => list.filter((_, i) => i !== idx))}
                      className="w-4 h-4 rounded hover:bg-slate-200 flex items-center justify-center text-slate-500"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={running || !deviceId}
            className="w-full h-12 rounded-xl bg-slate-900 text-white text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-40 tap"
          >
            <Play className="w-4 h-4 fill-current" />
            <span>{running ? 'Sending…' : 'Dial'}</span>
          </button>
        </form>
      )}

      {/* TAB 3: Live Feed */}
      {tab === 'feed' && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex gap-1.5 overflow-x-auto no-scrollbar">
              {[
                ['hits', 'Hits', Radio, httpHits.length],
                ['ussd', 'USSD', Activity, ussdLogs.length],
                ['sms', 'SMS', MessageSquare, smsLogs.length],
                ['logs', 'Device', FileText, deviceLogs.length],
              ].map(([id, label, Icon, count]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setFeedTab(id)}
                  className={`h-8 px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border shrink-0 tap ${
                    feedTab === id
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-600 border-slate-200'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{label}</span>
                  <span className="text-[10px] opacity-70">{count}</span>
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => syncAll(false)}
              title="Refresh logs"
              className="h-8 w-8 rounded-lg border border-slate-200 bg-white text-slate-600 flex items-center justify-center shrink-0 tap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {feedTab === 'hits' && (
            <div className="flex items-center gap-1.5">
              {[
                ['all', 'All'],
                ['device', 'Phone hits'],
                ['errors', 'Errors'],
              ].map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setHitFilter(id)}
                  className={`h-7 px-2.5 rounded-full text-[11px] font-medium border tap ${
                    hitFilter === id
                      ? 'bg-slate-800 text-white border-slate-800'
                      : 'bg-slate-50 text-slate-500 border-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          <div className="card divide-y divide-slate-100 overflow-hidden">
            {feedTab === 'hits' &&
              (visibleHits.length === 0 ? (
                <div className="p-6 text-center space-y-1">
                  <div className="text-sm text-slate-400">No server hits recorded yet</div>
                  <p className="text-[11px] text-slate-400">
                    Phone heartbeats, auth rejections (401/403/503), SMS uploads, and API calls appear here automatically.
                  </p>
                </div>
              ) : (
                visibleHits.slice(0, 100).map((h) => {
                  const statusNum = parseInt(String(h.detail || ''), 10) || 0;
                  const isErr = h.action === 'http.error' || statusNum >= 400;
                  const badgeCls =
                    statusNum >= 500
                      ? 'bg-rose-50 text-rose-700 border-rose-200'
                      : statusNum >= 400 || isErr
                      ? 'bg-amber-50 text-amber-800 border-amber-200'
                      : 'bg-emerald-50 text-emerald-700 border-emerald-200';
                  return (
                    <div key={h.id} className="px-4 py-2.5 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-mono font-semibold text-slate-900 truncate">
                          {h.target || '—'}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border ${badgeCls}`}>
                            {statusNum || (isErr ? 'ERR' : 'OK')}
                          </span>
                          <span className="text-[10px] text-slate-400">
                            {formatTime(h.timestamp)}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-slate-500">
                        <span className="truncate">
                          {h.actor || 'anon'} · {h.detail || ''}
                        </span>
                        {h.ip && <span className="text-[10px] text-slate-400 shrink-0">{h.ip}</span>}
                      </div>
                    </div>
                  );
                })
              ))}

            {feedTab === 'ussd' &&
              (ussdLogs.length === 0 ? (
                <EmptyFeed />
              ) : (
                ussdLogs.slice(0, 80).map((l) => (
                  <div key={l.id} className="px-4 py-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-800 truncate">
                        {l.device_id || '—'}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        <StatusBadge status={l.status} />
                        <span className="text-[10px] text-slate-400">
                          {formatTime(l.timestamp)}
                        </span>
                      </div>
                    </div>
                    <p className="text-xs text-slate-600 font-mono whitespace-pre-wrap break-words">
                      {l.response || '—'}
                    </p>
                  </div>
                ))
              ))}

            {feedTab === 'sms' &&
              (smsLogs.length === 0 ? (
                <EmptyFeed />
              ) : (
                smsLogs.slice(0, 80).map((s) => (
                  <div key={s.id} className="px-4 py-2.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-xs font-semibold text-slate-900 truncate">
                          {s.sender}
                        </span>
                        {s.is_payment && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-medium">
                            Pay
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] text-slate-400 shrink-0">
                        {formatTime(s.timestamp)}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 whitespace-pre-wrap break-words">
                      {s.body}
                    </p>
                  </div>
                ))
              ))}

            {feedTab === 'logs' &&
              (deviceLogs.length === 0 ? (
                <div className="p-6 text-center space-y-1">
                  <div className="text-sm text-slate-400">No device debug logs yet</div>
                  <p className="text-[11px] text-slate-400">
                    Enable &ldquo;Remote debug logs&rdquo; inside a phone&apos;s Config sheet or Android Setup to forward live log lines.
                  </p>
                </div>
              ) : (
                deviceLogs.slice(0, 80).map((l) => (
                  <div key={l.id} className="px-4 py-2 flex items-start justify-between gap-2 text-xs">
                    <div className="font-mono text-slate-700 break-words flex-1">
                      <span className="text-slate-400 mr-1.5">[{l.device_id}]</span>
                      {l.message}
                    </div>
                    <span className="text-[10px] text-slate-400 shrink-0">
                      {formatTime(l.timestamp)}
                    </span>
                  </div>
                ))
              ))}
          </div>
        </div>
      )}

      {/* Variable Input Sheet */}
      <Sheet
        open={Boolean(runTarget)}
        onClose={() => setRunTarget(null)}
        title={runTarget?.script?.name || 'Run'}
        icon={Play}
      >
        {runTarget && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const target = runTarget;
              setRunTarget(null);
              dispatchCommand({ script_id: target.script.id, variables: varVals });
            }}
            className="space-y-3"
          >
            {runTarget.vars.map((v) => (
              <div key={v}>
                <label className="block text-xs font-medium text-slate-500 mb-1">{v}</label>
                <input
                  type={isSensitiveVarName(v) ? 'password' : 'text'}
                  autoComplete="off"
                  required
                  value={varVals[v] || ''}
                  onChange={(e) => setVarVals((m) => ({ ...m, [v]: e.target.value }))}
                  className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
                />
              </div>
            ))}
            <button
              type="submit"
              className="w-full h-11 rounded-xl bg-slate-900 text-white text-sm font-semibold tap"
            >
              Run
            </button>
          </form>
        )}
      </Sheet>

      {/* Script Editor Sheet */}
      <Sheet
        open={Boolean(editScript)}
        onClose={() => setEditScript(null)}
        title={editScript?.isNew ? 'New Script' : 'Edit Script'}
        icon={Hash}
      >
        <form onSubmit={saveScript} className="space-y-3">
          <input
            type="text"
            required
            value={sName}
            onChange={(e) => setSName(e.target.value)}
            placeholder="Name (e.g. Balance)"
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
          />
          <input
            type="text"
            required
            value={sCode}
            onChange={(e) => setSCode(e.target.value)}
            placeholder="Code (e.g. *247#)"
            className="w-full h-11 px-3.5 rounded-xl border border-slate-200 font-mono text-sm outline-none focus:border-slate-900"
          />
          <div>
            <div className="flex gap-2">
              <input
                type="text"
                value={sStepDraft}
                onChange={(e) => setSStepDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    const t = sStepDraft.trim();
                    if (t && sSteps.length < 15) {
                      setSSteps((l) => [...l, t]);
                      setSStepDraft('');
                    }
                  }
                }}
                placeholder="Step or {{AMOUNT}}"
                className="flex-1 h-10 px-3 rounded-xl border border-slate-200 font-mono text-sm outline-none focus:border-slate-900"
              />
              <button
                type="button"
                onClick={() => {
                  const t = sStepDraft.trim();
                  if (t && sSteps.length < 15) {
                    setSSteps((l) => [...l, t]);
                    setSStepDraft('');
                  }
                }}
                className="h-10 px-3 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold tap"
              >
                + Add
              </button>
            </div>
            {sSteps.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {sSteps.map((st, idx) => (
                  <span
                    key={`${idx}-${st}`}
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-1 rounded-lg bg-slate-100 text-xs font-mono"
                  >
                    <span className="text-slate-400">{idx + 1}.</span>
                    {st}
                    <button
                      type="button"
                      onClick={() => setSSteps((l) => l.filter((_, i) => i !== idx))}
                      className="text-slate-500 hover:text-slate-900"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
          <input
            type="text"
            value={sSuccessPattern}
            onChange={(e) => setSSuccessPattern(e.target.value)}
            placeholder="Success regex (optional, e.g. successful|TrxID)"
            className="w-full h-10 px-3 rounded-xl border border-slate-200 font-mono text-xs outline-none focus:border-slate-900"
          />
          <button
            type="submit"
            disabled={savingScript}
            className="w-full h-11 rounded-xl bg-slate-900 text-white text-sm font-semibold disabled:opacity-60 tap"
          >
            {savingScript ? 'Saving…' : 'Save'}
          </button>
        </form>
      </Sheet>

      <ConfirmSheet
        open={Boolean(confirmDeleteScript)}
        onClose={() => setConfirmDeleteScript(null)}
        onConfirm={confirmRemoveScript}
        title="Delete Script"
        message={
          confirmDeleteScript
            ? `Delete "${confirmDeleteScript.name}"? This cannot be undone.`
            : ''
        }
        confirmLabel="Delete"
      />
    </div>
  );
}

function EmptyFeed() {
  return <div className="p-8 text-center text-sm text-slate-400">Empty</div>;
}
