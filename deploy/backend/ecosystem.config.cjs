// PM2 process file for the API. Settings come from the repo-root .env (read by the API itself).
// One instance: the order timers and reminders run inside the API process.
// PM2_APP_NAME (set in .env, passed in by update.sh) names the process, so two backends can share one server.
const { resolve } = require('node:path');

module.exports = {
  apps: [
    {
      name: process.env.PM2_APP_NAME || 'delivez-api',
      cwd: resolve(__dirname, '../../apps/core-api'),
      script: 'dist/main.js',
      instances: 1,
      env: { NODE_ENV: 'production' },
      max_memory_restart: '1G',
      time: true,
    },
  ],
};
