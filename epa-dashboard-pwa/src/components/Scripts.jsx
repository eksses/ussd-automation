import React, { useState, useMemo } from 'react';
import { 
  Plus, 
  Terminal, 
  Play, 
  Save, 
  Trash,
  ChevronRight,
  Code2,
  Database,
  Cpu,
  X,
  Zap,
  Activity,
  History,
  CheckCircle2,
  XCircle,
  BarChart3,
  RefreshCcw,
  Clock
} from 'lucide-react';
import useStore from '../store/useStore';
import StepBuilder from './builder/StepBuilder';

const Scripts = () => {
  const { scripts, setScripts, isSyncing, normalizeId, devices, ussdLogs, setUssdLogs } = useStore();
  const [activeScript, setActiveScript] = useState(null);
  const [saving, setSaving] = useState(false);
  
  // Test Modal State
  const [showTestModal, setShowTestModal] = useState(false);
  const [testVars, setTestVars] = useState({});
  const [targetNode, setTargetNode] = useState('');
  const [executing, setExecuting] = useState(false);

  // Analytics Calculation
  const stats = useMemo(() => {
    const total = ussdLogs.length;
    const success = ussdLogs.filter(l => l.status === 'SUCCESS').length;
    const failed = ussdLogs.filter(l => l.status === 'FAILED' || l.status === 'ERROR').length;
    const rate = total > 0 ? ((success / total) * 100).toFixed(1) : '0.0';
    return { total, success, failed, rate };
  }, [ussdLogs]);

  const refreshHistory = async () => {
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      const res = await fetch(`${baseUrl}/api/ussd/history`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (res.ok) {
        const data = await res.json();
        setUssdLogs(data || []);
      }
    } catch (e) {}
  };

  const extractVariables = (script) => {
    if (!script) return [];
    const text = [script.ussd_code, ...(script.steps || [])].join(' ');
    const regex = /\{\{(.*?)\}\}/g;
    const vars = new Set();
    let match;
    while ((match = regex.exec(text)) !== null) {
      vars.add(match[1]);
    }
    return Array.from(vars);
  };

  const openTestModal = () => {
    const foundVars = extractVariables(activeScript);
    const initialVars = {};
    foundVars.forEach(v => initialVars[v] = '');
    setTestVars(initialVars);
    if (devices.length > 0) setTargetNode(devices[0]);
    setShowTestModal(true);
  };

  const executeTest = async () => {
    if (!targetNode) {
      alert("Please select a target node.");
      return;
    }
    setExecuting(true);
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      const res = await fetch(`${baseUrl}/api/trigger`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({
          device_id: targetNode,
          ussd_code: activeScript.ussd_code,
          steps: activeScript.steps,
          variables: testVars
        })
      });
      
      if (res.ok) {
        const data = await res.json();
        alert(`Sequence dispatched to Node ${targetNode.slice(-4)}. ID: ${data.execution_id}`);
        setShowTestModal(false);
      } else {
        alert("Gateway rejected the test sequence.");
      }
    } catch (err) {
      alert("Terminal fault: " + err.message);
    } finally {
      setExecuting(false);
    }
  };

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
      if (res.ok) {
        // Capture the saved object (to get the new _id if it's new)
        const savedScript = await res.json();
        setScripts(prev => {
          const sid = normalizeId(savedScript._id || savedScript.id);
          const exists = prev.find(s => normalizeId(s._id || s.id) === sid);
          if (exists) return prev.map(s => normalizeId(s._id || s.id) === sid ? savedScript : s);
          return [...prev, savedScript];
        });
        setActiveScript(savedScript); // Update active context with new ID
        alert('Protocol deployed to gateway');
      }
    } catch (err) {
      alert('Deployment failed: ' + err.message);
    } finally {
      setSaving(false);
    }
  };

  const deleteScript = async (scriptObj) => {
    const id = normalizeId(scriptObj?._id || scriptObj?.id);
    if (!id || !window.confirm('Terminate this protocol?')) return;
    
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      const res = await fetch(`${baseUrl}/api/scripts/${id}`, {
        method: 'DELETE',
        headers: { 'Authorization': `Bearer ${token}` }
      });
      
      if (res.ok) {
        setScripts(prev => prev.filter(s => normalizeId(s._id || s.id) !== id));
        setActiveScript(null);
      } else {
        alert('Backend rejection: Protocol is active or protected.');
      }
    } catch (err) {
      alert('Deletion failed');
    }
  };

  const createScript = () => {
    setActiveScript({
      name: 'Untitled Protocol',
      ussd_code: '*123#',
      steps: [''],
      rules: []
    });
  };

  if (!activeScript) {
    return (
      <div className="space-y-10 animate-in fade-in duration-700">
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

        {/* Analytics Summary */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-6">
           <div className="native-surface">
              <p className="label-micro lowercase first-letter:uppercase mb-2 text-slate-400">Total runs</p>
              <div className="flex items-baseline gap-2">
                 <h4 className="text-2xl font-bold text-slate-900 leading-none">{stats.total}</h4>
                 <span className="text-[10px] font-bold text-slate-300 uppercase">sequences</span>
              </div>
           </div>
           <div className="native-surface border-l-4 border-l-emerald-500">
              <p className="label-micro lowercase first-letter:uppercase mb-2 text-slate-400">Success rate</p>
              <div className="flex items-baseline gap-2">
                 <h4 className="text-2xl font-bold text-emerald-600 leading-none">{stats.rate}%</h4>
                 <CheckCircle2 size={14} className="text-emerald-500" />
              </div>
           </div>
           <div className="native-surface">
              <p className="label-micro lowercase first-letter:uppercase mb-2 text-slate-400">Node activity</p>
              <div className="flex items-baseline gap-2">
                 <h4 className="text-2xl font-bold text-slate-900 leading-none">{devices.length}</h4>
                 <span className="text-[10px] font-bold text-slate-300 uppercase">active nodes</span>
              </div>
           </div>
           <div className="native-surface border-l-4 border-l-rose-500">
              <p className="label-micro lowercase first-letter:uppercase mb-2 text-slate-400">Fault detection</p>
              <div className="flex items-baseline gap-2">
                 <h4 className="text-2xl font-bold text-rose-600 leading-none">{stats.failed}</h4>
                 <XCircle size={14} className="text-rose-500" />
              </div>
           </div>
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
                key={normalizeId(script._id || script.id)} 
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
              </div>
            ))
          )}
        </div>

        {/* Global Activity Ledger */}
        <div className="space-y-6">
           <div className="flex items-center justify-between px-1">
              <div className="flex items-center gap-3">
                 <h3 className="text-xs font-black text-slate-900 uppercase tracking-[0.1em] flex items-center gap-2">
                    <History size={16} /> Activity Ledger
                 </h3>
                 <span className="bg-slate-900 text-white text-[9px] font-black px-2 py-0.5 rounded-full">REALTIME</span>
              </div>
              <button 
                onClick={refreshHistory}
                className="w-8 h-8 rounded-full border border-slate-100 flex items-center justify-center text-slate-400 hover:text-slate-900 hover:border-slate-300 transition-all"
              >
                 <RefreshCcw size={14} />
              </button>
           </div>

           <div className="native-surface !p-0 overflow-hidden">
              <table className="w-full text-left border-collapse">
                 <thead>
                    <tr className="bg-slate-50/50 border-b border-slate-100">
                       <th className="p-4 px-8 text-[10px] font-black text-slate-400 uppercase tracking-widest">Moment</th>
                       <th className="p-4 text-[10px] font-black text-slate-400 uppercase tracking-widest">Node</th>
                       <th className="p-4 text-[10px] font-black text-slate-400 uppercase tracking-widest">Final response</th>
                       <th className="p-4 px-8 text-right text-[10px] font-black text-slate-400 uppercase tracking-widest">Resolution</th>
                    </tr>
                 </thead>
                 <tbody className="divide-y divide-slate-50">
                    {ussdLogs.length === 0 ? (
                       <tr>
                          <td colSpan="4" className="p-20 text-center">
                             <p className="text-[10px] font-bold text-slate-300 uppercase tracking-widest">No activity history recorded</p>
                          </td>
                       </tr>
                    ) : (
                       ussdLogs
                        .filter(log => log.status !== 'heartbeat' && log.status !== 'HEARTBEAT')
                        .slice(0, 10).map((log) => (
                          <tr key={normalizeId(log._id || log.execution_id)} className="group hover:bg-slate-50/30 transition-colors">
                             <td className="p-4 px-8">
                                <span className="text-[11px] font-medium text-slate-900">{new Date(log.timestamp ? (log.timestamp > 10000000000 ? log.timestamp : log.timestamp * 1000) : Date.now()).toLocaleTimeString()}</span>
                             </td>
                             <td className="p-4">
                                <div className="flex items-center gap-2">
                                   <div className="w-1.5 h-1.5 rounded-full bg-slate-300 group-hover:bg-slate-900 transition-colors" />
                                   <span className="text-[10px] font-bold text-slate-500 uppercase">#{normalizeId(log.device_id)?.slice(-6) || 'N/A'}</span>
                                </div>
                             </td>
                             <td className="p-4">
                                <p className="text-[11px] font-medium text-slate-500 max-w-[400px] truncate">{log.response || 'No carrier payload'}</p>
                             </td>
                             <td className="p-4 px-8 text-right">
                                <div className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[9px] font-black uppercase tracking-widest ${
                                  log.status === 'SUCCESS' ? 'bg-emerald-50 text-emerald-600' : 'bg-rose-50 text-rose-600'
                                }`}>
                                   {log.status === 'SUCCESS' ? <CheckCircle2 size={10} /> : <XCircle size={10} />}
                                   {log.status}
                                </div>
                             </td>
                          </tr>
                       ))
                    )}
                 </tbody>
              </table>
           </div>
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
           <button onClick={openTestModal} className="btn-secondary flex items-center gap-2">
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

      <div className="native-surface !p-0 overflow-hidden relative">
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
                 onClick={() => deleteScript(activeScript)}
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

      {/* Interactive Test Modal */}
      {showTestModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-slate-900/40 backdrop-blur-sm animate-in fade-in duration-300 font-sans">
          <div className="w-full max-w-md sm:max-w-4xl bg-white rounded-[24px] sm:rounded-[40px] overflow-hidden shadow-2xl animate-in zoom-in-95 slide-in-from-bottom-8 duration-500 max-h-[90vh] flex flex-col">
             <div className="p-6 sm:p-10 border-b border-slate-50 flex items-center justify-between flex-shrink-0">
                <div>
                   <h3 className="text-xl font-bold text-slate-900 tracking-tight">Direct Node Trigger</h3>
                   <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mt-1">Pre-flight variable injection</p>
                </div>
                <button onClick={() => setShowTestModal(false)} className="w-10 h-10 rounded-full bg-slate-50 flex items-center justify-center text-slate-400 hover:text-slate-900 transition-all">
                   <X size={20} />
                </button>
             </div>

             <div className="p-6 sm:p-10 space-y-10 overflow-y-auto flex-grow">
                {/* Two Column Layout on Desktop */}
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-10">
                   {/* Left Column: Config */}
                   <div className="space-y-8">
                     <div className="space-y-4">
                        <label className="label-micro lowercase first-letter:uppercase flex items-center gap-2">
                           <Cpu size={14} className="text-slate-900" /> Target gateway node
                        </label>
                        <select 
                           className="w-full bg-slate-50 border border-slate-100 rounded-[20px] px-6 py-4 text-xs font-bold text-slate-900 focus:bg-white focus:border-slate-900 outline-none transition-all appearance-none cursor-pointer"
                           value={targetNode}
                           onChange={e => setTargetNode(e.target.value)}
                        >
                           {devices.length === 0 ? (
                              <option>No nodes online</option>
                           ) : (
                              devices.map(dev => (
                                <option key={dev} value={dev}>Node {dev.slice(-8).toUpperCase()}</option>
                              ))
                           )}
                        </select>
                     </div>

                     <div className="p-6 rounded-[24px] bg-slate-50 border border-slate-100">
                        <h4 className="text-[10px] font-bold text-slate-400 uppercase tracking-widest mb-3 flex items-center gap-2">
                           <Activity size={12} /> Execution Context
                        </h4>
                        <p className="text-[11px] text-slate-500 leading-relaxed font-medium">
                           You are initiating a direct USSD sequence. This test bypasses the database and transmits the logic residing in your active editor.
                        </p>
                     </div>
                   </div>

                   {/* Right Column: Parameters */}
                   <div className="space-y-4">
                      <label className="label-micro lowercase first-letter:uppercase flex items-center gap-2">
                         <Zap size={14} className="text-amber-500" /> Parameter map
                      </label>
                      
                      {Object.keys(testVars).length === 0 ? (
                         <div className="p-8 rounded-[24px] border border-dashed border-slate-200 text-center">
                            <p className="text-[10px] font-bold text-slate-300 uppercase tracking-widest">No variables required</p>
                            <p className="text-[9px] text-slate-400 mt-1">Static sequence detection</p>
                         </div>
                      ) : (
                         <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-4">
                            {Object.keys(testVars).map(v => (
                               <div key={v} className="space-y-2">
                                  <p className="text-[10px] font-bold text-slate-400 uppercase tracking-tight pl-2">{v}</p>
                                  <input 
                                    className="w-full bg-slate-50 border border-slate-100 rounded-[20px] px-6 py-3.5 text-xs font-bold text-slate-900 focus:bg-white focus:border-slate-900 outline-none transition-all"
                                    placeholder={`Enter ${v}...`}
                                    value={testVars[v]}
                                    onChange={e => setTestVars({...testVars, [v]: e.target.value})}
                                  />
                               </div>
                            ))}
                         </div>
                      )}
                   </div>
                </div>
             </div>

             <div className="p-6 sm:p-10 bg-slate-50 border-t border-slate-100 flex-shrink-0">
                <button 
                  onClick={executeTest}
                  disabled={executing || !targetNode || devices.length === 0}
                  className="w-full py-5 bg-slate-900 text-white rounded-[20px] text-[11px] font-black uppercase tracking-[0.2em] hover:bg-slate-800 disabled:opacity-30 disabled:grayscale transition-all shadow-xl shadow-slate-200 flex items-center justify-center gap-3"
                >
                   {executing ? (
                      <>
                        <Activity size={16} className="animate-pulse" />
                        Transmitting...
                      </>
                   ) : (
                      <>
                        <Play size={16} fill="currentColor" />
                        Execute Sequence
                      </>
                   )}
                </button>
             </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Scripts;
