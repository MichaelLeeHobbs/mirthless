import { lazy, Suspense, type ComponentType, type ReactNode } from 'react';
import { createBrowserRouter, Navigate, RouterProvider } from 'react-router';
import { ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import { IDENTITY_CHECKED_PATH, SIGNED_IN_PATH } from '@galvanigraph/core-models';
import { QueryProvider } from './providers/QueryProvider.js';
import { darkTheme, lightTheme } from './styles/theme.js';
import { useUiStore } from './stores/ui.store.js';
import { ErrorBoundary } from './components/common/ErrorBoundary.js';
import { NotificationSnackbar } from './components/common/NotificationSnackbar.js';
import { RouteFallback } from './components/layout/RouteFallback.js';
import { AppLayout } from './components/layout/AppLayout.js';
import { ProtectedRoute } from './components/layout/ProtectedRoute.js';
import { RequirePermission } from './components/layout/RequirePermission.js';
import { PERMISSION } from './lib/permissions.js';

// A chunk per page keeps Monaco out of the initial bundle. Pages use named
// exports, so map each to a default for React.lazy.
function page<T extends Record<string, ComponentType>>(
  loader: () => Promise<T>,
  name: keyof T,
): ReturnType<typeof lazy> {
  return lazy(async () => {
    const mod = await loader();
    return { default: mod[name] };
  });
}

const LoginPage = page(() => import('./pages/LoginPage.js'), 'LoginPage');
const SignedInPage = page(() => import('./pages/SignedInPage.js'), 'SignedInPage');
const IdentityCheckedPage = page(() => import('./pages/IdentityCheckedPage.js'), 'IdentityCheckedPage');
const DashboardPage = page(() => import('./pages/DashboardPage.js'), 'DashboardPage');
const ChannelEditorPage = page(() => import('./pages/ChannelEditorPage.js'), 'ChannelEditorPage');
const MessageBrowserPage = page(() => import('./pages/MessageBrowserPage.js'), 'MessageBrowserPage');
const CodeTemplatePage = page(() => import('./pages/CodeTemplatePage.js'), 'CodeTemplatePage');
const GlobalScriptsPage = page(() => import('./pages/GlobalScriptsPage.js'), 'GlobalScriptsPage');
const AlertsPage = page(() => import('./pages/AlertsPage.js'), 'AlertsPage');
const AlertEditorPage = page(() => import('./pages/AlertEditorPage.js'), 'AlertEditorPage');
const EventsPage = page(() => import('./pages/EventsPage.js'), 'EventsPage');
const SettingsPage = page(() => import('./pages/SettingsPage.js'), 'SettingsPage');
const UsersPage = page(() => import('./pages/UsersPage.js'), 'UsersPage');
const RolesPage = page(() => import('./pages/RolesPage.js'), 'RolesPage');
const ApiKeysPage = page(() => import('./pages/ApiKeysPage.js'), 'ApiKeysPage');
const RoleEditorPage = page(() => import('./pages/RoleEditorPage.js'), 'RoleEditorPage');
const TagsPage = page(() => import('./pages/TagsPage.js'), 'TagsPage');
const ResourcesPage = page(() => import('./pages/ResourcesPage.js'), 'ResourcesPage');
const CollectionsPage = page(() => import('./pages/CollectionsPage.js'), 'CollectionsPage');
const CollectionRecordsPage = page(() => import('./pages/CollectionRecordsPage.js'), 'CollectionRecordsPage');
const DataSourcesPage = page(() => import('./pages/DataSourcesPage.js'), 'DataSourcesPage');
const GlobalMapPage = page(() => import('./pages/GlobalMapPage.js'), 'GlobalMapPage');
const ConfigMapPage = page(() => import('./pages/ConfigMapPage.js'), 'ConfigMapPage');
const SystemInfoPage = page(() => import('./pages/SystemInfoPage.js'), 'SystemInfoPage');
const MessageGeneratorPage = page(() => import('./pages/MessageGeneratorPage.js'), 'MessageGeneratorPage');
const ExtensionsPage = page(() => import('./pages/ExtensionsPage.js'), 'ExtensionsPage');
const TrafficPage = page(() => import('./pages/TrafficPage.js'), 'TrafficPage');
const CertificatesPage = page(() => import('./pages/CertificatesPage.js'), 'CertificatesPage');

function lazyRoute(element: ReactNode): ReactNode {
  return <Suspense fallback={<RouteFallback />}>{element}</Suspense>;
}

const router = createBrowserRouter([
  {
    path: '/login',
    element: lazyRoute(<LoginPage />),
  },
  {
    path: IDENTITY_CHECKED_PATH,
    element: lazyRoute(<IdentityCheckedPage />),
  },
  {
    path: SIGNED_IN_PATH,
    element: lazyRoute(<SignedInPage />),
  },
  {
    element: <ProtectedRoute />,
    children: [
      {
        element: <AppLayout />,
        children: [
          { index: true, element: lazyRoute(<DashboardPage />) },
          // Kept as a redirect so old bookmarks don't 404.
          { path: 'channels', element: <Navigate to="/" replace /> },
          { path: 'channels/new', element: lazyRoute(<ChannelEditorPage />) },
          { path: 'channels/:id', element: lazyRoute(<ChannelEditorPage />) },
          { path: 'channels/:id/messages', element: lazyRoute(<MessageBrowserPage />) },
          { path: 'messages', element: lazyRoute(<TrafficPage />) },
          { path: 'alerts', element: lazyRoute(<AlertsPage />) },
          {
            // The editor is write-only UI; read-only users see alerts in the list.
            element: <RequirePermission anyOf={[PERMISSION.ALERTS_WRITE]} />,
            children: [
              { path: 'alerts/new', element: lazyRoute(<AlertEditorPage />) },
              { path: 'alerts/:id', element: lazyRoute(<AlertEditorPage />) },
            ],
          },
          { path: 'code-templates', element: lazyRoute(<CodeTemplatePage />) },
          { path: 'global-scripts', element: lazyRoute(<GlobalScriptsPage />) },
          { path: 'resources', element: lazyRoute(<ResourcesPage />) },
          { path: 'collections', element: lazyRoute(<CollectionsPage />) },
          { path: 'collections/:id/records', element: lazyRoute(<CollectionRecordsPage />) },
          { path: 'datasources', element: lazyRoute(<DataSourcesPage />) },
          { path: 'certificates', element: lazyRoute(<CertificatesPage />) },
          { path: 'tags', element: lazyRoute(<TagsPage />) },
          { path: 'global-map', element: lazyRoute(<GlobalMapPage />) },
          { path: 'config-map', element: lazyRoute(<ConfigMapPage />) },
          { path: 'tools/message-generator', element: lazyRoute(<MessageGeneratorPage />) },
          { path: 'extensions', element: lazyRoute(<ExtensionsPage />) },
          // Privileged routes — gated so a viewer cannot reach them by URL.
          {
            element: <RequirePermission anyOf={[PERMISSION.EVENTS_READ]} />,
            children: [{ path: 'events', element: lazyRoute(<EventsPage />) }],
          },
          {
            element: <RequirePermission anyOf={[PERMISSION.SETTINGS_READ, PERMISSION.SETTINGS_WRITE]} />,
            children: [{ path: 'settings', element: lazyRoute(<SettingsPage />) }],
          },
          {
            element: <RequirePermission anyOf={[PERMISSION.SYSTEM_INFO]} />,
            children: [
              { path: 'system', element: lazyRoute(<SystemInfoPage />) },
              { path: 'system/:tab', element: lazyRoute(<SystemInfoPage />) },
            ],
          },
          {
            element: <RequirePermission anyOf={[PERMISSION.USERS_READ]} />,
            children: [{ path: 'users', element: lazyRoute(<UsersPage />) }],
          },
          {
            element: <RequirePermission anyOf={[PERMISSION.ROLES_READ]} />,
            children: [{ path: 'roles', element: lazyRoute(<RolesPage />) }],
          },
          {
            element: <RequirePermission anyOf={[PERMISSION.API_KEYS_READ]} />,
            children: [{ path: 'api-keys', element: lazyRoute(<ApiKeysPage />) }],
          },
          {
            // The editor changes roles; readers see them in the list.
            element: <RequirePermission anyOf={[PERMISSION.ROLES_WRITE]} />,
            children: [
              { path: 'roles/new', element: lazyRoute(<RoleEditorPage />) },
              { path: 'roles/:id', element: lazyRoute(<RoleEditorPage />) },
            ],
          },
        ],
      },
    ],
  },
  {
    path: '*',
    element: <Navigate to="/" replace />,
  },
]);

export function App(): ReactNode {
  const themeMode = useUiStore((state) => state.themeMode);
  const theme = themeMode === 'dark' ? darkTheme : lightTheme;

  return (
    <QueryProvider>
      <ThemeProvider theme={theme}>
        <CssBaseline />
        <ErrorBoundary>
          <RouterProvider router={router} />
        </ErrorBoundary>
        <NotificationSnackbar />
      </ThemeProvider>
    </QueryProvider>
  );
}
