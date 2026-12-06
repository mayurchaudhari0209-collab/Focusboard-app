'use strict';

const { TaskStore } = require('./src/store');
const { createServer } = require('./src/server');

const port = Number(process.env.PORT) || 8000;
// Optional persistence. On ECS Fargate the container disk is ephemeral,
// so leave DATA_FILE unset unless you mount a volume (e.g. EFS).
const store = new TaskStore({ file: process.env.DATA_FILE || null });
const server = createServer(store);

server.listen(port, '0.0.0.0', () => {
  console.log(`FocusBoard running on http://0.0.0.0:${port}`);
});

// Graceful shutdown: ECS sends SIGTERM before stopping a task.
function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
