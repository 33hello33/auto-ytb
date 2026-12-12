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

const app = express();
app.use(helmet());
const loopbackOrigin = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
app.use(cors({
  origin(origin, callback) {
    if (!origin || origin === config.frontendUrl || loopbackOrigin.test(origin)) return callback(null, true);
    callback(new Error('Origin not allowed by CORS'));
  },
  credentials: true
}));
app.use(express.json({ limit: '2mb' }));
app.use(router);
app.use((error, _req, res, _next) => {
  console.error('Unhandled API request error:', error);
  res.status(500).json({ error: 'Internal server error' });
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
