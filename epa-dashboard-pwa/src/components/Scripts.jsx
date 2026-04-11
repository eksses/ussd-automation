import React, { useState, useEffect } from 'react';
import { FileCode, Plus, Trash2, Save, RefreshCw, Layers, ChevronRight, Zap } from 'lucide-react';
import useStore from '../store/useStore';
import StepBuilder from './builder/StepBuilder';

const Scripts = () => {
  const { scripts, setScripts } = useStore();
  const [activeScript, setActiveScript] = useState({ name: 'UNNAMED_PROTOCOL', ussd_code: '', steps: [] });

  const fetchScripts = async () => {
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const res = await fetch(`${baseUrl}/api/scripts`);
      const data = await res.json();
      setScripts(data || []);
    } catch (err) {
      console.error("Scripts Fetch Error", err);
    }
  };

  useEffect(() => {
    fetchScripts();
  }, []);

  const saveScript = async () => {
     console.log("Saving Protocol Logic", activeScript);
  };

  return (
    <div className="space-y-8 lg:space-y-12 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 px-2">
        <div className="space-y-1">
          <h3 className="text-2xl font-bold tracking-tight text-[var(--core-navy)]">Protocol_Architect</h3>
          <p className="text-[10px] font-black text-[var(--slate-400)] uppercase tracking-widest">Complex USSD Dynamic Orchestration</p>
        </div>
        <div className="flex items-center gap-3">
          <button 
            onClick={fetchScripts}
            className="w-10 h-10 border border-[var(--border-subtle)] bg-white rounded-xl flex items-center justify-center text-[var(--slate-600)] hover:text-[var(--action-blue)] active:scale-95 transition-all shadow-sm"
          >
            <RefreshCw size={18} />
          </button>
          <button 
            onClick={saveScript}
            className="btn-primary flex items-center gap-3 !py-2.5 !px-6 text-xs uppercase tracking-widest"
          >
            <Save size={16} /> Deploy_Logic
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-start">
        
        {/* Main Canvas - Vertical Narrative (65%) */}
        <div className="lg:col-span-8 space-y-6">
          <div className="bg-white border border-[var(--border-subtle)] rounded-2xl p-6 lg:p-10 shadow-sm relative">
             <div className="flex items-center gap-4 mb-10 pb-6 border-b border-gray-50">
                <div className="w-10 h-10 rounded-xl bg-blue-50 flex items-center justify-center text-[var(--action-blue)]">
                   <Zap size={20} />
                </div>
                <div className="flex-1">
                   <label className="text-[9px] font-black text-[var(--slate-400)] uppercase tracking-widest block mb-1">Active_Protocol_Label</label>
                   <input 
                      className="w-full bg-transparent border-none text-xl font-extrabold text-[var(--core-navy)] focus:outline-none placeholder:text-gray-200"
                      value={activeScript.name}
                      onChange={e => setActiveScript({...activeScript, name: e.target.value.toUpperCase()})}
                      placeholder="ENTER_PROTOCOL_NAME"
                   />
                </div>
             </div>
             
             {/* The Vertical Builder */}
             <StepBuilder script={activeScript} setScript={setActiveScript} />
          </div>
        </div>

        {/* Registry Sidebar (35%) */}
        <div className="lg:col-span-4 space-y-6">
           <div className="flex items-center gap-3 px-2">
              <Layers size={16} className="text-[var(--slate-400)]" />
              <h4 className="text-[11px] font-black uppercase tracking-widest text-[var(--core-navy)]">Logic_Library</h4>
           </div>
           
           <div className="space-y-3">
             {scripts.length === 0 ? (
               <div className="py-20 text-center card-premium border-dashed border-2 opacity-60">
                  <p className="text-xs font-medium text-[var(--slate-400)] italic">No protocols indexed.</p>
               </div>
             ) : (
               scripts.map((s, i) => (
                 <div 
                   key={i} 
                   onClick={() => setActiveScript(s)}
                   className={`card-premium !p-5 flex items-center justify-between group cursor-pointer transition-all ${
                     activeScript._id === s._id 
                      ? 'border-[var(--action-blue)] ring-2 ring-blue-500/5 bg-blue-50/10' 
                      : 'hover:border-[var(--action-blue)]'
                   }`}
                 >
                   <div className="flex items-center gap-4">
                      <div className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors ${
                        activeScript._id === s._id ? 'bg-[var(--action-blue)] text-white' : 'bg-[var(--subtle-gray)] text-[var(--slate-400)] group-hover:bg-blue-50 group-hover:text-[var(--action-blue)]'
                      }`}>
                         <FileCode size={16} />
                      </div>
                      <span className={`text-xs font-bold tracking-tight transition-colors ${
                        activeScript._id === s._id ? 'text-[var(--core-navy)]' : 'text-[var(--slate-600)]'
                      }`}>{s.name}</span>
                   </div>
                   <button className="text-[var(--slate-300)] hover:text-[var(--error)] transition-colors opacity-0 group-hover:opacity-100 p-1">
                     <Trash2 size={14} />
                   </button>
                 </div>
               ))
             )}
           </div>

           {/* Quick Guide */}
           <div className="p-6 rounded-2xl bg-[var(--subtle-gray)] border border-[var(--border-subtle)] space-y-3">
              <h5 className="text-[9px] font-black uppercase tracking-widest text-[var(--slate-600)]">Developer_Notes</h5>
              <p className="text-[11px] text-[var(--slate-500)] leading-relaxed italic">
                 "Protocols are executed sequentially. Ensure each stage has a valid return path to prevent node timeouts."
              </p>
           </div>
        </div>

      </div>
    </div>
  );
};

export default Scripts;
