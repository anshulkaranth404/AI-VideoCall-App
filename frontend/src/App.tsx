import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AuthProvider } from './auth/AuthContext';
import { AdminPage } from './pages/AdminPage';
import { AgentsPage } from './pages/AgentsPage';
import { JoinPage } from './pages/JoinPage';
import { LandingPage } from './pages/LandingPage';
import { PersonalSettingsPage } from './pages/PersonalSettingsPage';
import { SessionsPage } from './pages/SessionsPage';
import { TeamSettingsPage } from './pages/TeamSettingsPage';
import { ThemeProvider } from './theme/ThemeContext';

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/room/:roomId" element={<JoinPage />} />
      <Route path="/sessions" element={<SessionsPage />} />
      <Route path="/admin" element={<AdminPage />} />
      <Route path="/team" element={<TeamSettingsPage />} />
      <Route path="/agents" element={<AgentsPage />} />
      <Route path="/settings" element={<PersonalSettingsPage />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </AuthProvider>
    </ThemeProvider>
  );
}
export default App;
