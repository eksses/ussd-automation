import React, { useState } from 'react';
import { 
  Plus, 
  Terminal, 
  Play, 
  Save, 
  Trash,
  ChevronRight,
  Code2,
  Database,
  Cpu
} from 'lucide-react';
import useStore from '../store/useStore';
import StepBuilder from './builder/StepBuilder';

const Scripts = () => {
  const { scripts, setScripts, isSyncing } = useStore();
  const [activeScript, setActiveScript] = useState(null);
  const [saving, setSaving] = useState(false);

  const saveScript = async (script) => {
    setSaving(true);
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      const res = await fetch(`${baseUrl}/api/scripts`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify(script)
      });
      if (res.ok) alert('Protocol deployed to gateway');
    } catch (err) {
      alert('Deployment failed: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  const deleteScript = async (id) => {
    if (!window.confirm('Terminate this protocol?')) return;
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      await fetch(`${baseUrl}/api/scripts/${id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}` }
      });
      setScripts(scripts.filter(s => s.id !== id));
      setActiveScript(null);
    } catch (err) {
      alert('Deletion failed');
    }
  };

  const createScript = () => {
    const newScript = {
      id: Date.now().toString(),
      name: 'Untitled Protocol',
      ussd_code: '*123#',
      steps: [''],
      rules: []
    };
    setActiveScript(newScript);
  };

  if (!activeScript) {
    return (
      <div className="space-y-8 animate-in fade-in duration-700">
        <div className="flex items-center justify-between px-1">
          <div>
             <h2 className="text-xl font-bold text-slate-900 tracking-tight">Protocol architect</h2>
             <p className="text-xs font-medium text-slate-400">Design sequential USSD orchestration flows</p>
          </div>
          <button onClick={createScript} className="btn-primary flex items-center gap-2">
            <Plus size={16} />
            New Protocol
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {isSyncing && !scripts.length ? (
             <div className="col-span-full py-20 text-center text-[10px] font-bold text-slate-300 uppercase tracking-widest">
                Loading protocols...
             </div>
          ) : scripts.length === 0 ? (
            <div className="col-span-full py-20 text-center native-surface border-dashed border-slate-200 bg-slate-50/50">
               <Cpu size={32} className="mx-auto mb-4 text-slate-200" />
               <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">No protocols defined</p>
               <p className="text-[10px] text-slate-400 mt-1 lowercase">Architect your first orchestration sequence to begin</p>
            </div>
          ) : (
            scripts.map((script) => (
              <div 
                key={script.id} 
                onClick={() => setActiveScript(script)}
                className="native-surface group cursor-pointer hover:border-slate-300 transition-all"
              >
                <div className="flex items-start justify-between mb-6">
                  <div className="w-12 h-12 rounded-2xl bg-slate-50 border border-slate-100 flex items-center justify-center text-slate-400 group-hover:text-slate-900 group-hover:bg-white transition-all">
                    <Code2 size={24} />
                  </div>
                  <ChevronRight size={16} className="text-slate-200" />
                </div>
                
                <h3 className="text-sm font-bold text-slate-900 mb-1">{script.name}</h3>
                <p className="text-[11px] font-mono text-slate-400 font-bold uppercase tracking-tight mb-4">{script.ussd_code}</p>
                
                <div className="flex items-center gap-4 pt-4 border-t border-slate-50">
                  <div className="flex items-center gap-1.5">
                    <Terminal size={12} className="text-slate-300" />
                    <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">{script.steps?.length || 0} Stages</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Database size={12} className="text-slate-300" />
                    <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">{script.rules?.length || 0} Selectors</span>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-8 animate-in slide-in-from-bottom-4 duration-700 pb-20">
      <div className="flex items-center justify-between px-1">
        <button 
          onClick={() => setActiveScript(null)}
          className="text-[10px] font-bold text-slate-400 hover:text-slate-900 uppercase tracking-widest transition-colors"
        >
          ← Back to Library
        </button>
        
        <div className="flex items-center gap-3">
           <button className="btn-secondary flex items-center gap-2">
              <Play size={14} className="text-emerald-500" />
              Pre-flight Test
           </button>
           <button 
             onClick={() => saveScript(activeScript)}
             disabled={saving}
             className="btn-primary flex items-center gap-2 shadow-lg shadow-slate-200 disabled:opacity-50"
           >
              <Save size={14} />
              {saving ? 'Wiring...' : 'Deploy Changes'}
           </button>
        </div>
      </div>

      <div className="native-surface !p-0 overflow-hidden">
        <div className="bg-slate-50 p-8 border-b border-slate-100 flex items-center justify-between">
            <div className="space-y-1">
               <label className="label-micro lowercase first-letter:uppercase">Protocol identification</label>
               <input 
                 className="bg-transparent border-none text-xl font-bold text-slate-900 focus:outline-none p-0 w-full placeholder:text-slate-200 tracking-tight"
                 value={activeScript.name}
                 onChange={e => setActiveScript({...activeScript, name: e.target.value})}
               />
            </div>
            <div className="text-right">
               <button 
                 onClick={() => deleteScript(activeScript.id)}
                 className="text-slate-200 hover:text-red-500 transition-colors"
               >
                 <Trash size={18} />
               </button>
            </div>
        </div>

        <StepBuilder 
          setScript={setActiveScript}
          script={activeScript} 
        />
      </div>
    </div>
  );
};

export default Scripts;
