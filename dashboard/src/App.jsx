import { useEffect } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { useStore } from './store/useStore';
import { Login } from './components/Login';
import { Shell } from './components/layout/Shell';
import { Home } from './components/Home';
import { Phones } from './components/Phones';
import { Payments } from './components/Payments';
import { Run } from './components/Run';
import { Setup } from './components/Setup';
import { SmsBox } from './components/SmsBox';
import { Logs } from './components/Logs';
import { ToastContainer } from './components/common/ToastContainer';

export default function App() {
  const token = useStore((s) => s.token);
  const startRealtime = useStore((s) => s.startRealtime);
  const stopRealtime = useStore((s) => s.stopRealtime);
  const logout = useStore((s) => s.logout);

  useEffect(() => {
    const onUnauthorized = () => logout();
    window.addEventListener('epa:unauthorized', onUnauthorized);
    return () => window.removeEventListener('epa:unauthorized', onUnauthorized);
  }, [logout]);

  useEffect(() => {
    if (token) startRealtime();
    else stopRealtime();
    return () => stopRealtime();
  }, [token, startRealtime, stopRealtime]);

  return (
    <BrowserRouter>
      <ToastContainer />
      {!token ? (
        <Login />
      ) : (
        <Shell>
          <Routes>
            <Route path="/" element={<Home />} />
            <Route path="/devices" element={<Phones />} />
            <Route path="/sms" element={<SmsBox />} />
            <Route path="/payments" element={<Payments />} />
            <Route path="/run" element={<Run />} />
            <Route path="/setup" element={<Setup />} />
            <Route path="/logs" element={<Logs />} />
            {/* Legacy v1/v2 redirects */}
            <Route path="/fleet" element={<Navigate to="/devices" replace />} />
            <Route path="/transactions" element={<Navigate to="/payments" replace />} />
            <Route path="/scripts" element={<Navigate to="/run" replace />} />
            <Route path="/console" element={<Navigate to="/logs" replace />} />
            <Route path="/methods" element={<Navigate to="/setup" replace />} />
            <Route path="/api" element={<Navigate to="/setup" replace />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Shell>
      )}
    </BrowserRouter>
  );
}
