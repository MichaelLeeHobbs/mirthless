import { Navigate, Outlet } from 'react-router';
import CircularProgress from '@mui/material/CircularProgress';
import Box from '@mui/material/Box';
import type { ReactNode } from 'react';
import { useAuthStore } from '../../stores/auth.store.js';

export function ProtectedRoute(): ReactNode {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const userId = useAuthStore((state) => state.user?.id);
  const isLoading = useAuthStore((state) => state.isLoading);

  if (isLoading) {
    return (
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100vh',
        }}
      >
        <CircularProgress />
      </Box>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }

  // Keyed: a refresh can find that another tab signed in as someone else, and
  // the open page still shows what the user before could read.
  return <Outlet key={userId} />;
}
