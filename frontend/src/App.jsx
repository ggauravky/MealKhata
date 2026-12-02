import { lazy, Suspense, useEffect } from 'react';
import { Route, Routes } from 'react-router-dom';
import { ProtectedRoute } from './components/auth/ProtectedRoute.jsx';
import { ErrorBoundary } from './components/common/ErrorBoundary.jsx';
import { AppLayout } from './layouts/AppLayout.jsx';
import { DashboardPage } from './pages/DashboardPage.jsx';
import { LoginPage } from './pages/LoginPage.jsx';
import { NotFoundPage } from './pages/NotFoundPage.jsx';
import { LoadingState } from './components/ui/LoadingState.jsx';

const AdminPage = lazy(() => import('./pages/AdminPage.jsx').then((module) => ({ default: module.AdminPage })));
const AdminRoomFeesPage = lazy(() => import('./pages/AdminRoomFeesPage.jsx').then((module) => ({ default: module.AdminRoomFeesPage })));
const CalendarPage = lazy(() => import('./pages/CalendarPage.jsx').then((module) => ({ default: module.CalendarPage })));
const PaymentsPage = lazy(() => import('./pages/PaymentsPage.jsx').then((module) => ({ default: module.PaymentsPage })));
const ReportsPage = lazy(() => import('./pages/ReportsPage.jsx').then((module) => ({ default: module.ReportsPage })));
const RoomFeesPage = lazy(() => import('./pages/RoomFeesPage.jsx').then((module) => ({ default: module.RoomFeesPage })));
const ExpensesPage = lazy(() => import('./pages/ExpensesPage.jsx').then((module) => ({ default: module.ExpensesPage })));
const AdminExpensesPage = lazy(() => import('./pages/AdminExpensesPage.jsx').then((module) => ({ default: module.AdminExpensesPage })));
const MyStayPage = lazy(() => import('./pages/MyStayPage.jsx').then((module) => ({ default: module.MyStayPage })));
const AdminStaysPage = lazy(() => import('./pages/AdminStaysPage.jsx').then((module) => ({ default: module.AdminStaysPage })));
const AdminSettingsPage = lazy(() => import('./pages/AdminSettingsPage.jsx').then((module) => ({ default: module.AdminSettingsPage })));
const AdminMembersPage = lazy(() => import('./pages/AdminMembersPage.jsx').then((module) => ({ default: module.AdminMembersPage })));

/**
 * Download every page's code while the browser is idle after the first render, so later
 * navigation shows the page immediately instead of a "Loading page" spinner.
 */
const PAGE_MODULES = [
  () => import('./pages/AdminPage.jsx'),
  () => import('./pages/AdminRoomFeesPage.jsx'),
  () => import('./pages/CalendarPage.jsx'),
  () => import('./pages/PaymentsPage.jsx'),
  () => import('./pages/ReportsPage.jsx'),
  () => import('./pages/RoomFeesPage.jsx'),
  () => import('./pages/ExpensesPage.jsx'),
  () => import('./pages/AdminExpensesPage.jsx'),
  () => import('./pages/MyStayPage.jsx'),
  () => import('./pages/AdminStaysPage.jsx'),
  () => import('./pages/AdminSettingsPage.jsx'),
  () => import('./pages/AdminMembersPage.jsx'),
];

export function preloadPages() {
  const run = () => PAGE_MODULES.forEach((load) => load().catch(() => {}));
  if (typeof window === 'undefined') return;
  if ('requestIdleCallback' in window) window.requestIdleCallback(run, { timeout: 4000 });
  else window.setTimeout(run, 2000);
}

export default function App() {
  useEffect(() => { preloadPages(); }, []);

  return (
    <Suspense fallback={<LoadingState label="Loading page" />}>
      <Routes>
        <Route element={<AppLayout />}>
          <Route index element={<DashboardPage />} />
          <Route path="calendar" element={<CalendarPage />} />
          <Route path="room-fees" element={<RoomFeesPage />} />
          <Route path="expenses" element={<ExpensesPage />} />
          <Route path="reports" element={<ReportsPage />} />
          <Route path="payments" element={<PaymentsPage />} />
          <Route path="my-stay" element={<ErrorBoundary><MyStayPage /></ErrorBoundary>} />
          <Route element={<ProtectedRoute />}>
            <Route path="admin" element={<AdminPage />} />
            <Route path="admin/room-fees" element={<AdminRoomFeesPage />} />
            <Route path="admin/expenses" element={<AdminExpensesPage />} />
            <Route path="admin/stays" element={<AdminStaysPage />} />
            <Route path="admin/members" element={<AdminMembersPage />} />
          </Route>
          <Route element={<ProtectedRoute allowedRoles={['superadmin']} />}>
            <Route path="admin/settings" element={<AdminSettingsPage />} />
          </Route>
        </Route>
        <Route path="login" element={<LoginPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Suspense>
  );
}
