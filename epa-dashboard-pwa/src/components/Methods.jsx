import React, { useState } from 'react';
import { Shield, Plus, Edit2, Trash2, Search, Code2 } from 'lucide-react';
import useStore from '../store/useStore';

const Methods = () => {
  const { methods, setMethods } = useStore();
  const [showAdd, setShowAdd] = useState(false);
  const [newMethod, setNewMethod] = useState({ name: '', regex: '', icon: '💳' });

  const handleAdd = (e) => {
    e.preventDefault();
    setMethods([...methods, { ...newMethod, id: Date.now() }]);
    setNewMethod({ name: '', regex: '', icon: '💳' });
    setShowAdd(false);
  };

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-white">Verification Engine</h2>
          <p className="text-slate-400 text-sm">Define regex patterns for automated payment verification.</p>
        </div>
        <button 
          onClick={() => setShowAdd(true)}
          className="w-full sm:w-auto flex items-center justify-center gap-2 bg-teal-500 hover:bg-teal-400 text-slate-900 font-bold px-6 py-3 rounded-2xl transition-all active:scale-95"
        >
          <Plus size={18} />
          Create New Pattern
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {methods.map((method) => (
          <div key={method.id} className="glass p-6 rounded-3xl relative overflow-hidden group border-white/5 hover:border-teal-500/30 transition-all duration-300">
            <div className="absolute top-0 right-0 p-4 opacity-5 bg-teal-500 rounded-bl-3xl">
              <Shield size={64} />
            </div>
            
            <div className="flex items-center gap-4 mb-6">
              <div className="text-3xl">{method.icon}</div>
              <h3 className="text-xl font-bold text-white">{method.name}</h3>
            </div>

            <div className="space-y-4">
              <div className="bg-black/20 p-4 rounded-2xl border border-white/5">
                <div className="flex items-center gap-2 mb-2">
                  <Code2 size={14} className="text-slate-500" />
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-widest">Active Regex</span>
                </div>
                <p className="font-mono text-xs text-teal-400 break-all">{method.regex}</p>
              </div>
              
              <div className="flex items-center gap-2">
                <button className="flex-1 flex items-center justify-center gap-2 bg-white/5 hover:bg-white/10 p-3 rounded-xl transition-colors text-xs font-semibold">
                  <Edit2 size={14} /> Edit
                </button>
                <button className="p-3 bg-red-500/10 hover:bg-red-500/20 text-red-400 rounded-xl transition-colors">
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          </div>
        ))}

        {methods.length === 0 && !showAdd && (
          <div className="lg:col-span-3 h-64 glass rounded-3xl flex flex-col items-center justify-center text-slate-500 border-dashed border-2 border-white/10">
            <Search size={48} strokeWidth={1} className="mb-4 opacity-20" />
            <p className="font-medium text-lg">No active patterns</p>
            <p className="text-sm">Start by adding bKash or Nagad verification rules.</p>
          </div>
        )}
      </div>

      {/* Add Modal */}
      {showAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-6 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-lg glass p-8 rounded-3xl animate-in zoom-in-95 duration-200">
            <div className="flex items-center justify-between mb-8">
              <h3 className="text-xl font-bold">New Verification Pattern</h3>
              <button onClick={() => setShowAdd(false)} className="p-2 hover:bg-white/5 rounded-full"><X size={20} /></button>
            </div>
            <form onSubmit={handleAdd} className="space-y-6">
              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase tracking-widest mb-2">Method Name</label>
                <input 
                  type="text" placeholder="e.g. bKash Cash In" required
                  className="w-full bg-slate-900/50 border border-white/5 rounded-xl px-4 py-3 focus:outline-none focus:border-teal-500/50"
                  value={newMethod.name} onChange={e => setNewMethod({...newMethod, name: e.target.value})}
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-500 uppercase tracking-widest mb-2">RegExp Pattern</label>
                <textarea 
                  rows="3" placeholder="Pattern with (?P<amount>\d+) named groups" required
                  className="w-full bg-slate-900/50 border border-white/5 rounded-xl px-4 py-3 focus:outline-none focus:border-teal-500/50 font-mono text-sm"
                  value={newMethod.regex} onChange={e => setNewMethod({...newMethod, regex: e.target.value})}
                />
                <p className="mt-2 text-[10px] text-slate-500">Supports Rust regex syntax with named capture groups for amount, sender, and txn_id.</p>
              </div>
              <button className="w-full bg-teal-500 hover:bg-teal-400 text-slate-900 font-bold py-4 rounded-2xl transition-all">
                Registry Pattern
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default Methods;
