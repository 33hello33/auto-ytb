import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { config } from './config.js';
import { router } from './routes.js';
import { startScheduler } from './scheduler.js';

const app = express();
app.use(helmet());
app.use(cors({ origin: config.frontendUrl, credentials: true }));
app.use(express.json({ limit: '2mb' }));
app.use(router);
app.use((error, _req, res, _next) => {
  console.error('Unhandled API request error');
  res.status(500).json({ error: 'Internal server error' });
});

app.listen(config.port, () => {
  console.log(`Backend listening on port ${config.port}`);
  if (config.schedulerEnabled) startScheduler();
});
