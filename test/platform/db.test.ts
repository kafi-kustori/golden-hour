import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EventEmitter } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { createDb } from '../../src/platform/db';
import { createLogger } from '../../src/platform/log';

/** "Signed in" and "ready": all that a PostgreSQL client needs to hear to count as connected. */
const WELCOME = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]);

/** Unlike events.once, this does not listen to 'error' as well, which would hide what is tested here. */
const heard = (emitter: EventEmitter, name: string) => (
  new Promise<void>((resolve) => { emitter.once(name, () => resolve()); })
);

test('the pool has time limits, so a silent database cannot hold a request for ever', () => {
  const { options } = createDb('postgres://user@localhost:5432/db');
  assert.equal(options.max, 10);
  assert.equal(options.connectionTimeoutMillis, 10_000);
  assert.equal(options.query_timeout, 15_000);
  assert.equal(options.keepAlive, true);
});

test('a dropped connection does not end the process, idle or in use', async (t) => {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.once('data', () => socket.write(WELCOME));
  });
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await heard(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const lines: string[] = [];
  const db = createDb(`postgres://user@127.0.0.1:${port}/db`, createLogger((line) => lines.push(line)));

  const idle = await db.connect();
  idle.release();
  sockets[0].destroy();
  await heard(db, 'remove');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).level, 'error');

  const inUse = await db.connect();
  sockets[1].destroy();
  await heard(inUse, 'end');
  await assert.rejects(inUse.query('select 1'));
  inUse.release(true);
  assert.equal(db.totalCount, 0);
});
