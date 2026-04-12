import React, { useState, useEffect } from 'react';
import { Shield, Plus, Trash2, Search, Zap, Code, Save, RefreshCw, ChevronRight, Binary } from 'lucide-react';
import useStore from '../store/useStore';

const Registry = () => {
  const { methods, setMethods } = useStore();
  const [activeMethod, setActiveMethod] = useState({ 
    name: 'BKASH SYSTEM', 
    identifier: 'bkash', 
    extractors: [
      { field_name: 'AMOUNT', regex: '(?:Tk|received\\s+Tk)\\s+([\\d,.]+)', group_index: 1 },
      { field_name: 'TRX_ID', regex: 'TrxID\\s+([A-Z0-9]+)', group_index: 1 },
      { field_name: 'CATEGORY', regex: '(Send Money|received)', group_index: 1 }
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
          // Normalization for Category
          if (ext.field_name === 'CATEGORY') {
            if (val.toLowerCase().includes('send')) val = 'DEBIT';
            else if (val.toLowerCase().includes('received')) val = 'CREDIT';
          }
          results[ext.field_name] = val;
        } else {
          results[ext.field_name] = 'NO MATCH';
        }
      } catch (e) {
        results[ext.field_name] = 'ERROR';
      }
    });
    setTestResult(results);
  }, [testText, activeMethod]);

  const addExtractor = () => {
    setActiveMethod({
      ...activeMethod,
      extractors: [...activeMethod.extractors, { field_name: '', regex: '', group_index: 1 }]
    });
  };

  const prefillBkash = () => {
    setActiveMethod({
      ...activeMethod,
      name: 'BKASH SMART RELAY',
      identifier: 'bkash',
      extractors: [
        { field_name: 'AMOUNT', regex: '(?:Tk|received\\s+Tk)\\s+([\\d,.]+)', group_index: 1 },
        { field_name: 'TRX_ID', regex: 'TrxID\\s+([A-Z0-9]+)', group_index: 1 },
        { field_name: 'SENDER', regex: '(?:from|to)\\s+(\\d+)', group_index: 1 },
        { field_name: 'CATEGORY', regex: '(Send Money|received)', group_index: 1 }
      ]
    });
  };

  const saveMethod = async () => {
    setSaving(true);
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      if (!token) {
        alert('Authentication required. Please log in.');
        setSaving(false);
        return;
      }
      const res = await fetch(`${baseUrl}/api/methods`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(activeMethod)
      });
      if (res.ok) alert('Extraction rules deployed successfully!');
      else alert('Failed to deploy rules: ' + (await res.text()));
    } catch (err) {
      alert('Failed to deploy rules: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="animate-in fade-in slide-in-from-bottom-2 duration-700 pb-10 space-y-4">
      
      {/* High-Density Workshop Header */}
      <div className="native-surface border-none !p-0">
        <div className="flex items-center justify-between gap-4">
           <div className="flex items-center gap-3">
              <div>
                <h4 className="label-micro !text-[var(--core-navy)]">Extraction Workshop</h4>
                <p className="text-[8px] font-black text-[var(--slate-400)] uppercase tracking-widest">Logic Designer</p>
              </div>
              <button 
                onClick={prefillBkash}
                className="ml-4 px-3 py-1 bg-pink-50 text-pink-500 rounded-lg text-[8px] font-black uppercase hover:bg-pink-100 transition-colors flex items-center gap-2"
              >
                <RefreshCw size={10} />
                Quick-Start bKash
              </button>
           </div>
           <button onClick={saveMethod} disabled={saving} className="btn-primary !py-2 !px-4 disabled:opacity-50">
             {saving ? 'WIRING...' : 'DEPLOY'}
           </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-10 items-start">
        
        {/* Main Integrated Designer */}
        <div className="lg:col-span-8">
          <div className="native-surface !p-0 shadow-sm">
             
             {/* Method Identity */}
             <div className="p-5 lg:p-10 flex items-center gap-4 bg-slate-50/30 border-b border-slate-100">
                <div className="w-11 h-11 rounded-2xl bg-white border border-slate-100 flex items-center justify-center text-[var(--action-blue)] shadow-sm">
                   <Shield size={20} strokeWidth={3} />
                </div>
                <div className="flex-1 min-w-0">
                   <label className="label-micro opacity-40 block mb-1">Configuration Identifier</label>
                   <input 
                      className="w-full bg-transparent border-none text-xl font-black text-[var(--core-navy)] focus:outline-none placeholder:text-gray-200 uppercase tracking-tighter"
                      value={activeMethod.name}
                      onChange={e => setActiveMethod({...activeMethod, name: e.target.value.toUpperCase()})}
                   />
                </div>
             </div>

              {/* Scraper Pattern List */}
              <div className="p-0">
                 <div className="flex items-center justify-between p-5 border-b border-slate-50">
                    <h4 className="label-micro !text-blue-400">Extraction Relay Rules</h4>
                    <button onClick={addExtractor} className="btn-secondary !py-1.5 !px-3 !text-[7px]">
                       + ADD RULE
                    </button>
                 </div>

                 <div className="divide-y divide-slate-50">
                   {activeMethod.extractors.map((ext, i) => (
                     <div key={i} className="p-5 relative hover:bg-slate-50/30 group">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                           <div className="space-y-1.5">
                             <label className="text-[7px] font-black uppercase text-slate-300 ml-1">Field Key</label>
                             <input 
                               placeholder="AMOUNT"
                               className="w-full bg-white border border-slate-100 rounded-xl px-3 py-2 text-[10px] font-black text-[var(--core-navy)] focus:border-[var(--action-blue)] outline-none transition-all uppercase"
                               value={ext.field_name}
                               onChange={e => {
                                 const newExts = [...activeMethod.extractors];
                                 newExts[i].field_name = e.target.value.toUpperCase();
                                 setActiveMethod({...activeMethod, extractors: newExts});
                               }}
                             />
                           </div>
                           <div className="space-y-1.5">
                             <label className="text-[7px] font-black uppercase text-slate-300 ml-1">Pattern Sequence</label>
                             <input 
                               placeholder="\d+\.\d+"
                               className="w-full bg-white border border-slate-100 rounded-xl px-3 py-2 text-[10px] font-mono font-bold text-[var(--action-blue)] focus:border-[var(--action-blue)] outline-none"
                               value={ext.regex}
                               onChange={e => {
                                 const newExts = [...activeMethod.extractors];
                                 newExts[i].regex = e.target.value;
                                 setActiveMethod({...activeMethod, extractors: newExts});
                               }}
                             />
                           </div>
                        </div>
                        <button className="absolute top-3 right-3 text-slate-200 hover:text-[var(--error)] p-1 transition-colors opacity-0 group-hover:opacity-100">
                           <Trash2 size={12} />
                        </button>
                     </div>
                   ))}

                   {activeMethod.extractors.length === 0 && (
                     <div className="py-20 text-center opacity-10">
                       <Binary size={24} className="mx-auto mb-3" />
                       <span className="label-micro">Awaiting Protocol Logic</span>
                     </div>
                   )}
                 </div>
              </div>

              {/* Webhook Relay */}
              <div className="p-5 lg:p-10 bg-slate-50/30 border-t border-slate-100 rounded-b-2xl">
                 <div className="flex items-center gap-2 mb-3">
                    <Zap size={10} className="text-[var(--action-blue)]" />
                    <span className="label-micro">Relay Target</span>
                 </div>
                 <input 
                   placeholder="https://api.relay.io/sync"
                   className="w-full bg-white border border-slate-100 rounded-xl px-4 py-3 text-[10px] font-black text-[var(--core-navy)] focus:outline-none focus:ring-1 focus:ring-blue-500/20 font-mono shadow-sm"
                   value={activeMethod.webhook_url || ''}
                   onChange={e => setActiveMethod({...activeMethod, webhook_url: e.target.value})}
                 />
              </div>
          </div>
        </div>

        {/* Simulator Strip */}
        <div className="lg:col-span-4 mt-2 lg:mt-0">
           <div className="native-surface shadow-sm space-y-6">
              <div className="flex items-center justify-between">
                 <h4 className="label-micro">Inbound Simulator</h4>
                 <div className="px-2 py-0.5 rounded-full bg-blue-50 text-[7px] font-black text-[var(--action-blue)] uppercase">Active Link</div>
              </div>

              <div className="space-y-4">
                 <div className="space-y-2">
                    <label className="text-[7px] font-black text-slate-300 ml-1 uppercase">Sample Payload</label>
                    <textarea 
                      className="w-full bg-slate-50 border border-slate-100 rounded-2xl p-4 text-[10px] text-[var(--slate-600)] h-32 focus:outline-none focus:bg-white focus:border-[var(--action-blue)] font-mono leading-tight transition-all"
                      value={testText}
                      onChange={e => setTestText(e.target.value)}
                    />
                 </div>

                 <div className="pt-4 border-t border-slate-100">
                    <p className="label-micro mb-4 !text-blue-400">Parsed Telemetry</p>
                    <div className="space-y-2">
                       {Object.keys(testResult).length === 0 ? (
                         <div className="py-10 text-center opacity-10 label-micro">No Data Parsed</div>
                       ) : (
                         Object.entries(testResult).map(([key, val]) => (
                           <div key={key} className="flex items-center justify-between p-3 bg-slate-50 rounded-xl border border-slate-100">
                              <span className="text-[8px] font-black text-[var(--slate-400)] uppercase leading-none tracking-tight">{key}</span>
                              <span className={`text-[10px] font-mono font-black ${val === 'NO MATCH' || val === 'ERROR' ? 'text-[var(--error)]' : 'text-[var(--action-blue)]'}`}>
                                 {val}
                              </span>
                           </div>
                         ))
                       )}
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