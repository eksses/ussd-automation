import { useState } from 'react';
import {
  FileCode2,
  KeyRound,
  Plus,
  Pencil,
  Trash2,
  FlaskConical,
  Copy,
  Eye,
  EyeOff,
  CheckCircle2,
  X,
} from 'lucide-react';
import { api, getPublicServerUrl } from '../lib/api';
import { useStore } from '../store/useStore';
import { Sheet } from './common/Sheet';

export function Setup() {
  const [tab, setTab] = useState('rules');
  const methods = useStore((s) => s.methods);
  const credentials = useStore((s) => s.credentials);
  const meta = useStore((s) => s.meta);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const [showKey, setShowKey] = useState(false);

  // Rule Editor
  const [editing, setEditing] = useState(null);
  const [name, setName] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [active, setActive] = useState(true);
  const [extractors, setExtractors] = useState([]);
  const [sampleSms, setSampleSms] = useState('');
  const [testOut, setTestOut] = useState(null);
  const [saving, setSaving] = useState(false);

  const openEditor = (m = null) => {
    setEditing(m || { isNew: true });
    setName(m?.name || '');
    setIdentifier(m?.identifier || '');
    setWebhookUrl(m?.webhook_url || '');
    setActive(m ? m.active !== false : true);
    setExtractors(
      m?.extractors?.length
        ? m.extractors.map((e) => ({ ...e }))
        : [
            { field_name: 'amount', regex: '(?i)Tk\\s+([\\d,]+(?:\\.\\d{1,2})?)', group_index: 1 },
            { field_name: 'trx_id', regex: '(?i)TrxID\\s+([A-Z0-9]+)', group_index: 1 },
          ]
    );
    setSampleSms('');
    setTestOut(null);
  };

  const runSandbox = async () => {
    if (!sampleSms.trim()) return;
    try {
      const res = await api.testMethod({ raw_text: sampleSms, extractors });
      setTestOut(res);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const saveRule = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    try {
      await api.saveMethod({
        name: name.trim(),
        identifier: identifier.trim().toLowerCase(),
        webhook_url: webhookUrl.trim(),
        active,
        extractors,
      });
      toast('Saved', 'success');
      setEditing(null);
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const deleteRule = async (m) => {
    if (!window.confirm(`Delete "${m.name}"?`)) return;
    try {
      await api.deleteMethod(m.identifier);
      toast('Deleted', 'success');
      syncAll(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  };

  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied', 'success');
    } catch {
      // ignore
    }
  };

  const base = getPublicServerUrl();
  const sampleVerify = `curl -X POST ${base}/api/verify \\
  -H "X-API-Key: ${credentials.apiKey || '<YOUR_API_KEY>'}" \\
  -H "Content-Type: application/json" \\
  -d '{"trx_id":"BK12345","amount":"500.00"}'`;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="grid grid-cols-2 gap-1 bg-white border border-slate-200 p-1 rounded-xl">
          {[
            ['rules', 'Rules', FileCode2],
            ['api', 'API', KeyRound],
          ].map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`h-8 px-4 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 tap ${
                tab === id ? 'bg-slate-900 text-white' : 'text-slate-500'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{label}</span>
            </button>
          ))}
        </div>

        {tab === 'rules' && (
          <button
            type="button"
            onClick={() => openEditor(null)}
            className="h-10 px-3 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-1 tap"
          >
            <Plus className="w-4 h-4" />
            <span>Add</span>
          </button>
        )}
      </div>

      {tab === 'rules' && (
        <div className="grid sm:grid-cols-2 gap-2.5">
          {methods.map((m) => (
            <div key={m.identifier} className="card p-4 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`w-2 h-2 rounded-full ${
                      m.active ? 'bg-emerald-500' : 'bg-slate-300'
                    }`}
                  />
                  <span className="font-semibold text-sm text-slate-900 truncate">{m.name}</span>
                  <span className="text-[10px] font-mono bg-slate-100 text-slate-500 px-1.5 py-0.5 rounded">
                    {m.identifier}
                  </span>
                </div>
                <div className="text-xs text-slate-400 mt-1">
                  {m.extractors?.length || 0} rules
                  {m.webhook_url ? ' · Webhook' : ''}
                </div>
              </div>
              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  onClick={() => openEditor(m)}
                  aria-label="Edit"
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => deleteRule(m)}
                  aria-label="Delete"
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'api' && (
        <div className="space-y-3 max-w-xl">
          <div className="card p-4 space-y-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-500 uppercase">Engine</span>
              <span className="font-mono text-slate-800">
                {[meta.engine, meta.version ? `v${meta.version}` : '', meta.storage]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </div>
            <div className="flex items-center justify-between text-xs border-t border-slate-100 pt-2.5">
              <span className="font-semibold text-slate-500 uppercase">Device Auth</span>
              <span className="text-slate-800 font-medium">
                {credentials.deviceAuthConfigured ? 'Enabled' : 'Open (dev)'}
              </span>
            </div>
            <div className="flex items-center justify-between text-xs border-t border-slate-100 pt-2.5">
              <span className="font-semibold text-slate-500 uppercase">Webhook HMAC</span>
              <span className="text-slate-800 font-medium">
                {credentials.webhookSigningConfigured ? 'SHA-256' : 'Off'}
              </span>
            </div>
            <div className="border-t border-slate-100 pt-2.5">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-xs font-semibold text-slate-500 uppercase">X-API-Key</span>
                {credentials.apiKey && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setShowKey((v) => !v)}
                      className="w-7 h-7 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center"
                    >
                      {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => copy(credentials.apiKey)}
                      className="w-7 h-7 rounded-lg text-slate-400 hover:bg-slate-100 flex items-center justify-center"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 font-mono text-xs text-slate-700 truncate">
                {credentials.apiKey
                  ? showKey
                    ? credentials.apiKey
                    : '••••••••••••••••••••'
                  : 'Set API_KEY in env'}
              </div>
            </div>
          </div>

          <div className="card p-4 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-500 uppercase">Verify cURL</span>
              <button
                type="button"
                onClick={() => copy(sampleVerify)}
                className="text-xs text-slate-500 hover:text-slate-900 inline-flex items-center gap-1"
              >
                <Copy className="w-3.5 h-3.5" />
                Copy
              </button>
            </div>
            <pre className="p-3 rounded-xl bg-slate-900 text-slate-100 text-[11px] font-mono overflow-x-auto">
              {sampleVerify}
            </pre>
          </div>
        </div>
      )}

      {/* Rule Editor + Live Regex Sandbox Sheet */}
      <Sheet
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
        title={editing?.isNew ? 'New Rule' : editing?.name || 'Rule'}
        icon={FileCode2}
      >
        <form onSubmit={saveRule} className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Name (bKash)"
              className="h-10 px-3 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
            />
            <input
              type="text"
              required
              disabled={!editing?.isNew}
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value.toLowerCase())}
              placeholder="id (bkash)"
              className="h-10 px-3 rounded-xl border border-slate-200 font-mono text-sm outline-none focus:border-slate-900 disabled:bg-slate-50"
            />
          </div>

          <input
            type="url"
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            placeholder="Webhook URL (optional)"
            className="w-full h-10 px-3 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
          />

          <label className="flex items-center justify-between px-1 py-1 text-xs font-medium text-slate-700">
            <span>Active</span>
            <input
              type="checkbox"
              checked={active}
              onChange={(e) => setActive(e.target.checked)}
              className="w-4 h-4 accent-slate-900"
            />
          </label>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-500">Extractors</span>
              <button
                type="button"
                onClick={() =>
                  setExtractors((l) => [...l, { field_name: 'sender', regex: '', group_index: 1 }])
                }
                className="text-xs font-semibold text-slate-700"
              >
                + Field
              </button>
            </div>
            {extractors.map((ext, i) => (
              <div key={i} className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    required
                    value={ext.field_name}
                    onChange={(e) =>
                      setExtractors((l) =>
                        l.map((x, j) => (j === i ? { ...x, field_name: e.target.value } : x))
                      )
                    }
                    placeholder="field"
                    className="flex-1 h-8 px-2.5 rounded-lg bg-white border border-slate-200 text-xs font-mono"
                  />
                  <input
                    type="number"
                    min={0}
                    max={20}
                    value={ext.group_index}
                    onChange={(e) =>
                      setExtractors((l) =>
                        l.map((x, j) => (j === i ? { ...x, group_index: Number(e.target.value) } : x))
                      )
                    }
                    className="w-14 h-8 px-2 rounded-lg bg-white border border-slate-200 text-xs font-mono"
                    title="Group"
                  />
                  <button
                    type="button"
                    onClick={() => setExtractors((l) => l.filter((_, j) => j !== i))}
                    className="w-8 h-8 rounded-lg text-slate-400 hover:text-rose-600 flex items-center justify-center"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <input
                  type="text"
                  required
                  value={ext.regex}
                  onChange={(e) =>
                    setExtractors((l) =>
                      l.map((x, j) => (j === i ? { ...x, regex: e.target.value } : x))
                    )
                  }
                  placeholder="Regex"
                  className="w-full h-8 px-2.5 rounded-lg bg-white border border-slate-200 text-xs font-mono"
                />
              </div>
            ))}
          </div>

          {/* Live SMS Regex Tester */}
          <div className="space-y-1.5 pt-2 border-t border-slate-100">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-500">Test SMS</span>
              <button
                type="button"
                onClick={runSandbox}
                className="text-xs font-semibold text-slate-800 inline-flex items-center gap-1"
              >
                <FlaskConical className="w-3.5 h-3.5" />
                Test
              </button>
            </div>
            <textarea
              rows={2}
              value={sampleSms}
              onChange={(e) => setSampleSms(e.target.value)}
              placeholder="Paste sample SMS…"
              className="w-full p-2.5 rounded-xl border border-slate-200 text-xs font-mono outline-none focus:border-slate-900"
            />
            {testOut && (
              <div
                className={`p-2.5 rounded-xl text-[11px] font-mono border ${
                  testOut.would_capture_payment
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-slate-50 border-slate-200 text-slate-600'
                }`}
              >
                <div className="flex items-center gap-1 font-sans font-semibold mb-1">
                  {testOut.would_capture_payment && <CheckCircle2 className="w-3.5 h-3.5" />}
                  {testOut.would_capture_payment ? 'Matches payment' : 'No capture'}
                </div>
                {JSON.stringify(testOut.fields)}
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={saving}
            className="w-full h-11 rounded-xl bg-slate-900 text-white text-sm font-semibold disabled:opacity-60 tap"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </form>
      </Sheet>
    </div>
  );
}
