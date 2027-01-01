import { useEffect, useState, type ReactNode } from 'react';

function currentPath(): string {
  const raw = window.location.hash.replace(/^#/, '');
  return raw === '' ? '/' : raw;
}

export function navigate(path: string): void {
  if (window.location.hash !== `#${path}`) window.location.hash = path;
}

export function useHashPath(): string {
  const [path, setPath] = useState(currentPath);
  useEffect(() => {
    const onChange = () => setPath(currentPath());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return path;
}

export function Link({
  to,
  children,
  className,
  ariaCurrent,
}: {
  to: string;
  children: ReactNode;
  className?: string;
  ariaCurrent?: 'page' | undefined;
}) {
  return (
    <a href={`#${to}`} className={className} aria-current={ariaCurrent}>
      {children}
    </a>
  );
}

export function Redirect({ to }: { to: string }) {
  useEffect(() => {
    navigate(to);
  }, [to]);
  return null;
}
