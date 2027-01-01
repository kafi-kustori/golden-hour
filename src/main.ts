import Fastify from 'fastify';

// First deploy: proves the address answers. The platform replaces this with the real wiring.
const app = Fastify();
app.get('/health', async () => ({ status: 'ok' }));
app.post('/events', async () => ({ ok: true }));
await app.listen({ port: Number(process.env.PORT ?? 9000), host: '0.0.0.0' });
