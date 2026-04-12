import { create } from 'zustand'

const useStore = create((set) => ({
  devices: [],
  logs: [],
  payments: [],
  methods: [],
  scripts: [],
  credentials: null,
  isConnected: false,
  isSyncing: false,
  
  setDevices: (devices) => set({ devices }),
  addLog: (log) => set((state) => ({ logs: [log, ...state.logs].slice(0, 100) })),
  setPayments: (payments) => set({ payments }),
  setMethods: (methods) => set({ methods }),
  setScripts: (scripts) => set({ scripts }),
  setCredentials: (credentials) => set({ credentials }),
  setConnected: (isConnected) => set({ isConnected }),
  setSyncing: (isSyncing) => set({ isSyncing })
}))

export default useStore
