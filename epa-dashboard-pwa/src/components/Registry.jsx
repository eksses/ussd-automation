import React, { useState, useEffect } from 'react';
import { Shield, Plus, Trash2, Search, Zap, Code, Save, RefreshCw, ChevronRight, Binary } from 'lucide-react';
import useStore from '../store/useStore';

const Registry = () => {
  const { methods, setMethods } = useStore();
  const [activeMethod, setActiveMethod] = useState({ 
    name: 'BKASH_PERSONAL', 
    identifier: 'bkash', 
    extractors: [], 
    active: true 
  });
  const [testText, setTestText] = useState('Cash-in received. Amount: Tk 500.00. TrxID: 9J28Z8A1. Balance: Tk 12500.50.');
  const [testResult, setTestResult] = useState({});

  useEffect(() => {
    const results = {};
    activeMethod.extractors.forEach(ext => {
      try {
        const re = new RegExp(ext.regex);
        const match = testText.match(re);
        if (match && match[ext.group_index]) {
          results[ext.field_name] = match[ext.group_index];
        } else {
          results[ext.field_name] = 'NO_MATCH';
        }
      } catch (e) {
        results[ext.field_name] = 'INVALID_REGEX';
      }
    });
    setTestResult(results);
  }, [testText, activeMethod]);

  const addExtractor = () => {
    setActiveMethod({
      ...activeMethod,
      extractors: [...activeMethod.extractors, { field_name: '', regex: '', group_index: 1 }]
    });
  };

  const saveMethod = async () => {
    console.log("Saving Extractor config", activeMethod);
  };

  return (
    <div className="space-y-8 lg:space-y-12 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 px-2">
        <div className="space-y-1">
          <h3 className="text-2xl font-bold tracking-tight text-[var(--core-navy)]">Extraction_Workshop</h3>
          <p className="text-[10px] font-black text-[var(--slate-400)] uppercase tracking-widest">Logic-Design for Inbound Financial Scrapers</p>
        </div>
        <button onClick={saveMethod} className="btn-primary flex items-center gap-3 !py-2.5 !px-6 text-xs uppercase tracking-widest">
          <Save size={16} /> Deploy_Extraction
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-start">
        
        {/* Main Workshop - Vertical Linear Flow (65%) */}
        <div className="lg:col-span-8 space-y-6">
          <div className="bg-white border border-[var(--border-subtle)] rounded-2xl p-6 lg:p-10 shadow-sm relative overflow-hidden">
             
             {/* Method Identity */}
             <div className="flex items-center gap-4 mb-10 pb-6 border-b border-gray-50">
                <div className="w-10 h-10 rounded-xl bg-blue-50 flex items-center justify-center text-[var(--action-blue)]">
                   <Shield size={20} />
                </div>
                <div className="flex-1">
                   <label className="text-[9px] font-black text-[var(--slate-400)] uppercase tracking-widest block mb-1">Scraper_Identifier</label>
                   <input 
                      className="w-full bg-transparent border-none text-xl font-extrabold text-[var(--core-navy)] focus:outline-none placeholder:text-gray-200"
                      value={activeMethod.name}
                      onChange={e => setActiveMethod({...activeMethod, name: e.target.value.toUpperCase()})}
                   />
                </div>
             </div>

             {/* Scraper Pattern List */}
             <div className="space-y-8">
               <div className="flex items-center justify-between">
                  <h4 className="text-[11px] font-black uppercase tracking-widest text-[var(--core-navy)]">Scraping_Patterns</h4>
                  <button onClick={addExtractor} className="btn-secondary !py-1.5 !px-3 text-[10px] uppercase font-black flex items-center gap-2">
                     <Plus size={12} /> Add_Field
                  </button>
               </div>

               <div className="space-y-6">
                 {activeMethod.extractors.map((ext, i) => (
                   <div key={i} className="p-5 rounded-2xl bg-[var(--subtle-gray)] border border-transparent hover:border-[var(--border-subtle)] hover:bg-white transition-all group relative">
                      <div className="grid grid-cols-1 gap-4">
                        <div className="space-y-1">
                          <label className="text-[9px] text-[var(--slate-400)] uppercase font-black tracking-widest">Field_Name</label>
                          <input 
                            placeholder="e.g. amount"
                            className="w-full bg-white border border-[var(--border-subtle)] rounded-xl p-3 text-sm text-[var(--core-navy)] focus:border-[var(--action-blue)] outline-none"
                            value={ext.field_name}
                            onChange={e => {
                              const newExts = [...activeMethod.extractors];
                              newExts[i].field_name = e.target.value;
                              setActiveMethod({...activeMethod, extractors: newExts});
                            }}
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[9px] text-[var(--slate-400)] uppercase font-black tracking-widest">Regex_Pattern</label>
                          <input 
                            placeholder="Amount:\sTk\s([\d.]+)"
                            className="w-full bg-white border border-[var(--border-subtle)] rounded-xl p-3 text-sm text-[var(--action-blue)] font-mono focus:border-[var(--action-blue)] outline-none"
                            value={ext.regex}
                            onChange={e => {
                              const newExts = [...activeMethod.extractors];
                              newExts[i].regex = e.target.value;
                              setActiveMethod({...activeMethod, extractors: newExts});
                            }}
                          />
                        </div>
                        <div className="flex items-center justify-between">
                           <div className="flex items-center gap-2">
                              <label className="text-[9px] text-[var(--slate-400)] uppercase font-black tracking-widest">Capture_Group</label>
                              <input 
                                type="number"
                                className="w-12 bg-white border border-[var(--border-subtle)] rounded-lg p-2 text-xs text-center font-bold"
                                value={ext.group_index}
                                onChange={e => {
                                  const newExts = [...activeMethod.extractors];
                                  newExts[i].group_index = parseInt(e.target.value) || 1;
                                  setActiveMethod({...activeMethod, extractors: newExts});
                                }}
                              />
                           </div>
                           <button className="text-[var(--slate-400)] hover:text-[var(--error)] transition-colors p-2">
                              <Trash2 size={16} />
                           </button>
                        </div>
                      </div>
                   </div>
                 ))}

                 {activeMethod.extractors.length === 0 && (
                   <div className="py-16 text-center border-2 border-dashed border-[var(--border-subtle)] rounded-2xl opacity-40">
                     <Binary size={40} className="mx-auto text-gray-300 mb-4" />
                     <p className="text-xs font-medium italic">No logic gates defined.</p>
                   </div>
                 )}
               </div>
             </div>

             {/* Webhook Config */}
             <div className="mt-12 pt-8 border-t border-gray-50 space-y-4">
                <div className="flex items-center gap-2 text-[var(--action-blue)]">
                   <Zap size={16} />
                   <span className="text-[10px] font-black uppercase tracking-widest">Global_Webhook_Relay</span>
                </div>
                <input 
                  placeholder="https://your-server.com/callback"
                  className="w-full bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-4 text-sm text-[var(--slate-600)] focus:bg-white focus:border-[var(--action-blue)] outline-none transition-all"
                  value={activeMethod.webhook_url || ''}
                  onChange={e => setActiveMethod({...activeMethod, webhook_url: e.target.value})}
                />
             </div>
          </div>
        </div>

        {/* Live Playground - Side Info on Desktop (35%) */}
        <div className="lg:col-span-4 space-y-6">
           <div className="card-premium space-y-6 !p-6 sticky top-24">
              <div className="flex items-center justify-between">
                 <h4 className="text-[11px] font-black uppercase tracking-widest text-[var(--core-navy)]">Live_Preview</h4>
                 <div className="px-2 py-0.5 rounded bg-blue-50 text-[9px] font-bold text-[var(--action-blue)] tracking-widest">SIMULATOR</div>
              </div>

              <div className="space-y-4">
                 <div className="space-y-1.5">
                    <label className="text-[9px] uppercase tracking-widest text-[var(--slate-400)] font-black">Sample_Input_Text</label>
                    <textarea 
                      className="w-full bg-[var(--subtle-gray)] border border-[var(--border-subtle)] rounded-xl p-4 text-xs text-[var(--slate-600)] h-32 focus:outline-none focus:border-[var(--action-blue)] font-mono leading-relaxed"
                      value={testText}
                      onChange={e => setTestText(e.target.value)}
                    />
                 </div>

                 <div className="space-y-3 pt-4 border-t border-gray-50">
                    <p className="text-[9px] uppercase tracking-widest text-[var(--core-navy)] font-black">Extracted_Payload</p>
                    <div className="space-y-2">
                       {Object.keys(testResult).length === 0 ? (
                         <div className="py-10 text-center opacity-30 italic text-xs">Waiting for patterns...</div>
                       ) : (
                         Object.entries(testResult).map(([key, val]) => (
                           <div key={key} className="flex items-center justify-between p-3 bg-[var(--subtle-gray)] rounded-xl border border-transparent group hover:border-[var(--border-subtle)] transition-all">
                              <span className="text-[10px] font-bold text-[var(--slate-400)] uppercase tracking-tighter">{key}</span>
                              <span className={`text-xs font-mono font-bold ${val === 'NO_MATCH' || val === 'INVALID_REGEX' ? 'text-[var(--error)] italic' : 'text-[var(--action-blue)]'}`}>
                                 {val}
                              </span>
                           </div>
                         ))
                       )}
                    </div>
                 </div>
              </div>
           </div>
        </div>

      </div>
    </div>
  );
};

export default Registry;

