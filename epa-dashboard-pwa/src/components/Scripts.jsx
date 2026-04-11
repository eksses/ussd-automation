import React, { useState } from 'react';
import { FileCode, Plus, Play, Trash2, List, Trash } from 'lucide-react';
import useStore from '../store/useStore';

const Scripts = () => {
  const { scripts, setScripts } = useStore();
  const [showAdd, setShowAdd] = useState(false);
  const [newScript, setNewScript] = useState({ name: '', steps: '' });

  const handleAdd = (e) => {
    e.preventDefault();
    const stepsArray = newScript.steps.split('\n').filter(s => s.trim() !== '');
    setScripts([...scripts, { name: newScript.name, steps: stepsArray, id: Date.now() }]);
    setNewScript({ name: '', steps: '' });
    setShowAdd(false);
  };

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-white">USSD Orchestration</h2>
          <p className="text-slate-400 text-sm">Define automated multi-step USSD flows with placeholders.</p>
        </div>
        <button 
          onClick={() => setShowAdd(true)}
          className="w-full sm:w-auto flex items-center justify-center gap-2 bg-teal-500 hover:bg-teal-400 text-slate-900 font-bold px-6 py-3 rounded-2xl transition-all active:scale-95"
        >
          <Plus size={18} />
          Create Script
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {scripts.map((script) => (
          <div key={script.id} className="glass p-6 rounded-3xl group border-white/5 hover:border-teal-500/30 transition-all duration-300 flex flex-col sm:flex-row gap-6">
            <div className="flex-1">
              <div className="flex items-center gap-3 mb-4">
                <div className="p-3 bg-teal-500/10 rounded-2xl text-teal-400">
                  <FileCode size={20} />
                </div>
                <h3 className="text-xl font-bold text-white">{script.name}</h3>
              </div>
              
              <div className="space-y-2 mb-6">
                {script.steps.map((step, idx) => (
                  <div key={idx} className="flex items-center gap-3 text-sm text-slate-400">
                    <span className="w-5 h-5 flex items-center justify-center rounded-full bg-slate-800 text-[10px] font-bold text-slate-500">{idx + 1}</span>
                    <code className="font-mono text-xs bg-black/20 px-2 py-1 rounded border border-white/5 line-clamp-1">{step}</code>
                  </div>
                ))}
              </div>

              <div className="flex items-center gap-2 mt-auto">
                <button className="flex-1 flex items-center justify-center gap-2 bg-teal-500/10 hover:bg-teal-500/20 text-teal-400 py-3 rounded-xl transition-colors text-sm font-bold">
                  <Play size={14} fill="currentColor" /> Run Now
                </button>
                <button className="p-3 bg-white/5 hover:bg-red-500/10 hover:text-red-400 rounded-xl transition-all border border-transparent hover:border-red-500/20">
                  <Trash size={14} />
                </button>
              </div>
            </div>

            <div className="hidden sm:block w-32 h-auto rounded-2xl bg-slate-900/50 border border-white/5 p-4 relative overflow-hidden">
               <div className="text-[10px] font-bold text-slate-600 uppercase tracking-widest mb-4">API Preview</div>
               <div className="space-y-1 opacity-20">
                  <div className="h-1 w-full bg-teal-500/20 rounded-full" />
                  <div className="h-1 w-2/3 bg-teal-500/20 rounded-full" />
                  <div className="h-1 w-3/4 bg-teal-500/20 rounded-full" />
               </div>
               <div className="absolute inset-0 flex items-center justify-center">
                  <Zap size={32} className="text-teal-500/10" />
               </div>
            </div>
          </div>
        ))}
        
        {scripts.length === 0 && !showAdd && (
          <div className="lg:col-span-2 h-64 glass rounded-3xl flex flex-col items-center justify-center text-slate-500 border-dashed border-2 border-white/10">
            <div className="w-16 h-16 bg-white/5 rounded-3xl flex items-center justify-center mb-4">
              <List size={32} className="opacity-20" />
            </div>
            <p className="font-medium text-lg">No orchestration scripts</p>
            <p className="text-sm">Create templates for SendMoney, Cashout, etc.</p>
          </div>
        )}
      </div>

      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-lg glass p-8 rounded-3xl animate-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between mb-8">
              <h3 className="text-xl font-bold">Define Orchestration Flow</h3>
              <button onClick={() => setShowAdd(false)} className="p-2 hover:bg-white/5 rounded-full">X</button>
            </div>
            <form onSubmit={handleAdd} className="space-y-6">
              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase tracking-widest mb-2">Script Identifier</label>
                <input 
                  type="text" placeholder="e.g. bKash Send Money" required
                  className="w-full bg-slate-900/50 border border-white/5 rounded-xl px-4 py-3 focus:outline-none focus:border-teal-500/50"
                  value={newScript.name} onChange={e => setNewScript({...newScript, name: e.target.value})}
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase tracking-widest mb-2">Execution Steps (One per line)</label>
                <textarea 
                  rows="5" placeholder="*247#&#10;1&#10;{number}&#10;{amount}" required
                  className="w-full bg-slate-900/50 border border-white/5 rounded-xl px-4 py-3 focus:outline-none focus:border-teal-500/50 font-mono text-sm leading-relaxed"
                  value={newScript.steps} onChange={e => setNewScript({...newScript, steps: e.target.value})}
                />
                <p className="mt-2 text-[10px] text-slate-500">Add steps sequentially. Use curly braces <code>{'{'}placeholders{'}'}</code> for dynamic API data insertion.</p>
              </div>
              <button className="w-full bg-teal-500 hover:bg-teal-400 text-slate-900 font-bold py-4 rounded-2xl transition-all">
                Publish Script
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default Scripts;
