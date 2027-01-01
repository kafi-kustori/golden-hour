// Checks every text and JSON column of the public tables (except users and sessions) for a phone
// number, printing only the table, column and row count, never a number or any row content:
//   npm run check:logs
// It ends with exit code 1 when a column holds a phone number, or when DATABASE_URL is not set.
import { pathToFileURL } from 'node:url';
import { createDb, type Queryable } from '../src/platform/db';
import { PHONE_PATTERN } from '../src/shared/phones';

export interface PhoneColumn {
  table: string;
  column: string;
  rows: number;
}

const TEXT_COLUMNS = `
select c.table_name, c.column_name
from information_schema.columns c
join information_schema.tables t
  on t.table_schema = c.table_schema and t.table_name = c.table_name
where c.table_schema = 'public'
  and t.table_type = 'BASE TABLE'
  and c.table_name not in ('users', 'sessions')
  and c.data_type in ('text', 'character varying', 'json', 'jsonb')
order by c.table_name, c.ordinal_position
`;

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export async function findPhoneColumns(db: Queryable): Promise<PhoneColumn[]> {
  const columns = await db.query<{ table_name: string; column_name: string }>(TEXT_COLUMNS);
  const found: PhoneColumn[] = [];
  for (const { table_name: table, column_name: column } of columns.rows) {
    const result = await db.query<{ rows: number }>(
      `select count(*)::int as rows from ${quoteIdent(table)} where (${quoteIdent(column)}::text ~ $1)`,
      [PHONE_PATTERN],
    );
    const rows = result.rows[0]?.rows ?? 0;
    if (rows > 0) found.push({ table, column, rows });
  }
  return found;
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set; cannot check the database for phone numbers.');
    process.exitCode = 1;
    return;
  }
  const db = createDb(url);
  try {
    const found = await findPhoneColumns(db);
    if (found.length === 0) {
      console.log('No phone numbers found in any checked column.');
      return;
    }
    for (const { table, column, rows } of found) {
      console.log(`${table}.${column}: ${rows} row(s) hold a phone number`);
    }
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
