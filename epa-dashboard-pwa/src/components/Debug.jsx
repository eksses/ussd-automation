import React, { useState } from 'react';
import { Terminal, Send, Cpu, Database, ChevronRight, Binary, Shield, Zap, RefreshCw } from 'lucide-react';
import useStore from '../store/useStore';

const Debug = () => {
  const { logs, isConnected, scripts } = useStore();
  const [selectedScript, setSelectedScript] = useState(null);
  const [ussdReq, setUssdReq] = useState({ 
    deviceId: '', 
    code: '', 
    variables: {},
    v_trx: '', 
    v_sender: '', 
    v_amount: '' 
  });

  const [apiRes, setApiRes] = useState('// API response telemetry will appear here...');

  const testApi = async (endpoint) => {
    setApiRes(`[*] Fetching telemetry from ${endpoint}...`);
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const res = await fetch(`${baseUrl}${endpoint}`);
      const data = await res.json();
      setApiRes(JSON.stringify(data, null, 2));
    } catch (err) {
      setApiRes(`[!] Error: ${err.message}`);
    }
  };

  const parseVariables = (steps) => {
    const vars = new Set();
    steps.forEach(step => {
      const matches = step.match(/{{([^}]+)}}/g);
      if (matches) {
        matches.forEach(m => vars.add(m.replace(/{{|}}/g, '')));
      }
    });
    return Array.from(vars);
  };

  const triggerUssd = async () => {
    if (!ussdReq.deviceId) return alert("Node ID required");
    let finalCode = selectedScript ? selectedScript.ussd_code : ussdReq.code;
    let finalSteps = selectedScript ? [...selectedScript.steps] : [];
    Object.entries(ussdReq.variables).forEach(([key, value]) => {
      finalSteps = finalSteps.map(s => s.replace(`{{${key}}}`, value));
    });

    setApiRes(`[*] Dispatching Protocol: ${selectedScript?.name || 'MANUAL_RAW'} to node ${ussdReq.deviceId}...`);
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const res = await fetch(`${baseUrl}/api/trigger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ execution_id: `debug_${Date.now()}`, ussd_code: finalCode, steps: finalSteps })
      });
      setApiRes(`Response_Status: ${res.status}\nPayload: ${await res.text() || 'None'}`);
    } catch (err) {
      setApiRes(`[!] Execution Error: ${err.message}`);
    }
  };

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10">
        
        {/* Manual Control Panel (Mobile-First Stack) */}
        <div className="lg:col-span-4 space-y-6 lg:mt-4">
          <div className="card-premium !p-6 space-y-6">
            <div className="flex items-center gap-3 text-[var(--action-blue)]">
               <Cpu size={18} />
               <h4 className="text-[11px] font-black uppercase tracking-widest text-[var(--core-navy)]">Node_Command_Suite</h4>
            </div>
            
            <div className="space-y-4">
              <div className="space-y-1">
                <label className="text-[9px] uppercase tracking-widest text-[var(--slate-400)] font-black">Target_Node_ID</label>
                <input 
                  className="w-full bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-3 text-sm focus:border-[var(--action-blue)] outline-none"
                  placeholder="e.g. gateway-01X" 
                  value={ussdReq.deviceId} onChange={e => setUssdReq({...ussdReq, deviceId: e.target.value})}
                />
              </div>

              <div className="space-y-3 pt-4 border-t border-gray-50">
                <label className="text-[9px] uppercase tracking-widest text-[var(--slate-400)] font-black">Active_Protocols</label>
                <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1 custom-scrollbar">
                  <button 
                    onClick={() => { setSelectedScript(null); setUssdReq({...ussdReq, variables: {}})}}
                    className={`w-full text-left p-3 rounded-xl text-[10px] uppercase font-bold transition-all ${!selectedScript ? 'bg-[var(--action-blue)] text-white shadow-lg shadow-blue-500/20' : 'bg-[var(--subtle-gray)] text-[var(--slate-400)] hover:text-[var(--core-navy)]'}`}
                  >
                    # Manual_Entry
                  </button>
                  {scripts.map(s => (
                    <button 
                      key={s._id}
                      onClick={() => { setSelectedScript(s); setUssdReq({...ussdReq, variables: {}})}}
                      className={`w-full text-left p-3 rounded-xl text-[10px] uppercase font-bold transition-all flex justify-between items-center ${selectedScript?._id === s._id ? 'bg-[var(--action-blue)] text-white shadow-lg shadow-blue-500/20' : 'bg-[var(--subtle-gray)] text-[var(--slate-400)] hover:text-[var(--core-navy)]'}`}
                    >
                      <span>{s.name}</span>
                      <ChevronRight size={10} />
                    </button>
                  ))}
                </div>
              </div>

              {!selectedScript ? (
                <div className="space-y-1.5 animate-in fade-in">
                  <label className="text-[9px] uppercase tracking-widest text-[var(--slate-400)] font-black">Direct_Code</label>
                  <input 
                    className="w-full bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-3 text-[var(--action-blue)] font-bold text-sm focus:border-[var(--action-blue)] outline-none"
                    placeholder="*123#" 
                    value={ussdReq.code} onChange={e => setUssdReq({...ussdReq, code: e.target.value})}
                  />
                </div>
              ) : (
                <div className="space-y-4 animate-in fade-in slide-in-from-top-2">
                   {parseVariables(selectedScript.steps).map(v => (
                     <div key={v} className="space-y-1">
                        <label className="text-[9px] uppercase tracking-widest text-[var(--action-blue)] font-black">Variable_{v}</label>
                        <input 
                          className="w-full bg-blue-50/50 border border-blue-100 rounded-xl p-3 text-[var(--action-blue)] text-sm font-bold focus:border-[var(--action-blue)] outline-none"
                          placeholder={`Value for ${v}...`}
                          value={ussdReq.variables[v] || ''}
                          onChange={e => setUssdReq({
                            ...ussdReq, 
                            variables: {...ussdReq.variables, [v]: e.target.value}
                          })}
                        />
                     </div>
                   ))}
                </div>
              )}

              <button 
                onClick={triggerUssd}
                className="w-full btn-primary flex items-center justify-center gap-3 text-xs tracking-widest uppercase mt-4"
              >
                <Send size={16} /> Execute_Relay
              </button>
            </div>
          </div>

          <div className="card-premium !p-6 space-y-6 border-t-4 border-[var(--action-blue)]/20">
            <div className="flex items-center gap-3 text-[var(--slate-400)]">
               <Shield size={18} />
               <h4 className="text-[11px] font-black uppercase tracking-widest text-[var(--core-navy)]">Verification_Nexus</h4>
            </div>
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <input 
                  className="bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-3 text-[10px] font-bold text-[var(--core-navy)] outline-none focus:border-[var(--action-blue)]"
                  placeholder="TRX_ID" 
                  value={ussdReq.v_trx} onChange={e => setUssdReq({...ussdReq, v_trx: e.target.value})}
                />
                <input 
                  className="bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-3 text-[10px] font-bold text-[var(--core-navy)] outline-none focus:border-[var(--action-blue)]"
                  placeholder="S_TAIL" 
                  value={ussdReq.v_sender} onChange={e => setUssdReq({...ussdReq, v_sender: e.target.value})}
                />
              </div>
              <input 
                className="w-full bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-3 text-[10px] font-bold text-[var(--core-navy)] outline-none focus:border-[var(--action-blue)]"
                placeholder="REQUIRED_AMOUNT (TK)" 
                value={ussdReq.v_amount} onChange={e => setUssdReq({...ussdReq, v_amount: e.target.value})}
              />
              <button 
                onClick={async () => {
                  setApiRes(`[*] Verifying System Settlement...`);
                  try {
                    const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
                    const res = await fetch(`${baseUrl}/api/verify`, {
                      method: 'POST',
                      headers: {'Content-Type': 'application/json'},
                      body: JSON.stringify({
                        trx_id: ussdReq.v_trx || null,
                        sender_suffix: ussdReq.v_sender || null,
                        amount: ussdReq.v_amount
                      })
                    });
                    const data = await res.json();
                    setApiRes(JSON.stringify(data, null, 2));
                  } catch (err) {
                    setApiRes(`[!] Verification Reject: ${err.message}`);
                  }
                }}
                className="w-full btn-secondary !py-2.5 !px-4 text-[10px] uppercase font-black tracking-widest mt-2 hover:bg-[var(--action-blue)] hover:text-white transition-all shadow-sm"
              >
                Claim_Payment
              </button>
            </div>
          </div>
        </div>

        {/* Live Packet Inspector (Asymmetrical Large Flow - 65%) */}
        <div className="lg:col-span-8 flex flex-col space-y-4">
          <div className="flex items-center justify-between px-2">
            <h4 className="text-[11px] font-black uppercase tracking-widest text-[var(--core-navy)] flex items-center gap-2">
               <Terminal size={14} className="text-[var(--action-blue)]" />
               Gateway_Packet_Inspector
            </h4>
            <div className="flex items-center gap-4">
                <div className="flex items-center gap-2">
                   <div className={`w-1.5 h-1.5 rounded-full ${isConnected ? 'bg-[var(--success)]' : 'bg-[var(--error)]'}`} />
                   <span className="text-[9px] uppercase font-bold text-[var(--slate-400)]">{isConnected ? 'Link_Established' : 'Offline'}</span>
                </div>
                <button onClick={() => setApiRes('// Inspector reset.')} className="text-[9px] uppercase font-black text-[var(--slate-400)] hover:text-[var(--action-blue)] transition-colors">Flush</button>
            </div>
          </div>

          <div className="flex-1 bg-white border border-[var(--border-subtle)] rounded-2xl flex flex-col min-h-[500px] shadow-sm overflow-hidden">
             
             {/* Stderr/Stdout Log Area */}
             <div className="flex-1 p-6 space-y-6 overflow-y-auto custom-scrollbar">
                <div className="space-y-2">
                   <p className="text-[9px] font-black text-[var(--slate-400)] uppercase tracking-widest">[/] Active_Output_Buffer</p>
                   <div className="bg-[var(--subtle-gray)] p-5 rounded-2xl border border-[var(--border-subtle)] text-[11px] text-[var(--slate-700)] font-mono whitespace-pre-wrap leading-relaxed shadow-inner">
                     {apiRes}
                   </div>
                </div>

                <div className="space-y-3">
                   <p className="text-[9px] font-black text-[var(--slate-400)] uppercase tracking-widest">[/] Telemetry_Log_Archiv</p>
                   <div className="space-y-4">
                     {logs.slice(0, 15).map((log, i) => (
                       <div key={i} className="group flex gap-4 items-start border-l-2 border-gray-50 pl-4 py-1 hover:border-[var(--action-blue)] transition-colors">
                         <span className="text-[10px] font-bold text-[var(--slate-400)] font-mono shrink-0">
                           {new Date().toLocaleTimeString([], { hour12: false })}
                         </span>
                         <span className="text-[11px] text-[var(--slate-600)] font-mono break-all group-hover:text-[var(--core-navy)] transition-colors">
                           {JSON.stringify(log)}
                         </span>
                       </div>
                     ))}
                     {logs.length === 0 && <p className="text-[11px] text-[var(--slate-300)] italic pl-4">Awaiting packet stream...</p>}
                   </div>
                </div>
             </div>

             {/* Dynamic Utility Tray */}
             <div className="bg-[var(--subtle-gray)] p-4 border-t border-[var(--border-subtle)] flex gap-2">
                <button onClick={() => testApi('/api/devices')} className="btn-secondary !py-2 !px-4 text-[9px] uppercase font-black">Ping_Nodes</button>
                <button onClick={() => testApi('/api/payments')} className="btn-secondary !py-2 !px-4 text-[9px] uppercase font-black">Fetch_Ledger</button>
                <button onClick={() => testApi('/api/scripts')} className="btn-secondary !py-2 !px-4 text-[9px] uppercase font-black">Map_Protocols</button>
             </div>
          </div>
        </div>

      </div>
    </div>
  );
};

export default Debug;


