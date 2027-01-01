import { Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth';
import { ThemeProvider } from './theme';
import { LogoMark } from './components/ui';
import { ToastProvider } from './components/Toast';
import Layout from './components/Layout';
import LoginPage from './pages/LoginPage';
import OverviewPage from './pages/OverviewPage';
import ModelsPage from './pages/ModelsPage';
import ProvidersPage from './pages/ProvidersPage';
import KeysPage from './pages/KeysPage';
import LogsPage from './pages/LogsPage';

function SplashScreen() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4">
      <div className="relative">
        <div className="absolute inset-0 -z-10 rounded-full bg-violet-500/30 blur-2xl" />
        <LogoMark className="h-14 w-14" />
      </div>
      <div className="text-center">
        <div className="text-[15px] font-semibold tracking-tight text-slate-100">
          Prism <span className="font-normal text-slate-500">Gateway</span>
        </div>
        <div className="mt-1 text-xs text-slate-500">正在加载控制台…</div>
      </div>
    </div>
  );
}

function AppRoutes() {
  const { admin, loading } = useAuth();

  if (loading) return <SplashScreen />;
  if (!admin) return <LoginPage />;

  return (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<OverviewPage />} />
        <Route path="/models" element={<ModelsPage />} />
        <Route path="/providers" element={<ProvidersPage />} />
        <Route path="/keys" element={<KeysPage />} />
        <Route path="/logs" element={<LogsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <AuthProvider>
          <AppRoutes />
        </AuthProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
