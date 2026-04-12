import React, { useState, useEffect } from 'react';
import { FileCode, Plus, Trash2, Save, RefreshCw, Layers, ChevronRight, Zap, Play, Trash } from 'lucide-react';
import useStore from '../store/useStore';
import StepBuilder from './builder/StepBuilder';
import TestFlowModal from './builder/TestFlowModal';

const Scripts = () => {
  const { scripts, setScripts } = useStore();
  const [activeScript, setActiveScript] = useState({ name: 'UNNAMED PROTOCOL', ussd_code: '', steps: [] });
  const [isTestModalOpen, setIsTestModalOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const fetchScripts = async () => {
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      const res = await fetch(`${baseUrl}/api/scripts`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (!res.ok) throw new Error("Unauthorized");
      const data = await res.json();
      setScripts(data || []);
      // If active script was newly saved, find its new ID in the list
      if (data.length > 0 && !activeScript._id) {
         const found = data.find(s => s.name === activeScript.name);
         if (found) setActiveScript(found);
      }
    } catch (err) {
      console.error("Scripts Fetch Error", err);
    }
  };

  useEffect(() => {
    fetchScripts();
  }, []);

  const createNew = () => {
    setActiveScript({ name: 'NEW PROTOCOL', ussd_code: '', steps: [] });
  };

  const saveScript = async () => {
     setIsSaving(true);
     try {
        const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
        const res = await fetch(`${baseUrl}/api/scripts`, {
           method: 'POST',
           headers: { 'Content-Type': 'application/json' },
           body: JSON.stringify(activeScript)
        });
        if (res.ok) {
           await fetchScripts();
        }
     } catch (err) {
        console.error("Save Error", err);
     } finally {
        setIsSaving(false);
     }
  };

  const deleteScript = async (id, e) => {
     e.stopPropagation();
     if (!window.confirm("Delete this protocol permanently?")) return;
     // Implementation for DELETE would go here, for now we just filter local if no backend DEL
     setScripts(scripts.filter(s => s._id !== id));
     if (activeScript._id === id) createNew();
  };

  return (
    <div className="animate-in fade-in slide-in-from-bottom-2 duration-700 pb-10 space-y-4">
      
      {/* High-Density Architect Header */}
      <div className="native-surface border-none !p-0">
        <div className="flex items-center justify-between gap-4">
           <div className="flex items-center gap-3">
              <div className="flex flex-col">
                <h4 className="label-micro !text-[var(--core-navy)]">Protocol Architect</h4>
                <p className="text-[8px] font-black text-[var(--slate-400)] uppercase tracking-widest leading-none">USSD Orchestration</p>
              </div>
           </div>
           <div className="flex items-center gap-2">
              <button 
                onClick={createNew}
                className="w-8 h-8 border border-slate-100 bg-white rounded-lg flex items-center justify-center text-[var(--action-blue)] active:bg-slate-50 transition-all shadow-sm"
              >
                <Plus size={14} strokeWidth={3} />
              </button>
              <button 
                onClick={fetchScripts}
                className="w-8 h-8 border border-slate-100 bg-white rounded-lg flex items-center justify-center text-[var(--slate-400)] active:bg-slate-50 transition-all shadow-sm"
              >
                <RefreshCw size={12} strokeWidth={3} />
              </button>
              <button 
                disabled={isSaving}
                onClick={saveScript} 
                className="btn-primary !py-2 !px-4 flex items-center gap-2 min-w-[90px] justify-center"
              >
                <Save size={12} />
                {isSaving ? 'SAVING...' : 'SAVE'}
              </button>
           </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 lg:gap-10 items-start">
        
        {/* Main Integrated Canvas */}
        <div className="lg:col-span-8">
          <div className="native-surface !p-0 shadow-sm transition-all duration-500">
             {/* Method Identity */}
             <div className="p-5 lg:p-10 flex items-center justify-between bg-slate-50/30 border-b border-slate-100">
                <div className="flex items-center gap-4 flex-1">
                  <div className="w-11 h-11 rounded-2xl bg-white border border-slate-100 flex items-center justify-center text-[var(--action-blue)] shadow-sm">
                     <Zap size={20} strokeWidth={3} />
                  </div>
                  <div className="flex-1 min-w-0">
                     <label className="label-micro opacity-40 block mb-1">Active Protocol Label</label>
                     <input 
                        className="w-full bg-transparent border-none text-xl font-black text-[var(--core-navy)] focus:outline-none placeholder:text-gray-200 uppercase tracking-tighter"
                        value={activeScript.name}
                        onChange={e => setActiveScript({...activeScript, name: e.target.value.toUpperCase()})}
                        placeholder="PROTOCOL NAME"
                     />
                  </div>
                </div>
                
                <button 
                  onClick={() => setIsTestModalOpen(true)}
                  className="px-4 py-2.5 bg-[var(--core-navy)] text-white rounded-xl label-micro hover:bg-slate-800 transition-all flex items-center gap-2 active:scale-95"
                >
                   <Play size={10} fill="currentColor" /> RUN TEST
                </button>
             </div>
             
             {/* Vertical Builder */}
             <div className="p-0">
                <StepBuilder script={activeScript} setScript={setActiveScript} />
             </div>
          </div>
        </div>

        {/* Logic Library Sidebar */}
        <div className="lg:col-span-4 mt-2 lg:mt-0 space-y-4 lg:space-y-6">
           <div className="flex items-center gap-3 px-1">
              <Layers size={14} className="text-[var(--action-blue)]" strokeWidth={3} />
              <h4 className="label-micro">Logic Library</h4>
           </div>
           
           <div className="native-surface !p-0 shadow-sm">
             <div className="divide-y divide-slate-50">
                {scripts.length === 0 ? (
                   <div className="py-20 text-center bg-white opacity-10">
                      <p className="label-micro">No Protocols Indexed</p>
                   </div>
                 ) : (
                   scripts.map((s, i) => (
                     <div 
                       key={i} 
                       onClick={() => setActiveScript(s)}
                       className={`list-item-native group !py-3 !px-5 transition-all ${
                         activeScript._id === s._id ? 'bg-blue-50/10' : ''
                       }`}
                     >
                       <div className="flex items-center gap-3 min-w-0 flex-1">
                          <div className={`w-8 h-8 rounded-xl flex items-center justify-center transition-all ${
                            activeScript._id === s._id ? 'bg-[var(--action-blue)] text-white' : 'bg-slate-50 text-slate-200'
                          }`}>
                             <FileCode size={14} strokeWidth={3} />
                          </div>
                          <span className={`text-[10px] font-black truncate uppercase tracking-tight ${
                            activeScript._id === s._id ? 'text-[var(--core-navy)]' : 'text-slate-300'
                          }`}>{s.name}</span>
                       </div>
                       
                       <div className="flex items-center gap-2">
                          <button 
                            onClick={(e) => deleteScript(s._id, e)}
                            className="p-2 opacity-0 group-hover:opacity-100 text-slate-200 hover:text-[var(--error)] transition-all"
                          >
                             <Trash size={10} />
                          </button>
                          <ChevronRight size={12} className={activeScript._id === s._id ? 'text-[var(--action-blue)]' : 'text-slate-100'} />
                       </div>
                     </div>
                   ))
                )}
             </div>
           </div>

           {/* Space-Optimized Architect Notes */}
           <div className="native-surface bg-[var(--core-navy)] border-none !p-6">
              <h5 className="label-micro !text-blue-300/40 mb-3">Architect Notes</h5>
              <p className="text-[10px] text-blue-50/60 leading-relaxed font-black uppercase tracking-tight">
                 Sequential execution enforced. Verify all return paths to prevent terminal hanging.
              </p>
           </div>
        </div>

      </div>

      <TestFlowModal 
        isOpen={isTestModalOpen} 
        onClose={() => setIsTestModalOpen(false)} 
        script={activeScript} 
      />
    </div>
  );
};

export default Scripts;
