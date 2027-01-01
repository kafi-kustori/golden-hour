import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api } from './api.ts';
import { Link } from './router.tsx';
import type { Bank, User } from './types.ts';

function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <main className="auth-page">
      <div className="auth-brand">
        <span className="brand-name">Golden Hour</span>
        <span className="brand-sub">Following stolen money across banks.</span>
      </div>
      {children}
    </main>
  );
}

export function SignInPage({ onSignedIn }: { onSignedIn: (user: User) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.signin(email, password);
      onSignedIn(result.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthFrame>
      <section className="auth-panel" aria-labelledby="signin-heading">
        <h1 id="signin-heading">Sign in</h1>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <form onSubmit={submit}>
          <div className="field">
            <label htmlFor="signin-email">Email</label>
            <input
              id="signin-email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="signin-password">Password</label>
            <input
              id="signin-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </div>
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <p className="auth-switch">
          New bank officer? <Link to="/signup">Request an account</Link>.
        </p>
      </section>
    </AuthFrame>
  );
}

export function SignUpPage({
  banks,
  banksError,
  onRetryBanks,
}: {
  banks: Bank[];
  banksError: string | null;
  onRetryBanks: () => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [bank, setBank] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [submittedEmail, setSubmittedEmail] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.signup({ name, email, password, bank });
      setSubmittedEmail(result.user.email);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthFrame>
      <section className="auth-panel" aria-labelledby="signup-heading">
        {submittedEmail ? (
          <>
            <h1 id="signup-heading">Request received</h1>
            <p>
              The account for <strong>{submittedEmail}</strong> has been created and is waiting for an administrator to
              approve it. You can sign in once it is approved.
            </p>
            <p className="auth-switch">
              <Link to="/signin">Go to sign in</Link>
            </p>
          </>
        ) : (
          <>
            <h1 id="signup-heading">Request an officer account</h1>
            <p className="auth-lead">Accounts are reviewed by an administrator before they can open cases.</p>
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            {banksError && (
              <p className="form-error" role="alert">
                Could not load the bank list: {banksError}{' '}
                <button type="button" className="btn btn-quiet" onClick={onRetryBanks}>
                  Try again
                </button>
              </p>
            )}
            <form onSubmit={submit}>
              <div className="field">
                <label htmlFor="signup-name">Full name</label>
                <input
                  id="signup-name"
                  type="text"
                  autoComplete="name"
                  required
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="signup-email">Work email</label>
                <input
                  id="signup-email"
                  type="email"
                  autoComplete="email"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="signup-password">Password</label>
                <input
                  id="signup-password"
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={8}
                  aria-describedby="signup-password-hint"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <p className="hint" id="signup-password-hint">
                  At least 8 characters.
                </p>
              </div>
              <div className="field">
                <label htmlFor="signup-bank">Bank</label>
                <select id="signup-bank" required value={bank} onChange={(event) => setBank(event.target.value)}>
                  <option value="">Select your bank</option>
                  {banks.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </div>
              <button type="submit" className="btn btn-primary btn-block" disabled={busy || banks.length === 0}>
                {busy ? 'Submitting…' : 'Request account'}
              </button>
            </form>
            <p className="auth-switch">
              Already have an account? <Link to="/signin">Sign in</Link>.
            </p>
          </>
        )}
      </section>
    </AuthFrame>
  );
}

export function WaitingPage({
  user,
  onSignOut,
  onRefresh,
}: {
  user: User;
  onSignOut: () => void;
  onRefresh: () => void;
}) {
  const pending = user.status === 'PENDING';

  useEffect(() => {
    const id = window.setInterval(onRefresh, 10_000);
    return () => window.clearInterval(id);
  }, [onRefresh]);

  return (
    <main className="auth-page">
      <div className="auth-brand">
        <span className="brand-name">Golden Hour</span>
        <span className="brand-sub">Following stolen money across banks.</span>
      </div>
      <section className={`auth-panel status-panel status-${pending ? 'pending' : 'suspended'}`} aria-labelledby="waiting-heading">
        <h1 id="waiting-heading">{pending ? 'Waiting for approval' : 'Account suspended'}</h1>
        <p role="status">
          {pending
            ? 'Your officer account has been created and is waiting for an administrator to approve it. You will get access as soon as it is approved.'
            : 'Your officer account has been suspended by an administrator. Contact your administrator if you think this is a mistake.'}
        </p>
        <dl className="who-details">
          <div>
            <dt>Name</dt>
            <dd>{user.name}</dd>
          </div>
          <div>
            <dt>Email</dt>
            <dd>{user.email}</dd>
          </div>
          <div>
            <dt>Bank</dt>
            <dd>{user.bankName ?? user.bank ?? '—'}</dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>{user.status}</dd>
          </div>
        </dl>
        <div className="button-row">
          <button type="button" className="btn btn-primary" onClick={onRefresh}>
            Check status
          </button>
          <button type="button" className="btn" onClick={onSignOut}>
            Sign out
          </button>
        </div>
      </section>
    </main>
  );
}
