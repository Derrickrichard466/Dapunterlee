import pino from 'pino';
import fs from 'fs';
import { config } from '../config/env.js';

if (!fs.existsSync(config.dirs.logs)) {
  fs.mkdirSync(config.dirs.logs, { recursive: true });
}

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  timestamp: pino.stdTimeFunctions.isoTime,
  transport: {
    targets: [
      { target: 'pino/file', options: { destination: `${config.dirs.logs}/app.log`, mkdir: true } },
      { target: 'pino/file', options: { destination: 1 } },
    ],
  },
});
