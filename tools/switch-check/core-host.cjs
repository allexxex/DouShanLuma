// The packaged Core runs on a private thread with its own temporary data directory.
// The same normal shutdown handler used by the CLI releases HTTP, IPC and SQLite.
const { parentPort, isMainThread } = require('node:worker_threads');
if (isMainThread || process.env.DSL_SWITCH_CHECK !== '1' || !process.env.DSL_HOME) {
  throw Error('This module is only available inside the isolated test');
}
parentPort.once('message', (value) => {
  if (value === 'finish') process.emit('SIGTERM', 'SIGTERM');
  parentPort.close();
});
if (process.env.DSL_SWITCH_BUNDLED === '1') require('../dist/server.cjs');
else require('./server.cjs');
