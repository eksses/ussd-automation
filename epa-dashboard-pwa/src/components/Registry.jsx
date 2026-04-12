import React, { useState, useEffect } from 'react';
import { 
  Shield, 
  Search, 
  Terminal, 
  History, 
  Cpu, 
  Database,
  ArrowRight,
  RefreshCw,
  Sparkles,
  Zap,
  Save,
  CheckCircle2
} from 'lucide-react';
import useStore from '../store/useStore';

const Registry = () => {
  const { methods, setMethods } = useStore();
  const [activeMethod, setActiveMethod] = useState({ 
    name: 'BKASH SYSTEM', 
    identifier: 'bkash', 
    extractors: [
      { field_name: 'amount', regex: '(?:Tk|received\\s+Tk)\\s+([\\d,.]+)', group_index: 1 },
      { field_name: 'trx_id', regex: 'TrxID\\s+([A-Z0-9]+)', group_index: 1 },
      { field_name: 'category', regex: '(Send Money|received)', group_index: 1 }
    ], 
    active: true 
  });
  const [testText, setTestText] = useState('Send Money Tk 1.00 to 01721626116 successful. Ref test. Fee Tk 0.00. Balance Tk 4.36. TrxID DDC53KQED9 at 12/04/2026 11:06');
  const [testResult, setTestResult] = useState({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const results = {};
    activeMethod.extractors.forEach(ext => {
      try {
        const re = new RegExp(ext.regex);
        const match = testText.match(re);
        if (match && match[ext.group_index]) {
          let val = match[ext.group_index];
          // Normalization logic
          if (ext.field_name === 'category') {
            if (val.toLowerCase().includes('send')) val = 'DEBIT';
            else if (val.toLowerCase().includes('received')) val = 'CREDIT';
          }
          results[ext.field_name] = val;
        } else {
          results[ext.field_name] = 'NO MATCH';
        }
      } catch (e) {
        results[ext.field_name] = 'INVALID REGEX';
      }
    });
    setTestResult(results);
  }, [testText, activeMethod.extractors]);

  const prefillBkash = () => {
    setActiveMethod({
      ...activeMethod,
      name: 'BKASH SMART RELAY',
      identifier: 'bkash',
      extractors: [
        { field_name: 'amount', regex: '(?:Tk|received\\s+Tk)\\s+([\\d,.]+)', group_index: 1 },
        { field_name: 'trx_id', regex: 'TrxID\\s+([A-Z0-9]+)', group_index: 1 },
        { field_name: 'sender', regex: '(?:from|to)\\s+(\\d+)', group_index: 1 },
        { field_name: 'category', regex: '(Send Money|received)', group_index: 1 }
      ]
    });
  };

  const saveMethod = async () => {
    setSaving(true);
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      const res = await fetch(`${baseUrl}/api/methods`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(activeMethod)
      });
      if (res.ok) alert('Extraction rules deployed successfully!');
      else alert('Deployment failed: Unauthorized or server error');
    } catch (err) {
      alert('Failed to deploy rules: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8 animate-in fade-in duration-700">
      <div className="flex items-center justify-between px-1">
        <div>
           <h2 className="text-xl font-bold text-slate-900 tracking-tight">Extraction workshop</h2>
           <p className="text-xs font-medium text-slate-400">Design heuristic patterns for USSD data recovery</p>
        </div>
        <div className="flex items-center gap-3">
           <button 
             onClick={prefillBkash}
             className="btn-secondary flex items-center gap-2 border-emerald-100 text-emerald-600 bg-emerald-50/50"
           >
              <RefreshCw size={14} />
              Quick-Start bKash
           </button>
           <button 
             onClick={saveMethod} 
             disabled={saving}
             className="btn-primary flex items-center gap-2 shadow-lg shadow-slate-200"
           >
              <Save size={14} />
              {saving ? 'Wiring...' : 'Deploy'}
           </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        <div className="lg:col-span-4 space-y-6">
           <div className="native-surface">
              <div className="flex items-center gap-2 mb-6">
                 <Shield size={14} className="text-slate-900" />
                 <h3 className="text-xs font-bold text-slate-900">Logic configuration</h3>
              </div>
              
              <div className="space-y-4">
                 <div className="space-y-2">
                    <label className="label-micro lowercase first-letter:uppercase">Method alias</label>
                    <input 
                       className="w-full bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 text-xs font-bold text-slate-700 focus:bg-white focus:border-slate-300 outline-none transition-all uppercase"
                       value={activeMethod.name}
                       onChange={e => setActiveMethod({...activeMethod, name: e.target.value})}
                    />
                 </div>
                 
                 <div className="space-y-3 pt-2">
                    <label className="label-micro lowercase first-letter:uppercase">Active extractors</label>
                    {activeMethod.extractors.map((ext, i) => (
                      <div key={i} className="flex items-center justify-between p-3 bg-white border border-slate-100 rounded-xl">
                        <span className="text-[10px] font-bold text-slate-900 uppercase tracking-tight">{ext.field_name}</span>
                        <div className="flex items-center gap-2">
                           <span className="text-[9px] font-mono text-slate-400 truncate max-w-[100px]">{ext.regex}</span>
                           <div className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                        </div>
                      </div>
                    ))}
                 </div>
              </div>

              <div className="mt-6 p-4 bg-slate-50 rounded-xl border border-slate-100 flex items-center gap-3">
                 <Zap size={14} className="text-amber-500" />
                 <p className="text-[10px] text-slate-500 font-medium">Heuristic normalization active</p>
              </div>
           </div>
        </div>

        <div className="lg:col-span-8 space-y-8">
           <div className="native-surface overflow-hidden">
              <div className="flex items-center gap-2 mb-8">
                 <Terminal size={14} className="text-slate-900" />
                 <h3 className="text-xs font-bold text-slate-900">Pattern workshop</h3>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                 <div className="space-y-4">
                    <div className="space-y-2">
                       <label className="label-micro lowercase first-letter:uppercase">Test USSD payload</label>
                       <textarea 
                          className="w-full h-36 bg-slate-50 border border-slate-100 rounded-xl p-4 text-xs font-medium text-slate-600 focus:bg-white focus:border-slate-300 transition-all outline-none resize-none"
                          value={testText}
                          onChange={e => setTestText(e.target.value)}
                       />
                    </div>
                 </div>

                 <div className="bg-slate-900 rounded-2xl p-6 text-white relative flex flex-col">
                    <div className="absolute top-0 right-0 p-4 opacity-10">
                       <Database size={64} />
                    </div>
                    <div className="relative z-10 flex flex-col h-full">
                       <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest mb-6">Extraction results</p>
                       
                       <div className="space-y-3 flex-1">
                          {Object.entries(testResult).map(([key, val]) => (
                            <div key={key} className="flex items-center justify-between border-b border-white/5 pb-2">
                               <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">{key}</span>
                               <span className={`text-[11px] font-bold ${val === 'NO MATCH' || val === 'INVALID REGEX' ? 'text-rose-400' : 'text-emerald-400'}`}>
                                  {val}
                               </span>
                            </div>
                          ))}
                       </div>
                       
                       <div className="mt-6 flex items-center gap-2">
                          <CheckCircle2 size={14} className="text-emerald-500" />
                          <span className="text-[10px] font-bold text-emerald-500 uppercase tracking-widest">Logic verified</span>
                       </div>
                    </div>
                 </div>
              </div>
           </div>
        </div>
      </div>
    </div>
  );
};

export default Registry;
