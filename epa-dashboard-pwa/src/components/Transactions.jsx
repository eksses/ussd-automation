import React, { useState, useEffect } from 'react';
import { 
  Search, 
  Filter, 
  ArrowUpRight, 
  ArrowDownLeft, 
  Clock, 
  CheckCircle2, 
  XCircle, 
  MoreHorizontal,
  Download
} from 'lucide-react';
import useStore from '../store/useStore';

const Transactions = () => {
  const [filter, setFilter] = useState('ALL'); // ALL, CREDIT, DEBIT, FAILED
  const [search, setSearch] = useState('');
  const [transactions, setTransactions] = useState([]);
  const [loading, setLoading] = useState(true);

  const fetchTransactions = async () => {
    try {
      const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';
      const token = localStorage.getItem('token');
      const res = await fetch(`${baseUrl}/api/payments`, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (!res.ok) {
        console.error("Ledger Fetch Error: HTTP", res.status);
        return;
      }
      const data = await res.json();
      setTransactions([...data].reverse()); // Newest first
    } catch (err) {
      console.error("Ledger Fetch Error", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchTransactions();
    // In production, we'd also listen to DEVICE_SMS/PAYMENT_DETECTED via WebSocket to append
  }, []);

  const filtered = transactions.filter(t => {
    const matchesSearch = t.trx_id?.toLowerCase().includes(search.toLowerCase()) || 
                         t.sender?.includes(search) || 
                         t.amount?.includes(search);
    
    if (filter === 'ALL') return matchesSearch;
    if (filter === 'FAILED') return t.status === 'FAILED' && matchesSearch;
    return t.category === filter && matchesSearch;
  });

  return (
    <div className="space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-1000">
      
      {/* Search & Filter Bar */}
      <div className="flex flex-col sm:flex-row gap-4 justify-between items-start sm:items-center">
         <div className="relative w-full sm:w-96">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-[var(--slate-400)]" size={16} />
            <input 
              placeholder="Search TrxID, Account, or Amount..."
              className="w-full bg-white border border-[var(--border-subtle)] rounded-xl pl-12 pr-4 py-3 text-[11px] font-bold focus:outline-none focus:border-[var(--action-blue)] shadow-sm"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
         </div>
         
         <div className="flex items-center gap-2 bg-white p-1 rounded-xl border border-[var(--border-subtle)] shadow-sm">
            {['ALL', 'CREDIT', 'DEBIT', 'FAILED'].map(f => (
              <button 
                key={f}
                onClick={() => setFilter(f)}
                className={`px-4 py-2 rounded-lg text-[9px] font-black transition-all ${filter === f ? 'bg-[var(--core-navy)] text-white' : 'text-[var(--slate-400)] hover:text-[var(--core-navy)]'}`}
              >
                {f}
              </button>
            ))}
         </div>
      </div>

      {/* Main Ledger Table */}
      <div className="native-surface !p-0 overflow-hidden">
         <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
               <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-slate-50/50">
                     <th className="px-6 py-4 label-micro">Transaction ID</th>
                     <th className="px-6 py-4 label-micro text-center">Type</th>
                     <th className="px-6 py-4 label-micro">Entity</th>
                     <th className="px-6 py-4 label-micro">Value (BDT)</th>
                     <th className="px-6 py-4 label-micro">Status</th>
                     <th className="px-6 py-4 label-micro text-right">Timestamp</th>
                  </tr>
               </thead>
               <tbody className="divide-y divide-slate-50">
                  {loading ? (
                    <tr>
                      <td colSpan="6" className="py-20 text-center label-micro animate-pulse">Syncing Global Ledger...</td>
                    </tr>
                  ) : filtered.length === 0 ? (
                    <tr>
                      <td colSpan="6" className="py-20 text-center label-micro text-slate-300">Awaiting Settlement Activity</td>
                    </tr>
                  ) : (
                    filtered.map((t, i) => (
                      <tr key={i} className="hover:bg-slate-50/50 transition-colors group cursor-pointer">
                        <td className="px-6 py-4">
                           <div className="flex items-center gap-3">
                              <div className={`p-2 rounded-lg ${t.category === 'CREDIT' ? 'bg-emerald-50 text-emerald-500' : 'bg-blue-50 text-blue-500'}`}>
                                 {t.category === 'CREDIT' ? <ArrowDownLeft size={14} strokeWidth={3} /> : <ArrowUpRight size={14} strokeWidth={3} />}
                              </div>
                              <div>
                                 <p className="text-[11px] font-black text-[var(--core-navy)] font-mono">{t.trx_id || 'PENDING_SIG'}</p>
                                 <p className="text-[9px] font-bold text-slate-400 uppercase">{t.method}</p>
                              </div>
                           </div>
                        </td>
                        <td className="px-6 py-4 text-center">
                           <span className={`text-[8px] font-black px-2 py-0.5 rounded-md uppercase ${t.category === 'CREDIT' ? 'bg-emerald-100 text-emerald-700' : 'bg-blue-100 text-blue-700'}`}>
                              {t.category === 'CREDIT' ? 'Inflow' : 'Outflow'}
                           </span>
                        </td>
                        <td className="px-6 py-4">
                           <p className="text-[11px] font-bold text-[var(--slate-600)]">{t.sender}</p>
                           <p className="text-[9px] font-medium text-slate-400 uppercase">Node ID: {t.device_id?.slice(-4)}</p>
                        </td>
                        <td className="px-6 py-4">
                           <p className="text-[12px] font-black text-[var(--core-navy)]">৳{t.amount}</p>
                           {t.fee && <p className="text-[9px] font-bold text-slate-400">Fee: {t.fee}</p>}
                        </td>
                        <td className="px-6 py-4">
                           <div className="flex items-center gap-1.5">
                              {t.status === 'SUCCESS' ? <CheckCircle2 size={12} className="text-[var(--success)]" /> : t.status === 'FAILED' ? <XCircle size={12} className="text-[var(--error)]" /> : <Clock size={12} className="text-[var(--warning)]" />}
                              <span className={`text-[9px] font-black uppercase ${t.status === 'SUCCESS' ? 'text-[var(--success)]' : t.status === 'FAILED' ? 'text-[var(--error)]' : 'text-[var(--warning)]'}`}>
                                 {t.status}
                              </span>
                           </div>
                        </td>
                        <td className="px-6 py-4 text-right">
                           <p className="text-[10px] font-bold text-[var(--slate-600)]">{new Date(t.timestamp * 1000).toLocaleDateString()}</p>
                           <p className="text-[9px] font-medium text-slate-400 capitalize">{new Date(t.timestamp * 1000).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}</p>
                        </td>
                      </tr>
                    ))
                  )}
               </tbody>
            </table>
         </div>
         
         <div className="p-4 bg-slate-50/50 border-t border-[var(--border-subtle)] flex justify-between items-center">
            <p className="label-micro text-slate-400">Displaying {filtered.length} Entries</p>
            <button className="flex items-center gap-2 text-[9px] font-black text-[var(--slate-600)] hover:text-[var(--core-navy)] uppercase transition-colors">
               <Download size={12} />
               Export CSV
            </button>
         </div>
      </div>

    </div>
  );
};

export default Transactions;