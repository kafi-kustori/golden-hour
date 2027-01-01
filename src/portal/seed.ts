import type pg from 'pg';
import { hashPassword } from './auth.ts';

export interface SeedAccount {
  email: string;
  password: string;
  role: 'ADMIN' | 'OFFICER';
  bank: string | null;
  name: string;
}

/** Reads the optional bootstrap accounts from the environment. Passwords are never logged. */
export function seedAccountsFromEnv(env: NodeJS.ProcessEnv = process.env): SeedAccount[] {
  const accounts: SeedAccount[] = [];

  const adminEmail = env.ADMIN_EMAIL?.trim();
  if (adminEmail && env.ADMIN_PASSWORD) {
    accounts.push({
      email: adminEmail.toLowerCase(),
      password: env.ADMIN_PASSWORD,
      role: 'ADMIN',
      bank: null,
      name: 'Administrator',
    });
  }

  for (const bank of ['BCB', 'NEON'] as const) {
    const email = env[`${bank}_OFFICER_EMAIL`]?.trim();
    const password = env[`${bank}_OFFICER_PASSWORD`];
    if (email && password) {
      accounts.push({
        email: email.toLowerCase(),
        password,
        role: 'OFFICER',
        bank,
        name: `${bank} Officer`,
      });
    }
  }

  return accounts;
}

/** Creates the admin and approved officers named in the environment when their email is missing. */
export async function seedPortal(db: pg.Pool): Promise<void> {
  for (const account of seedAccountsFromEnv()) {
    const existing = await db.query('select 1 from users where lower(email) = $1', [account.email]);
    if (existing.rowCount && existing.rowCount > 0) continue;

    const passwordHash = await hashPassword(account.password);
    await db.query(
      `insert into users (name, email, password_hash, role, bank, status)
       values ($1, $2, $3, $4, $5, 'APPROVED')
       on conflict (email) do nothing`,
      [account.name, account.email, passwordHash, account.role, account.bank],
    );
  }
}
