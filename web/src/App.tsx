import { useCallback, useEffect, useState } from 'react';
import { ApiError, api } from './api.ts';
import { FailuresPage, LlmCostPage, OfficersPage, OverviewPage } from './AdminPages.tsx';
import { SignInPage, SignUpPage, WaitingPage } from './AuthPages.tsx';
import { CasePage } from './CasePage.tsx';
import { CasesPage } from './CasesPage.tsx';
import { DocumentsPage } from './DocumentsPage.tsx';
import { banksToMap } from './format.ts';
import { FreezesPage } from './FreezesPage.tsx';
import { LivePage } from './LivePage.tsx';
import { NoticesPage } from './NoticesPage.tsx';
import { Redirect, navigate, useHashPath } from './router.tsx';
import { Shell } from './Shell.tsx';
import type { Bank, User } from './types.ts';
import { ErrorNote, Loading } from './ui.tsx';
import { usePolled } from './usePolled.ts';

type AuthState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; user: User | null };

function homeRoute(user: User): string {
  return user.role === 'ADMIN' ? '/admin' : '/cases';
}

export function App() {
  const path = useHashPath();
  const [auth, setAuth] = useState<AuthState>({ status: 'loading' });
  const banksPoll = usePolled(() => api.banks(), []);

  const loadMe = useCallback(async () => {
    try {
      const result = await api.me();
      setAuth({ status: 'ready', user: result.user });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        setAuth({ status: 'ready', user: null });
      } else {
        const message = error instanceof Error ? error.message : 'Could not load your session.';
        setAuth((prev) => (prev.status === 'ready' && prev.user ? prev : { status: 'error', message }));
      }
    }
  }, []);

  useEffect(() => {
    void loadMe();
  }, [loadMe]);

  const handleSignOut = useCallback(async () => {
    try {
      await api.signout();
    } catch {
      // The page forgets the session either way; the cookie expires on its own.
    }
    setAuth({ status: 'ready', user: null });
    navigate('/signin');
  }, []);

  const refreshMe = useCallback(() => {
    void loadMe();
  }, [loadMe]);

  const banks: Bank[] = banksPoll.data ?? [];
  const bankMap = banksToMap(banks);

  if (auth.status === 'loading') {
    return (
      <div className="boot">
        <Loading label="Loading Golden Hour…" />
      </div>
    );
  }
  if (auth.status === 'error') {
    return (
      <div className="boot">
        <ErrorNote
          message={auth.message}
          onRetry={() => {
            setAuth({ status: 'loading' });
            void loadMe();
          }}
        />
      </div>
    );
  }

  const { user } = auth;
  if (!user) {
    if (path === '/signup') {
      return <SignUpPage banks={banks} banksError={banksPoll.error} onRetryBanks={banksPoll.reload} />;
    }
    return (
      <SignInPage
        onSignedIn={(signedIn) => {
          setAuth({ status: 'ready', user: signedIn });
          navigate(homeRoute(signedIn));
        }}
      />
    );
  }

  if (user.status !== 'APPROVED') {
    return <WaitingPage user={user} onSignOut={() => void handleSignOut()} onRefresh={refreshMe} />;
  }

  return (
    <Shell user={user} path={path} onSignOut={() => void handleSignOut()}>
      <Routes user={user} path={path} banks={bankMap} />
    </Shell>
  );
}

function Routes({ user, path, banks }: { user: User; path: string; banks: Record<string, string> }) {
  const home = homeRoute(user);
  if (path === '/' || path === '' || path === '/signin' || path === '/signup') return <Redirect to={home} />;

  if (path === '/cases') return <CasesPage banks={banks} />;
  const caseMatch = /^\/cases\/([^/]+)$/.exec(path);
  if (caseMatch) {
    return <CasePage caseId={decodeURIComponent(caseMatch[1])} banks={banks} backTo="/cases" />;
  }

  if (user.role === 'OFFICER') {
    if (path === '/freezes') return <FreezesPage banks={banks} />;
    if (path === '/notices') return <NoticesPage />;
    if (path === '/documents') return <DocumentsPage banks={banks} />;
    return <Redirect to={home} />;
  }

  if (path === '/admin') return <OverviewPage />;
  if (path === '/admin/live') return <LivePage banks={banks} />;
  if (path === '/admin/officers') return <OfficersPage />;
  if (path === '/admin/failures') return <FailuresPage />;
  if (path === '/admin/llm') return <LlmCostPage />;
  return <Redirect to={home} />;
}
