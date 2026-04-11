import React, { useEffect } from 'react';
import { ShieldCheck, Receipt, ArrowRight, Clock, User, Hash } from 'lucide-react';
import useStore from '../store/useStore';

const Payments = () => {
  const { payments, setPayments } = useStore();

  const fetchPayments = async () => {
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const res = await fetch(`${baseUrl}/api/payments`);
      const data = await res.json();
      setPayments(data || []);
    } catch (err) {
      console.error("Payments Fetch Error", err);
    }
  };

  useEffect(() => {
    fetchPayments();
  }, []);

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700">
      <div className="flex items-center justify-between px-2">
        <div className="space-y-1">
          <h3 className="text-2xl font-bold tracking-tight text-[var(--core-navy)]">Verified_Settlements</h3>
          <p className="text-[10px] font-black text-[var(--slate-400)] uppercase tracking-widest">{payments.length} Processed Transactions</p>
        </div>
      </div>

      <div className="space-y-4">
        {payments.length === 0 ? (
          <div className="card-premium text-center py-20 border-dashed border-2">
            <Receipt size={40} className="mx-auto text-gray-200 mb-4" />
            <p className="text-sm font-medium text-[var(--slate-400)] italic">Awaiting inbound confirmation streams...</p>
          </div>
        ) : (
          payments.map((p, i) => {
            const isSuccess = p.status === 'SUCCESS';
            const isExpired = !isSuccess && (Date.now() / 1000 - p.timestamp > 172800);
            
            return (
              <div key={i} className="card-premium flex flex-col md:flex-row md:items-center justify-between gap-6 group hover:border-[var(--action-blue)] transition-all">
                <div className="flex items-start gap-5">
                  <div className={`w-12 h-12 rounded-2xl flex items-center justify-center transition-colors ${
                    isSuccess ? 'bg-slate-100 text-slate-400' : 'bg-blue-50 text-[var(--action-blue)] shrink-0'
                  }`}>
                    <Receipt size={24} />
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-center gap-3">
                      <span className="text-sm font-extrabold text-[var(--core-navy)] uppercase tracking-tight">{p.method || 'Unknown'}</span>
                      <div className={`px-2 py-0.5 rounded-full text-[8px] font-black uppercase tracking-wider ${
                        isSuccess 
                          ? 'bg-slate-100 text-slate-500' 
                          : isExpired
                            ? 'bg-red-50/50 text-[var(--error)] border border-red-100' 
                            : 'bg-emerald-50 text-[var(--success)] animate-pulse border border-emerald-100'
                      }`}>
                        {isSuccess ? 'Claimed_Settlement' : isExpired ? 'Expired_Window' : 'Unused_Funds'}
                      </div>
                    </div>
                    
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1">
                      <div className="flex items-center gap-2 text-[10px] text-[var(--slate-400)]">
                         <Hash size={12} /> <span className="font-mono text-[var(--action-blue)] font-bold">{p.trx_id || 'N/A'}</span>
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-[var(--slate-400)]">
                         <User size={12} /> <span className="font-medium text-[var(--slate-600)]">{p.sender || 'UNKNOWN'}</span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between md:justify-end gap-10 pt-4 md:pt-0 border-t md:border-t-0 border-gray-50">
                   <div className="flex items-center gap-2 text-[var(--slate-400)]">
                      <Clock size={12} />
                      <span className="text-[10px] font-bold uppercase tracking-widest leading-none">
                        {new Date(p.timestamp * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                   </div>
                   <div className="text-right">
                      <p className={`text-2xl font-black tracking-tighter text-finance leading-none ${isSuccess ? 'text-slate-400 line-through opacity-50' : 'text-[var(--core-navy)]'}`}>
                        +{p.amount || '0.00'}
                      </p>
                      <p className="text-[8px] font-black text-[var(--slate-400)] uppercase tracking-[0.2em] mt-1">S_GATE_CONFIRMED</p>
                   </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Manual Verification Action (Native Feel) */}
      <div className="pt-8">
         <div className="bg-[var(--core-navy)] p-6 rounded-2xl text-white relative overflow-hidden">
            <div className="absolute top-0 right-0 p-8 opacity-5">
               <ShieldCheck size={120} />
            </div>
            <div className="relative z-10 space-y-4">
               <div>
                  <h4 className="text-lg font-bold tracking-tight">Need to verify manually?</h4>
                  <p className="text-xs text-blue-200/70">Use the Terminal Node for high-speed API overrides.</p>
               </div>
               <button className="bg-white text-[var(--core-navy)] px-5 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest hover:bg-blue-50 transition-colors shadow-lg shadow-black/20">
                  Open_Security_Console
               </button>
            </div>
         </div>
      </div>
    </div>
  );
};

export default Payments;

