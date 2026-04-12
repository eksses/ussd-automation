import React, { useState } from 'react';
import { Key, Copy, Check, ShieldCheck, Zap, Terminal, Code2, Lock } from 'lucide-react';
import useStore from '../store/useStore';

const Developers = () => {
  const [copiedKey, setCopiedKey] = useState(null);
  const { credentials, isSyncing } = useStore();
  
  const displayCreds = credentials || {
    apiKey: 'epk_live_*************************',
    webhookSecret: null,
    endpoint: 'https://api.eksses.com/v1/gateway'
  };

  const copyToClipboard = (text, type) => {
    if (!text || text.includes('*')) {
        alert('Credential mask active: Secret not available in this session.');
        return;
    }
    navigator.clipboard.writeText(text);
    setCopiedKey(type);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  return (
    <div className="space-y-8 animate-in fade-in duration-700">
      <div className="flex items-center justify-between px-1">
        <div>
           <h2 className="text-xl font-bold text-slate-900 tracking-tight">API & keys</h2>
           <p className="text-xs font-medium text-slate-400">Manage security credentials and integration access</p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
        <div className="lg:col-span-12 space-y-6">
           <div className="native-surface">
              <div className="flex items-center justify-between mb-8">
                 <div className="flex items-center gap-2">
                    <Key size={14} className="text-slate-900" />
                    <h3 className="text-xs font-bold text-slate-900">Live credentials</h3>
                 </div>
                 <div className="flex items-center gap-2 text-emerald-600 bg-emerald-50 px-2.5 py-1 rounded-lg text-[9px] font-black uppercase tracking-widest">
                    <ShieldCheck size={12} />
                    {isSyncing ? 'Syncing...' : 'Verified session'}
                 </div>
              </div>

              <div className="space-y-6">
                 {[
                   { label: 'Merchant API Key', val: displayCreds.apiKey, type: 'api' },
                   { label: 'Webhook Signing Secret', val: displayCreds.webhookSecret || '—', type: 'secret' },
                   { label: 'Gateway Endpoint', val: displayCreds.endpoint, type: 'endpoint' }
                 ].map((item, i) => (
                    <div key={i} className="space-y-2">
                      <label className="label-micro lowercase first-letter:uppercase">{item.label}</label>
                      <div className="flex gap-2">
                         <div className="flex-1 bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 font-mono text-xs font-bold text-slate-600 truncate flex items-center">
                            {copiedKey === item.type ? '******** (Copied)' : item.val}
                         </div>
                         <button 
                           onClick={() => copyToClipboard(item.val, item.type)}
                           className="w-12 h-12 bg-white border border-slate-100 rounded-xl flex items-center justify-center text-slate-400 hover:text-slate-900 hover:border-slate-300 transition-all shadow-sm active:scale-95 disabled:opacity-30"
                           disabled={!item.val || item.val === '—'}
                         >
                           {copiedKey === item.type ? <Check size={16} className="text-emerald-500" /> : <Copy size={16} />}
                         </button>
                      </div>
                    </div>
                 ))}
              </div>

              <div className="mt-8 p-4 bg-slate-50 rounded-xl border border-slate-100 flex items-start gap-4">
                 <div className="w-8 h-8 rounded-lg bg-white border border-slate-100 flex items-center justify-center text-slate-900 shrink-0">
                    <Terminal size={14} />
                 </div>
                 <div>
                    <h5 className="text-[10px] font-bold text-slate-900 uppercase tracking-widest mb-1">Security protocol</h5>
                    <p className="text-[11px] text-slate-500 font-medium leading-relaxed">
                       Always rotate secrets if leaked. API keys provide full administrative access to your USSD fleet and transaction records.
                    </p>
                 </div>
              </div>
           </div>
        </div>

        <div className="lg:col-span-12 grid grid-cols-1 md:grid-cols-2 gap-8">
           <div className="native-surface bg-slate-900 border-none text-white overflow-hidden relative group">
              <div className="absolute top-0 right-0 p-8 opacity-5 group-hover:opacity-10 transition-opacity">
                 <Code2 size={120} />
              </div>
              <div className="relative z-10">
                 <h3 className="text-xs font-bold uppercase tracking-widest text-slate-400 mb-2">Integration SDK</h3>
                 <h2 className="text-xl font-bold tracking-tight mb-4">Node.js / Python Runtime</h2>
                 <p className="text-[11px] text-slate-400 font-medium leading-relaxed mb-6 max-w-sm">
                    Connect your backend directly to the orchestration engine using our lightweight SDK containers.
                 </p>
                 <button className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-widest text-white hover:text-emerald-400 transition-colors">
                    View setup guide
                    <Zap size={12} />
                 </button>
              </div>
           </div>

           <div className="native-surface border-slate-100 overflow-hidden relative group">
              <div className="absolute top-0 right-0 p-8 opacity-5 group-hover:opacity-10 transition-opacity">
                 <Lock size={120} className="text-slate-900" />
              </div>
              <div className="relative z-10">
                 <h3 className="text-xs font-bold uppercase tracking-widest text-slate-400 mb-2">Webhooks</h3>
                 <h2 className="text-xl font-bold text-slate-900 tracking-tight mb-4">Event Broadcasts</h2>
                 <p className="text-[11px] text-slate-500 font-medium leading-relaxed mb-6 max-w-sm">
                    Subscribe to real-time events including USSD responses, node connectivity changes, and merchant settlements.
                 </p>
                 <button className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-widest text-slate-900 hover:text-emerald-600 transition-colors">
                    Add endpoint
                    <Terminal size={12} />
                 </button>
              </div>
           </div>
        </div>
      </div>
    </div>
  );
};

export default Developers;
