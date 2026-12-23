import cluster from 'cluster';
import { Server } from 'http';
import { apiProcessCount, runPrimary, SHUTDOWN_MESSAGE } from './lib/apiCluster';

// ADR 0054 (T-248): with API_PROCESSES above 1 this process only forks and watches the API processes.
// ts-node-dev (`npm run dev`) compiles each file through its parent process, which a forked process cannot reach,
// so dev runs one process; the compiled build (`npm start`, production) runs API_PROCESSES.
const processes = process.env.TS_NODE_DEV ? 1 : apiProcessCount();
if (processes > 1 && cluster.isPrimary) runPrimary(processes);
else void startApi();

async function startApi() {
  // Loaded here so the primary never builds the app or a database pool.
  const { default: app } = await import('./app');
  const { default: config } = await import('./config');
  const { prisma } = await import('./lib/prisma');
  const { initSentry, reportError, flushSentry } = await import('./lib/sentry');
  initSentry('api');
  let server: Server | undefined;
  let closing = false;

  const shutdown = (why: string, code: number) => {
    if (closing) return;
    closing = true;
    console.log(`🛑 ${why}, shutting down gracefully...`);
    const done = async () => {
      await flushSentry();
      await prisma.$disconnect();
      console.log('👋 Server closed');
      process.exit(code);
    };
    if (server) server.close(() => void done());
    else void done();
  };

  process.on('unhandledRejection', (err) => {
    console.log(`😈 Unhandled Rejection detected, shutting down...`, err);
    reportError(err);
    shutdown('Unhandled rejection', 1);
  });
  process.on('uncaughtException', async (err) => {
    console.log(`😈 Uncaught Exception detected, shutting down...`, err);
    reportError(err);
    await flushSentry();
    await prisma.$disconnect();
    process.exit(1);
  });
  // SIGTERM from Docker or the platform, SIGINT from Ctrl+C, and the primary's message (signals do not reach a
  // forked process on Windows).
  process.on('SIGTERM', () => shutdown('SIGTERM received', 0));
  process.on('SIGINT', () => shutdown('SIGINT received', 0));
  process.on('message', (m) => {
    if (m === SHUTDOWN_MESSAGE) shutdown('Stop asked by the primary', 0);
  });

  try {
    // Prisma connects automatically on first query, but we can explicitly connect
    await prisma.$connect();
    console.log('🗃️  Database connected successfully');
    server = app.listen(config.port, () => {
      console.log(`🚀 Server is listening on port ${config.port}${cluster.isWorker ? ` (process ${process.pid})` : ''}`);
    });
  } catch (err) {
    console.error('❌ Failed to start server:', err);
    await prisma.$disconnect();
    process.exit(1);
  }
}
