import { useState } from 'react';
import { Search } from 'lucide-react';
import { api } from '../lib/api';
import { useStore } from '../store/useStore';

// Manual check: asks a phone to open its bKash statement and save any matching
// Send Money / Cash In payment. Payments appear on the Pay page when found.
export function StatementCheck() {
  const toast = useStore((s) => s.toast);
  const [deviceId, setDeviceId] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);

  // Manual USSD health test: dials the statement list only, then reports what the phone returned.
  const test = async () => {
    if (!deviceId.trim()) return toast('Enter the phone ID first', 'error');
    setTesting(true);
    setTestResult({ state: 'pending' });
    try {
      const started = await api.testStatement({ device_id: deviceId.trim() });
      for (let i = 0; i < 30; i += 1) {
        await new Promise((r) => setTimeout(r, 3000));
        const res = await api.statementResult(started.execution_id);
        setTestResult(res);
        if (res.state === 'ok' || res.state === 'failed') break;
      }
    } catch (err) {
      setTestResult({ state: 'failed', reason: err.message || 'TEST_FAILED' });
      toast(err.message || 'USSD test failed', 'error');
    } finally {
      setTesting(false);
    }
  };

  const run = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.checkStatement({ device_id: deviceId.trim(), amount: amount.trim() });
      toast(`Statement check started (${res.execution_id}). Matches appear on Pay in about a minute.`, 'success');
    } catch (err) {
      toast(err.message || 'Statement check failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={run} className="card p-4 space-y-3">
      <div className="flex items-center gap-2">
        <Search className="w-4 h-4 text-slate-500" />
        <span className="text-xs font-semibold text-slate-500 uppercase">Check bKash statement</span>
      </div>
      <p className="text-[11px] text-slate-400">
        Use this when a customer paid but the SMS never arrived. The phone opens its statement and
        saves the matching Send Money or Cash In payment. Needs the bKash PIN saved above.
      </p>
      <div className="grid grid-cols-2 gap-2">
        <input
          type="text"
          required
          value={deviceId}
          onChange={(e) => setDeviceId(e.target.value)}
          placeholder="Phone ID (e.g. phone-1)"
          className="h-10 px-3 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
        />
        <input
          type="text"
          inputMode="decimal"
          required
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder="Amount, e.g. 500.00"
          className="h-10 px-3 rounded-xl border border-slate-200 text-sm outline-none focus:border-slate-900"
        />
      </div>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy || !deviceId.trim() || !amount.trim()}
          className="h-10 px-4 rounded-xl bg-slate-900 text-white text-xs font-semibold disabled:opacity-40"
        >
          {busy ? 'Starting…' : 'Check statement'}
        </button>
        <button
          type="button"
          onClick={test}
          disabled={testing || !deviceId.trim()}
          className="h-10 px-4 rounded-xl border border-slate-300 text-xs font-semibold disabled:opacity-40"
        >
          {testing ? 'Testing…' : 'Test USSD method'}
        </button>
      </div>
      {testResult && (
        <div className="text-xs rounded-xl bg-slate-50 p-3 space-y-1">
          <div className="font-semibold">
            {testResult.state === 'ok' && 'USSD works: statement list read'}
            {testResult.state === 'failed' && 'USSD test failed'}
            {testResult.state === 'pending' && 'Waiting for the phone…'}
            {testResult.state === 'retrying' && 'Retrying…'}
          </div>
          {testResult.state === 'ok' && (
            <div className="text-slate-500">{testResult.entries} entries ({testResult.incoming} incoming)</div>
          )}
          {testResult.reason && <div className="text-slate-500">Reason: {String(testResult.reason).replace(/_/g, ' ').toLowerCase()}</div>}
        </div>
      )}
    </form>
  );
}
