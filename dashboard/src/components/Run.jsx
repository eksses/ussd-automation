import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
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
  Activity,
  Radio,
  RefreshCw,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { api } from '../lib/api';
import { extractTemplateVars, formatTime, isSensitiveVarName, makeIdempKey, timeAgo } from '../lib/format';
import { useStore } from '../store/useStore';
import { StatusBadge } from './common/StatusBadge';
import { Sheet } from './common/Sheet';
import { ConfirmSheet } from './common/ConfirmSheet';

export function Run() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const initialTab = ['scripts', 'dial', 'feed'].includes(params.get('tab'))
    ? params.get('tab')
    : 'scripts';

  const [tab, setTab] = useState(initialTab);

  const devices = useStore((s) => s.devices);
  const scripts = useStore((s) => s.scripts);
  const ussdLogs = useStore((s) => s.ussdLogs);
  const activeCommands = useStore((s) => s.activeCommands);
  const syncing = useStore((s) => s.syncing);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const [busyExec, setBusyExec] = useState(null);
  const [expandedExec, setExpandedExec] = useState({});

  // Group append-only ussd_logs by execution_id so completed/failed runs never leave stale "queued"/"running" rows looking stuck
  const groupedUssdRuns = (() => {
    const map = new Map();
    for (const row of ussdLogs) {
      const key = row.execution_id || row.id;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { key, latest: row, history: [row] });
      } else {
        existing.history.push(row);
        if ((row.timestamp || 0) > (existing.latest.timestamp || 0)) {
          existing.latest = row;
        }
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => (b.latest.timestamp || 0) - (a.latest.timestamp || 0)
    );
  })();
  const activeIdSet = new Set(activeCommands.map((c) => c.execution_id));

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
    if (f === 'hits') navigate('/logs?tab=hits', { replace: true });
    else if (f === 'logs') navigate('/logs?tab=device', { replace: true });
    else if (f === 'sms') navigate('/sms', { replace: true });
  }, [params, navigate]);

  // Poll execution status when waiting on an HTTP-polled or active run
  useEffect(() => {
    if (!lastExec || !['queued', 'dispatched', 'running'].includes(lastExec.status)) return;
    const timer = setInterval(async () => {
      try {
        const res = await api.getExecution(lastExec.execution_id);
        setLastExec(res);
        if (!['queued', 'dispatched', 'running'].includes(res?.status)) {
          syncAll(true);
        }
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
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setRunning(false);
    }
  };

  const forceCloseExecution = async (execId) => {
    if (!execId) return;
    setBusyExec(`cancel:${execId}`);
    try {
      await api.cancelExecution(execId, true);
      if (lastExec?.execution_id === execId) {
        setLastExec((e) => (e ? { ...e, status: 'cancelled', final_response: 'Force-closed by operator.' } : null));
      }
      toast('Force-closed', 'info');
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusyExec(null);
    }
  };

  const deleteExecution = async (execId) => {
    if (!execId) return;
    setBusyExec(`del:${execId}`);
    try {
      await api.deleteExecution(execId);
      if (lastExec?.execution_id === execId) setLastExec(null);
      toast('Deleted', 'success');
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusyExec(null);
    }
  };

  const clearAllActive = async (purge = false) => {
    setBusyExec(purge ? 'clear:purge' : 'clear:cancel');
    try {
      const res = await api.clearExecutions(null, purge);
      if (lastExec && ['queued', 'dispatched', 'running'].includes(lastExec.status)) {
        setLastExec(purge ? null : { ...lastExec, status: 'cancelled', final_response: 'Queue cleared.' });
      }
      toast(
        res.cleared > 0
          ? `${purge ? 'Deleted' : 'Force-closed'} ${res.cleared} job${res.cleared === 1 ? '' : 's'}`
          : 'Queue already empty',
        'info'
      );
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setBusyExec(null);
    }
  };

  const cancelCurrent = () => forceCloseExecution(lastExec?.execution_id);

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

  const parseStepDraft = (raw) => {
    const t = String(raw || '').trim();
    if (!t) return [];
    // Support quick comma-separated entry like "1, 01712345678, 500"
    if (t.includes(',')) {
      return t
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
    }
    return [t];
  };

  const saveScript = async (e) => {
    e.preventDefault();
    if (savingScript) return;
    // Auto-include any pending step still typed in the input box so users don't lose it
    const pending = parseStepDraft(sStepDraft);
    const finalSteps = [...sSteps, ...pending].slice(0, 15);
    if (pending.length > 0) {
      setSSteps(finalSteps);
      setSStepDraft('');
    }
    setSavingScript(true);
    try {
      await api.saveScript({
        id: editScript?.isNew ? undefined : editScript?.id,
        name: sName.trim(),
        ussd_code: sCode.trim(),
        steps: finalSteps,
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
    const parsed = parseStepDraft(stepDraft);
    if (parsed.length === 0 || steps.length >= 15) return;
    setSteps((s) => [...s, ...parsed].slice(0, 15));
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
              <span className="font-mono text-xs font-semibold text-slate-900 truncate">
                {lastExec.ussd_code || lastExec.execution_id}
              </span>
              <StatusBadge status={lastExec.status} />
            </div>
            {(lastExec.final_response ||
              (Array.isArray(lastExec.logs) && lastExec.logs.length > 0 && lastExec.logs[lastExec.logs.length - 1]?.response)) && (
              <p className="text-xs text-slate-600 mt-1 whitespace-pre-wrap break-words">
                {lastExec.final_response || lastExec.logs[lastExec.logs.length - 1]?.response}
              </p>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {['queued', 'dispatched', 'running'].includes(lastExec.status) && (
              <button
                type="button"
                disabled={busyExec === `cancel:${lastExec.execution_id}`}
                onClick={cancelCurrent}
                title="Force close & cancel on phone"
                className="h-7 px-2 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-[11px] font-medium inline-flex items-center gap-1 tap disabled:opacity-50"
              >
                <Ban className="w-3 h-3" />
                {lastExec.status === 'queued' ? 'Cancel' : 'Force Close'}
              </button>
            )}
            <button
              type="button"
              disabled={busyExec === `del:${lastExec.execution_id}`}
              onClick={() => deleteExecution(lastExec.execution_id)}
              title="Delete execution"
              className="w-7 h-7 rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600 flex items-center justify-center disabled:opacity-50"
              aria-label="Delete"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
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

      {/* Active Queue & Running USSD Jobs (always controllable across refreshes) */}
      {activeCommands.length > 0 && (
        <section className="card overflow-hidden border-blue-200/80">
          <div className="px-3.5 py-2.5 bg-blue-50/60 border-b border-blue-100 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse shrink-0" />
              <span className="text-xs font-semibold text-slate-800 truncate">
                Active Queue ({activeCommands.length})
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={busyExec === 'clear:cancel'}
                onClick={() => clearAllActive(false)}
                className="h-7 px-2 rounded-lg border border-rose-200 bg-white text-rose-700 text-[11px] font-medium inline-flex items-center gap-1 tap disabled:opacity-50"
              >
                <Ban className="w-3 h-3" />
                Stop All
              </button>
              <button
                type="button"
                disabled={busyExec === 'clear:purge'}
                onClick={() => clearAllActive(true)}
                title="Stop and delete all active jobs"
                className="h-7 px-2 rounded-lg border border-slate-200 bg-white text-slate-600 text-[11px] font-medium inline-flex items-center gap-1 tap disabled:opacity-50"
              >
                <Trash2 className="w-3 h-3" />
                Delete All
              </button>
            </div>
          </div>
          <div className="divide-y divide-slate-100">
            {activeCommands.map((cmd) => (
              <div key={cmd.execution_id} className="px-3.5 py-2.5 flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-xs font-semibold text-slate-900">
                      {cmd.ussd_code || cmd.execution_id}
                    </span>
                    {cmd.step_count > 0 && (
                      <span className="text-[10px] text-slate-500 font-mono bg-slate-100 px-1.5 py-0.5 rounded">
                        {Array.isArray(cmd.steps) && cmd.steps.length > 0
                          ? `→ ${cmd.steps.join(' → ')}`
                          : `${cmd.step_count} steps`}
                      </span>
                    )}
                    <StatusBadge status={cmd.status} />
                  </div>
                  <div className="text-[11px] text-slate-500 flex items-center gap-1.5 flex-wrap">
                    <span className="font-medium text-slate-700">{cmd.device_id}</span>
                    <span>·</span>
                    <span>{timeAgo(cmd.updated_at || cmd.created_at)}</span>
                  </div>
                  {cmd.final_response && (
                    <p className="text-[11px] font-mono text-slate-600 break-words">
                      {cmd.final_response}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    disabled={busyExec === `cancel:${cmd.execution_id}`}
                    onClick={() => forceCloseExecution(cmd.execution_id)}
                    className="h-7 px-2 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-[11px] font-medium inline-flex items-center gap-1 tap disabled:opacity-50"
                  >
                    <Ban className="w-3 h-3" />
                    {cmd.status === 'queued' ? 'Cancel' : 'Force Close'}
                  </button>
                  <button
                    type="button"
                    disabled={busyExec === `del:${cmd.execution_id}`}
                    onClick={() => deleteExecution(cmd.execution_id)}
                    aria-label="Delete job"
                    title="Stop & delete"
                    className="w-7 h-7 rounded-lg border border-slate-200 bg-white text-slate-400 hover:text-rose-600 hover:border-rose-200 flex items-center justify-center tap disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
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
            // Auto-include any step left in the input box even if "+ Step" wasn't clicked
            const pending = parseStepDraft(stepDraft);
            const finalSteps = [...steps, ...pending].slice(0, 15);
            if (pending.length > 0) {
              setSteps(finalSteps);
              setStepDraft('');
            }
            dispatchCommand({ ussd_code: clean, steps: finalSteps });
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
                placeholder="e.g. 1 (or 1, 2, 500)"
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
            <p className="text-[11px] text-slate-400 mt-1">
              Each step is typed into the popup and sent automatically in order.
            </p>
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

      {/* TAB 3: Clean USSD Runs History (raw HTTP/device logs live in /logs, SMS in /sms) */}
      {tab === 'feed' && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              <span className="h-8 px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 bg-slate-900 text-white shrink-0">
                <Activity className="w-3.5 h-3.5" />
                <span>USSD Runs</span>
                <span className="text-[10px] opacity-75">{groupedUssdRuns.length}</span>
              </span>
              <button
                type="button"
                onClick={() => navigate('/sms')}
                className="h-8 px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border bg-white text-slate-600 border-slate-200 hover:bg-slate-50 shrink-0 tap"
              >
                <MessageSquare className="w-3.5 h-3.5" />
                <span>SMS Box</span>
              </button>
              <button
                type="button"
                onClick={() => navigate('/logs')}
                className="h-8 px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1.5 border bg-white text-slate-600 border-slate-200 hover:bg-slate-50 shrink-0 tap"
              >
                <Radio className="w-3.5 h-3.5" />
                <span>System Logs</span>
              </button>
            </div>
            <button
              type="button"
              onClick={() => syncAll(false)}
              title="Refresh runs"
              className="h-8 w-8 rounded-lg border border-slate-200 bg-white text-slate-600 flex items-center justify-center shrink-0 tap"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="card divide-y divide-slate-100 overflow-hidden">
            {groupedUssdRuns.length === 0 ? (
              <EmptyFeed />
            ) : (
              groupedUssdRuns.slice(0, 80).map(({ key, latest, history }) => {
                  const isActive =
                    activeIdSet.has(latest.execution_id) ||
                    ['queued', 'dispatched', 'running'].includes(String(latest.status || '').toLowerCase());
                  const isOpen = Boolean(expandedExec[key]);
                  return (
                    <div key={key} className="px-4 py-2.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-xs font-semibold text-slate-800 truncate">
                            {latest.device_id || '—'}
                          </span>
                          {history.length > 1 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedExec((prev) => ({ ...prev, [key]: !prev[key] }))
                              }
                              className="text-[10px] text-slate-400 hover:text-slate-700 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-slate-100"
                            >
                              {history.length} events
                              {isOpen ? (
                                <ChevronUp className="w-2.5 h-2.5" />
                              ) : (
                                <ChevronDown className="w-2.5 h-2.5" />
                              )}
                            </button>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <StatusBadge status={latest.status} />
                          <span className="text-[10px] text-slate-400">
                            {formatTime(latest.timestamp)}
                          </span>
                          {isActive && latest.execution_id && (
                            <button
                              type="button"
                              disabled={busyExec === `cancel:${latest.execution_id}`}
                              onClick={() => forceCloseExecution(latest.execution_id)}
                              title="Force close"
                              className="h-6 px-1.5 rounded border border-rose-200 bg-rose-50 text-rose-700 text-[10px] font-medium inline-flex items-center gap-0.5 tap disabled:opacity-50"
                            >
                              <Ban className="w-2.5 h-2.5" />
                              Stop
                            </button>
                          )}
                          {latest.execution_id && (
                            <button
                              type="button"
                              disabled={busyExec === `del:${latest.execution_id}`}
                              onClick={() => deleteExecution(latest.execution_id)}
                              title="Delete run"
                              aria-label="Delete run"
                              className="w-6 h-6 rounded text-slate-400 hover:bg-rose-50 hover:text-rose-600 flex items-center justify-center disabled:opacity-50"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="text-xs text-slate-600 font-mono whitespace-pre-wrap break-words">
                        {latest.response || '—'}
                      </p>
                      {isOpen && history.length > 1 && (
                        <div className="mt-1 pl-2.5 border-l-2 border-slate-200 space-y-1">
                          {history
                            .slice()
                            .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
                            .map((ev) => (
                              <div key={ev.id} className="text-[11px] font-mono text-slate-500 flex items-start justify-between gap-2">
                                <span className="break-words">
                                  <span className="uppercase text-[10px] text-slate-400 mr-1.5">
                                    [{ev.status}]
                                  </span>
                                  {ev.response || '—'}
                                </span>
                                <span className="text-[10px] text-slate-400 shrink-0">
                                  {formatTime(ev.timestamp)}
                                </span>
                              </div>
                            ))}
                        </div>
                      )}
                    </div>
                  );
                })
            )}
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
                    const parsed = parseStepDraft(sStepDraft);
                    if (parsed.length > 0 && sSteps.length < 15) {
                      setSSteps((l) => [...l, ...parsed].slice(0, 15));
                      setSStepDraft('');
                    }
                  }
                }}
                placeholder="Step or {{AMOUNT}} (comma-separated ok)"
                className="flex-1 h-10 px-3 rounded-xl border border-slate-200 font-mono text-sm outline-none focus:border-slate-900"
              />
              <button
                type="button"
                onClick={() => {
                  const parsed = parseStepDraft(sStepDraft);
                  if (parsed.length > 0 && sSteps.length < 15) {
                    setSSteps((l) => [...l, ...parsed].slice(0, 15));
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
