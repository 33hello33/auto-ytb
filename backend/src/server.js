import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { config } from './config.js';
import { router } from './routes.js';
import { startScheduler } from './scheduler.js';
import { loadSettings } from './settings.js';
import { setLocalUser } from './supabase.js';
import { resolveLocalUser } from './localAuth.js';
import { attachBrowserWebSocket } from './browser.js';

process.on('unhandledRejection', reason => {
  console.error('Unhandled promise rejection:', reason);
});
process.on('uncaughtException', error => {
  console.error('Uncaught exception:', error);
});

function wrapAsyncHandler(handler) {
  if (typeof handler !== 'function' || handler.length === 4) return handler;
  return function wrappedAsyncHandler(req, res, next) {
    try {
      const result = handler(req, res, next);
      if (result && typeof result.then === 'function') result.catch(next);
      return result;
    } catch (error) {
      next(error);
      return undefined;
    }
  };
}

function wrapRouterAsyncHandlers(routerInstance) {
  for (const layer of routerInstance.stack || []) {
    if (!layer.route?.stack) continue;
    for (const routeLayer of layer.route.stack) {
      routeLayer.handle = wrapAsyncHandler(routeLayer.handle);
    }
  }
}

wrapRouterAsyncHandlers(router);

const app = express();
app.use(helmet());
const loopbackOrigin = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
app.use(cors({
  origin(origin, callback) {
    if (!origin || origin === config.frontendUrl || loopbackOrigin.test(origin)) return callback(null, true);
    callback(Object.assign(new Error('Origin not allowed by CORS'), { status: 403 }));
  },
  credentials: true
}));
app.use(express.json({ limit: '2mb' }));
app.use(router);
app.use((error, _req, res, next) => {
  console.error('Unhandled API request error:', error);
  if (res.headersSent) return next(error);
  const status = error?.status || error?.statusCode || 500;
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : error.message });
});

try {
  await loadSettings();
} catch (error) {
  console.warn(`Could not load integration settings from the database: ${error.message}`);
}

if (config.localAuth) {
  try {
    const owner = await resolveLocalUser();
    setLocalUser(owner);
    console.log(`LOCAL_AUTH enabled: requests without a token act as ${owner.email || owner.id}`);
  } catch (error) {
    console.error(`LOCAL_AUTH failed: ${error.message}`);
    process.exit(1);
  }
}

const server = app.listen(config.port, () => {
  console.log(`Backend listening on port ${config.port}`);
  if (config.schedulerEnabled) startScheduler();
});
attachBrowserWebSocket(server);
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${config.port} is already in use. Stop the other backend instance or change PORT in backend/.env.`);
    process.exit(1);
  }
  throw error;
});
