import React from 'react';
import { Plus, Trash2, GripVertical, Type, Hash, ChevronDown, Layers } from 'lucide-react';

const StepBuilder = ({ script, setScript }) => {
  const addStep = () => {
    setScript({
      ...script,
      steps: [...(script.steps || []), '']
    });
  };

  const removeStep = (index) => {
    const newSteps = [...script.steps];
    newSteps.splice(index, 1);
    setScript({ ...script, steps: newSteps });
  };

  const updateStep = (index, value) => {
    const newSteps = [...script.steps];
    newSteps[index] = value;
    setScript({ ...script, steps: newSteps });
  };

  const insertVariable = (index, varName) => {
    updateStep(index, `{{${varName}}}`);
  };

  return (
    <div className="space-y-6 lg:space-y-10 p-5 lg:p-10 animate-in fade-in slide-in-from-bottom-2 duration-700">
      
      {/* Root Node Initiation */}
      <div className="space-y-1.5">
        <label className="label-micro ml-1 !text-blue-400">Root Initiation Code</label>
        <div className="relative group">
          <input 
            className="w-full bg-slate-50 border border-slate-100 rounded-xl p-4 font-mono text-2xl font-black text-[var(--core-navy)] focus:border-[var(--action-blue)] focus:bg-white focus:outline-none transition-all placeholder:text-gray-200 tracking-tighter"
            placeholder="*247#" 
            value={script.ussd_code || ''}
            onChange={e => setScript({...script, ussd_code: e.target.value})}
          />
          <div className="absolute right-4 top-1/2 -translate-y-1/2 label-micro text-slate-200 group-focus-within:text-[var(--action-blue)] pointer-events-none">ENTRY</div>
        </div>
      </div>

      {/* Sequence Stack */}
      <div className="space-y-4">
        <div className="flex items-center justify-between px-1">
          <label className="label-micro text-[var(--core-navy)]">Execution Flow</label>
          <span className="label-micro !text-slate-200">Stages: {script.steps?.length || 0}</span>
        </div>

        <div className="space-y-3 relative">
          {script.steps?.map((step, i) => (
            <div key={i} className="flex gap-3 group animate-in slide-in-from-left-2 duration-300">
              <div className="flex flex-col items-center gap-1 pt-1.5">
                 <div className="w-8 h-8 rounded-xl bg-white border border-slate-100 flex items-center justify-center text-[10px] font-black text-[var(--core-navy)] shadow-sm group-hover:border-[var(--action-blue)] transition-all">
                    {String(i+1).padStart(2, '0')}
                 </div>
              </div>
              
              <div className="flex-1 bg-slate-50 border border-slate-100 rounded-2xl p-4 space-y-4 hover:bg-white hover:border-[var(--action-blue)] transition-all shadow-sm">
                <textarea 
                  className="w-full bg-transparent border-none text-[var(--core-navy)] font-mono font-black text-[11px] focus:outline-none resize-none placeholder:text-gray-200 leading-tight"
                  placeholder="Selection or {{variable}}..."
                  value={step}
                  rows={2}
                  onChange={e => updateStep(i, e.target.value)}
                />
                
                <div className="flex items-center justify-between border-t border-slate-100 pt-3">
                  <div className="flex items-center gap-2">
                    <button 
                      onClick={() => insertVariable(i, 'PAYER')}
                      className="px-2 py-1 rounded-lg bg-white border border-slate-100 text-[7px] font-black text-slate-300 hover:text-[var(--action-blue)] hover:border-[var(--action-blue)] uppercase transition-all"
                    >
                      + PAYER
                    </button>
                    <button 
                      onClick={() => insertVariable(i, 'AMOUNT')}
                      className="px-2 py-1 rounded-lg bg-white border border-slate-100 text-[7px] font-black text-slate-300 hover:text-[var(--action-blue)] hover:border-[var(--action-blue)] uppercase transition-all"
                    >
                      + AMOUNT
                    </button>
                  </div>
                  
                  <button 
                     onClick={() => removeStep(i)}
                     className="p-1 text-slate-200 hover:text-[var(--error)] transition-colors"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            </div>
          ))}

          <button 
            onClick={addStep}
            className="w-full py-5 border-2 border-dashed border-slate-100 rounded-2xl flex items-center justify-center gap-2 text-slate-300 hover:border-blue-100 hover:text-[var(--action-blue)] hover:bg-blue-50/10 transition-all group"
          >
            <Plus size={14} strokeWidth={3} />
            <span className="label-micro !text-inherit">APPEND STAGE</span>
          </button>
        </div>
      </div>

      {/* Protocol Guidance */}
      <div className="p-5 rounded-2xl bg-[var(--core-navy)] text-white/90 flex gap-4 border-none shadow-xl shadow-blue-900/10">
        <Layers size={16} className="text-blue-400 shrink-0" strokeWidth={3} />
        <div>
           <h5 className="text-[9px] font-black text-blue-400 uppercase tracking-widest mb-1">Architecture Protocol</h5>
           <p className="text-[10px] text-blue-100/40 leading-relaxed font-black uppercase tracking-tight">
              Use <span className="text-emerald-400">{"{{variable}}"}</span> to spawn prompt fields. Gateway execution will cycle until input is verified.
           </p>
        </div>
      </div>
    </div>
  );
};

export default StepBuilder;
