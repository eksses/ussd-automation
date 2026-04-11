import { create } from 'zustand'

const useStore = create((set) => ({
  devices: [],
  logs: [],
  payments: [],
  methods: [],
  scripts: [],
  isConnected: false,
  
  setDevices: (devices) => set({ devices }),
  addLog: (log) => set((state) => ({ logs: [log, ...state.logs].slice(0, 100) })),
  setPayments: (payments) => set({ payments }),
  setMethods: (methods) => set({ methods }),
  setScripts: (scripts) => set({ scripts }),
  setConnected: (isConnected) => set({ isConnected })
}))

export default useStore
