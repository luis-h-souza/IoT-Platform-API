import { env } from './config/env.js';
import app from './app.js';

const PORT = env.PORT;

if (!process.env.VERCEL) {
  const server = app.listen(PORT, () => {
    console.log(`IoT Platform API running on port ${PORT}`);
  });

  const shutdown = (signal) => {
    console.log(`${signal} received, closing server...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export default app;
