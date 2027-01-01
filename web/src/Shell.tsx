import type { ReactNode } from 'react';
import { Link } from './router.tsx';
import type { User } from './types.ts';

interface NavItem {
  to: string;
  label: string;
  active: (path: string) => boolean;
}

function navItems(user: User): NavItem[] {
  if (user.role === 'ADMIN') {
    return [
      { to: '/admin', label: 'Overview', active: (path) => path === '/admin' || path === '/' },
      { to: '/admin/live', label: 'Live', active: (path) => path === '/admin/live' },
      { to: '/cases', label: 'Cases', active: (path) => path === '/cases' || path.startsWith('/cases/') },
      { to: '/admin/officers', label: 'Banks and officers', active: (path) => path === '/admin/officers' },
      { to: '/admin/failures', label: 'Failures', active: (path) => path === '/admin/failures' },
      { to: '/admin/llm', label: 'LLM cost', active: (path) => path === '/admin/llm' },
    ];
  }
  return [
    { to: '/cases', label: 'Cases', active: (path) => path === '/cases' || path.startsWith('/cases/') },
    { to: '/freezes', label: 'Freezes', active: (path) => path === '/freezes' },
    { to: '/notices', label: 'Notices', active: (path) => path === '/notices' },
    { to: '/documents', label: 'Documents', active: (path) => path === '/documents' },
  ];
}

export function Shell({
  user,
  path,
  onSignOut,
  children,
}: {
  user: User;
  path: string;
  onSignOut: () => void;
  children: ReactNode;
}) {
  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to={user.role === 'ADMIN' ? '/admin' : '/cases'} className="brand">
            Golden Hour
          </Link>
          <nav className="nav" aria-label="Main">
            {navItems(user).map((item) => (
              <Link
                key={item.to}
                to={item.to}
                className="nav-link"
                ariaCurrent={item.active(path) ? 'page' : undefined}
              >
                {item.label}
              </Link>
            ))}
          </nav>
          <div className="who">
            <span className="who-name">{user.name}</span>
            <span className="who-org">{user.role === 'ADMIN' ? 'Administrator' : (user.bankName ?? user.bank)}</span>
            <button type="button" className="btn btn-quiet" onClick={onSignOut}>
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="content" id="main">
        {children}
      </main>
    </div>
  );
}
