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
    <div className="space-y-10 animate-in fade-in slide-in-from-bottom-4 duration-700">
      
      {/* Primary Initiation Node */}
      <div className="space-y-3">
        <label className="text-[10px] font-black text-[var(--slate-400)] uppercase tracking-[0.2em] ml-1">Root_Initiation_Code</label>
        <div className="relative group">
          <input 
            className="w-full bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-2xl p-5 font-mono text-2xl font-bold text-[var(--core-navy)] focus:border-[var(--action-blue)] focus:bg-white focus:outline-none transition-all placeholder:text-gray-200"
            placeholder="e.g. *247#" 
            value={script.ussd_code || ''}
            onChange={e => setScript({...script, ussd_code: e.target.value})}
          />
          <div className="absolute right-6 top-1/2 -translate-y-1/2 text-[10px] font-black text-[var(--slate-300)] uppercase pointer-events-none group-focus-within:text-[var(--action-blue)] transition-colors">Entry_Point</div>
        </div>
      </div>

      {/* Execution Narrative Stack */}
      <div className="space-y-4">
        <div className="flex items-center justify-between px-1">
          <label className="text-[10px] font-black text-[var(--slate-400)] uppercase tracking-[0.2em]">Execution_Sequence</label>
          <div className="flex items-center gap-2 text-[9px] font-bold text-blue-400/60 uppercase">
             <Layers size={10} /> Active_Stages: {script.steps?.length || 0}
          </div>
        </div>

        <div className="space-y-4 relative">
          {/* Vertical Timeline Path */}
          {script.steps?.length > 1 && (
            <div className="absolute left-6 top-10 bottom-10 w-[2px] bg-gray-50 -z-10" />
          )}

          {script.steps?.map((step, i) => (
            <div key={i} className="flex gap-6 group animate-in slide-in-from-left-2 duration-300">
              <div className="flex flex-col items-center gap-0.5 pt-4">
                 <div className="w-12 h-12 rounded-2xl bg-white border border-[var(--border-subtle)] flex items-center justify-center text-[11px] font-black text-[var(--core-navy)] shadow-sm group-hover:border-[var(--action-blue)] group-hover:text-[var(--action-blue)] transition-all">
                    {i+1}
                 </div>
                 <ChevronDown size={14} className="text-gray-100 group-last:hidden" />
              </div>
              
              <div className="flex-1 card-premium !p-5 space-y-4 group-hover:border-[var(--action-blue)] transition-all">
                <textarea 
                  className="w-full bg-transparent border-none text-[var(--core-navy)] font-mono font-bold text-sm focus:outline-none resize-none placeholder:text-gray-200"
                  placeholder="Selection or {{variable}}..."
                  value={step}
                  rows={2}
                  onChange={e => updateStep(i, e.target.value)}
                />
                
                <div className="flex items-center justify-between border-t border-gray-50 pt-4">
                  <div className="flex items-center gap-2">
                    <button 
                      onClick={() => insertVariable(i, 'number')}
                      className="px-3 py-1.5 rounded-lg bg-[var(--subtle-gray)] hover:bg-blue-50 text-[10px] font-black text-[var(--slate-400)] hover:text-[var(--action-blue)] uppercase tracking-wider transition-all border border-transparent hover:border-blue-100"
                    >
                      + Payer_Num
                    </button>
                    <button 
                      onClick={() => insertVariable(i, 'amount')}
                      className="px-3 py-1.5 rounded-lg bg-[var(--subtle-gray)] hover:bg-blue-50 text-[10px] font-black text-[var(--slate-400)] hover:text-[var(--action-blue)] uppercase tracking-wider transition-all border border-transparent hover:border-blue-100"
                    >
                      + Amount
                    </button>
                  </div>
                  
                  <button 
                     onClick={() => removeStep(i)}
                     className="p-1.5 text-gray-200 hover:text-[var(--error)] transition-colors"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
            </div>
          ))}

          <button 
            onClick={addStep}
            className="w-full py-6 mt-4 border-2 border-dashed border-[var(--border-subtle)] rounded-2xl flex items-center justify-center gap-3 text-[var(--slate-400)] hover:border-[var(--action-blue)] hover:text-[var(--action-blue)] hover:bg-blue-50/10 transition-all group"
          >
            <div className="w-8 h-8 rounded-full bg-gray-50 flex items-center justify-center group-hover:bg-[var(--action-blue)] group-hover:text-white transition-all">
               <Plus size={18} />
            </div>
            <span className="text-[11px] font-black uppercase tracking-[0.2em]">Append_Next_Stage</span>
          </button>
        </div>
      </div>

      {/* Designer Guidance */}
      <div className="p-6 rounded-2xl bg-blue-50/50 border border-blue-100 flex gap-4">
        <div className="w-8 h-8 rounded-lg bg-[var(--action-blue)] flex items-center justify-center text-white shrink-0">
           <Layers size={16} />
        </div>
        <div>
           <h5 className="text-[10px] font-black text-[var(--action-blue)] uppercase tracking-widest mb-1">Architecture_Note</h5>
           <p className="text-[11px] text-blue-900/60 leading-relaxed italic">
              "Use <code className="bg-white/80 px-1 rounded font-bold">{"{{variable}}"}</code> to create user-promptable fields. The gateway will pause execution to request these inputs from the terminal."
           </p>
        </div>
      </div>
    </div>
  );
};

export default StepBuilder;

