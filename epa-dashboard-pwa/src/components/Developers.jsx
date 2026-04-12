import React, { useState, useEffect } from 'react';
import { Key, Copy, RefreshCw, Code, Globe, Lock, ShieldCheck } from 'lucide-react';

const Developers = () => {
  const [apiKey, setApiKey] = useState('');
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    const fetchApiKey = async () => {
      try {
        const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
        const token = localStorage.getItem('token');
        const res = await fetch(`${baseUrl}/api/credentials`, {
          headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.ok) {
          const data = await res.json();
          setApiKey(data.api_key);
        } else {
          setError('Failed to load API key');
        }
      } catch (err) {
        setError('Error fetching credentials');
      } finally {
        setLoading(false);
      }
    };
    fetchApiKey();
  }, []);

  const handleCopy = () => {
    navigator.clipboard.writeText(apiKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-1000">
      
      {/* API Key Section */}
      <div className="native-surface border-none !bg-[var(--core-navy)] !text-white overflow-hidden relative">
         <div className="absolute top-0 right-0 p-10 opacity-5 pointer-events-none">
            <ShieldCheck size={180} />
         </div>
         
         <div className="relative z-10">
            <h3 className="label-micro !text-blue-300/50 mb-2">Merchant Credentials</h3>
            <h2 className="text-2xl font-black mb-6 uppercase tracking-tighter">Production Gateway API</h2>
            
            <div className="space-y-4">
               <div className="label-micro !text-blue-300/30">Secret Live Key</div>
               <div className="flex items-center gap-3 bg-white/5 border border-white/10 rounded-2xl p-4 group hover:border-white/20 transition-all">
                  <Lock size={16} className="text-blue-400" />
                  <code className="flex-1 font-mono text-sm tracking-tight text-blue-100 truncate">
                    {loading ? 'Loading...' : error ? error : apiKey || 'No API key available'}
                  </code>
                  <button
                    onClick={handleCopy}
                    disabled={loading || error || !apiKey}
                    className="p-2 hover:bg-white/10 rounded-lg transition-colors text-blue-300 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {copied ? <div className="text-[10px] font-black uppercase text-emerald-400">Copied</div> : <Copy size={16} />}
                  </button>
               </div>
               <p className="text-[10px] text-blue-300/40 font-bold uppercase tracking-tight">
                  This key grants full access to trigger USSD scripts and verify payments. Keep it secure.
               </p>
            </div>
         </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
         <div className="native-surface">
            <div className="flex items-center gap-3 mb-6">
               <div className="w-10 h-10 bg-slate-50 rounded-xl flex items-center justify-center text-[var(--core-navy)]">
                  <Globe size={20} />
               </div>
               <h4 className="text-sm font-black uppercase tracking-tight">Webhook Relay</h4>
            </div>
            <div className="space-y-4">
               <p className="text-[11px] text-[var(--slate-600)] font-medium leading-relaxed">
                  Receive real-time POST notifications whenever a payment is successfully verified on our nodes.
               </p>
               <input 
                  placeholder="https://your-api.com/webhook"
                  className="w-full bg-slate-50 border border-slate-100 rounded-xl px-4 py-3 text-[11px] font-bold focus:border-[var(--action-blue)] outline-none"
               />
               <button className="btn-secondary w-full">Save Configuration</button>
            </div>
         </div>

         <div className="native-surface">
            <div className="flex items-center gap-3 mb-6">
               <div className="w-10 h-10 bg-slate-50 rounded-xl flex items-center justify-center text-[var(--core-navy)]">
                  <Code size={20} />
               </div>
               <h4 className="text-sm font-black uppercase tracking-tight">Integration Snippet</h4>
            </div>
            <div className="bg-slate-900 rounded-xl p-4 font-mono text-[10px] text-blue-100 leading-relaxed overflow-x-auto">
               <pre>
{`curl -X POST /api/trigger \\
  -H "X-API-Key: ek_live_..." \\
  -d '{
    "device_id": "NODE_01",
    "script_id": "...",
    "variables": { "PIN": "1234" }
  }'`}
               </pre>
            </div>
         </div>
      </div>

    </div>
  );
};

export default Developers;