import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  FileCode2,
  KeyRound,
  ScrollText,
  Plus,
  Pencil,
  Trash2,
  FlaskConical,
  Copy,
  Eye,
  EyeOff,
  CheckCircle2,
  ShieldAlert,
  RefreshCw,
  ChevronRight,
  Radio,
  X,
} from 'lucide-react';
import { api, getPublicServerUrl } from '../lib/api';
import { formatTime, parseCsvList } from '../lib/format';
import { useStore } from '../store/useStore';
import { Sheet } from './common/Sheet';
import { ConfirmSheet } from './common/ConfirmSheet';
import { SecretsCard } from './SecretsCard';
import { StatementCheck } from './StatementCheck';

export function Setup() {
  const navigate = useNavigate();
  const [tab, setTab] = useState('rules');
  const methods = useStore((s) => s.methods);
  const credentials = useStore((s) => s.credentials);
  const meta = useStore((s) => s.meta);
  const syncAll = useStore((s) => s.syncAll);
  const toast = useStore((s) => s.toast);

  const [showKey, setShowKey] = useState(false);

  // Audit Log tab
  const [auditLogs, setAuditLogs] = useState([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditNote, setAuditNote] = useState('');

  // Rule Editor
  const [editing, setEditing] = useState(null);
  const [name, setName] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [allowedSendersDraft, setAllowedSendersDraft] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [active, setActive] = useState(true);
  const [extractors, setExtractors] = useState([]);
  const [sampleSender, setSampleSender] = useState('');
  const [sampleSms, setSampleSms] = useState('');
  const [testOut, setTestOut] = useState(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(null);

  const loadAudit = async () => {
    setAuditLoading(true);
    setAuditNote('');
    try {
      const rows = await api.getAuditLogs(100);
      setAuditLogs(Array.isArray(rows) ? rows : []);
    } catch (err) {
      setAuditLogs([]);
      setAuditNote(
        err.status === 404
          ? 'Audit log endpoint is available on the Node.js engine.'
          : err.message || 'Unable to load audit log.'
      );
    } finally {
      setAuditLoading(false);
    }
  };

  useEffect(() => {
    if (tab === 'audit') loadAudit();
  }, [tab]);

  const openEditor = (m = null) => {
    setEditing(m || { isNew: true });
    setName(m?.name || '');
    setIdentifier(m?.identifier || '');
    setAllowedSendersDraft(
      Array.isArray(m?.allowed_senders) ? m.allowed_senders.join(', ') : ''
    );
    setWebhookUrl(m?.webhook_url || '');
    setActive(m ? m.active !== false : true);
    setExtractors(
      m?.extractors?.length
        ? m.extractors.map((e) => ({ ...e }))
        : [
            {
              field_name: 'amount',
              regex: '(?i)(?:received|cash in)\\s+Tk\\s+([\\d,]+(?:\\.\\d{1,2})?)',
              group_index: 1,
            },
            { field_name: 'trx_id', regex: '(?i)TrxID\\s+([A-Z0-9]+)', group_index: 1 },
          ]
    );
    setSampleSender(Array.isArray(m?.allowed_senders) && m.allowed_senders[0] ? m.allowed_senders[0] : '');
    setSampleSms('');
    setTestOut(null);
  };

  const runSandbox = async () => {
    if (!sampleSms.trim()) return;
    try {
      const res = await api.testMethod({
        raw_text: sampleSms,
        sms_sender: sampleSender.trim(),
        allowed_senders: parseCsvList(allowedSendersDraft),
        extractors,
      });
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
        allowed_senders: parseCsvList(allowedSendersDraft),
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

  const confirmDeleteRule = async () => {
    const m = confirmDelete;
    if (!m) return;
    setConfirmDelete(null);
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
  -d '{"trx_id":"BK12345","method":"bkash","order_id":"ORD-1001","amount":"500.00"}'`;

  return (
    <div className="space-y-4">
      {/* Deep link card to technical System Logs (HTTP hits, device debug logs, audit) */}
      <button
        type="button"
        onClick={() => navigate('/logs')}
        className="w-full card px-4 py-3 flex items-center justify-between gap-3 text-left hover:border-slate-300 tap"
      >
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-9 h-9 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
            <Radio className="w-4 h-4" />
          </span>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-slate-900">System Logs &amp; Diagnostics</div>
            <div className="text-xs text-slate-500 truncate">
              Server HTTP hits, phone debug logs &amp; audit events
            </div>
          </div>
        </div>
        <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
      </button>

      <div className="flex items-center justify-between gap-2">
        <div className="grid grid-cols-3 gap-1 bg-white border border-slate-200 p-1 rounded-xl">
          {[
            ['rules', 'Rules', FileCode2],
            ['api', 'API', KeyRound],
            ['audit', 'Audit', ScrollText],
          ].map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`h-8 px-3 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 tap ${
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

        {tab === 'audit' && (
          <button
            type="button"
            onClick={loadAudit}
            disabled={auditLoading}
            className="w-10 h-10 rounded-xl bg-white border border-slate-200 text-slate-600 flex items-center justify-center tap"
            aria-label="Refresh audit log"
          >
            <RefreshCw className={`w-4 h-4 ${auditLoading ? 'animate-spin' : ''}`} />
          </button>
        )}
      </div>

      {tab === 'rules' && (
        <div className="grid sm:grid-cols-2 gap-2.5">
          {methods.map((m) => {
            const senders = Array.isArray(m.allowed_senders) ? m.allowed_senders : [];
            return (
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
                    {senders.length > 0 ? (
                      <span className="text-emerald-700 font-medium">
                        {' '}
                        · Senders: {senders.join(', ')}
                      </span>
                    ) : (
                      <span className="text-amber-600"> · Any SMS sender</span>
                    )}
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
                    onClick={() => setConfirmDelete(m)}
                    aria-label="Delete"
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {tab === 'api' && (
        <div className="space-y-3 max-w-xl">
          <SecretsCard />

          <StatementCheck />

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
              <span
                className={`font-medium ${
                  credentials.deviceAuthConfigured ? 'text-emerald-700' : 'text-amber-600'
                }`}
              >
                {credentials.deviceAuthConfigured ? 'Enforced' : 'Not configured'}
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
                <span className="text-xs font-semibold text-slate-500 uppercase">
                  Scoped X-API-Key (Merchant)
                </span>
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
              <p className="text-[11px] text-slate-400 mt-1.5">
                Scoped to /api/verify, /api/trigger, /api/executions/*, and read-only listings (no
                raw SMS text or admin mutations).
              </p>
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

      {tab === 'audit' && (
        <div className="card overflow-hidden">
          {auditNote ? (
            <div className="p-8 text-center text-xs text-slate-500">{auditNote}</div>
          ) : auditLogs.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              {auditLoading ? 'Loading…' : 'No audit events yet'}
            </div>
          ) : (
            <div className="divide-y divide-slate-100">
              {auditLogs.map((a) => (
                <div
                  key={a.id || `${a.timestamp}-${a.action}-${a.target}`}
                  className="px-4 py-2.5 flex items-start justify-between gap-3 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono font-semibold text-slate-800">{a.action}</span>
                      {a.target && (
                        <span className="font-mono text-[11px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded">
                          {a.target}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5 truncate">
                      {a.actor || 'admin'}
                      {a.detail ? ` · ${a.detail}` : ''}
                    </div>
                  </div>
                  <span className="text-[10px] text-slate-400 shrink-0">
                    {formatTime(a.timestamp)}
                  </span>
                </div>
              ))}
            </div>
          )}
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

          <div>
            <label className="block text-[11px] font-medium text-slate-500 mb-1">
              Allowed SMS Senders (anti-spoofing whitelist, comma-separated)
            </label>
            <input
              type="text"
              value={allowedSendersDraft}
              onChange={(e) => setAllowedSendersDraft(e.target.value)}
              placeholder="e.g. bKash, 16247 (leave empty only if testing)"
              className="w-full h-10 px-3 rounded-xl border border-slate-200 font-mono text-xs outline-none focus:border-slate-900"
            />
          </div>

          <input
            type="url"
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            placeholder="Public webhook URL (optional)"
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
            <input
              type="text"
              value={sampleSender}
              onChange={(e) => setSampleSender(e.target.value)}
              placeholder="Sample SMS sender (e.g. bKash)"
              className="w-full h-9 px-3 rounded-xl border border-slate-200 text-xs font-mono outline-none focus:border-slate-900"
            />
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
                  testOut.sender_allowed === false
                    ? 'bg-rose-50 border-rose-200 text-rose-700'
                    : testOut.would_capture_payment
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-slate-50 border-slate-200 text-slate-600'
                }`}
              >
                <div className="flex items-center gap-1 font-sans font-semibold mb-1">
                  {testOut.sender_allowed === false ? (
                    <>
                      <ShieldAlert className="w-3.5 h-3.5" />
                      Blocked by SMS sender whitelist
                    </>
                  ) : testOut.would_capture_payment ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Matches payment ({testOut.preview?.category || 'CREDIT'} →{' '}
                      {testOut.preview?.status || 'UNUSED'})
                    </>
                  ) : (
                    'No capture'
                  )}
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

      <ConfirmSheet
        open={Boolean(confirmDelete)}
        onClose={() => setConfirmDelete(null)}
        onConfirm={confirmDeleteRule}
        title="Delete Rule"
        message={
          confirmDelete
            ? `Delete payment method "${confirmDelete.name}" (${confirmDelete.identifier})?`
            : ''
        }
        confirmLabel="Delete"
      />
    </div>
  );
}
