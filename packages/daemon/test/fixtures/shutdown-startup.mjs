// Consumer-test assembly seam only. startServer, shutdown, scheduler, recorder,
// lifecycle store, migration and queue code are the compiled production modules.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const root = process.env.S15_SOURCE_ROOT;
const load = rel => import(pathToFileURL(`${root}/packages/daemon/dist/${rel}.js`));
const { Hono } = createRequire(`${root}/packages/daemon/package.json`)('hono');
export async function createDaemon({ dbPath }) {
  const { createDb } = await load('db/connection');
  const { migrate } = await load('db/migrate');
  const { ALL_MIGRATIONS } = await load('db/all-migrations');
  const { SqliteDaemonLifecycle } = await load('adapters/sqlite-daemon-lifecycle');
  const { composeQueueRepository } = await load('adapters/sqlite-queue-ports');
  const { EventBus } = await load('domain/event-bus');
  const { SqliteRigEventLog } = await load('adapters/sqlite-rig-event-log');
  const { WatchdogScheduler } = await load('domain/watchdog-scheduler');
  const { SlowOpRecorder } = await load('domain/slow-op-recorder');
  const { SlowOpWorkerSink } = await load('adapters/slow-op-worker-sink');
  const { nodeMonotonicClock } = await load('adapters/node-monotonic-clock');
  const { systemClock } = await load('adapters/system-clock');
  const db = createDb(dbPath); migrate(db, ALL_MIGRATIONS);
  const store = new SqliteDaemonLifecycle(db);
  const epoch = `fixture-${process.pid}`; store.recordBoot(epoch, new Date().toISOString());
  const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  if (!queue.getById('private-pending')) await queue.create({ qitemId: 'private-pending',
    sourceSession: 'owner@fixture', destinationSession: 'analyst@fixture', body: 'durable uncompleted work', priority: 'routine' });
  const mode = process.env.S15_CASE;
  const scheduler = new WatchdogScheduler({ tickIntervalMs: 60000, clock: systemClock,
    jobsRepo: { listActive: () => [{ jobId: 'private-job', lastEvaluationAt: null }] },
    policyEngine: { evaluate: () => mode === 'watchdog-pending' ? new Promise(() => {}) : Promise.resolve() },
  });
  scheduler.start(); if (mode === 'watchdog-pending') void scheduler.runTickNow();
  let recorder;
  if (mode === 'recorder-timeout') recorder = { close: () => new Promise(() => {}) };
  else {
    const logPath = `${process.env.OPENRIG_HOME}/measurements-${process.pid}.jsonl`;
    if (mode === 'recorder-failure') fs.mkdirSync(logPath); // real Worker write fails
    recorder = new SlowOpRecorder({ sink: new SlowOpWorkerSink({ logPath }), clock: nodeMonotonicClock, wallClock: systemClock }); recorder.recordMeasurement('shutdown.consumer', 300);
  }
  const app = new Hono(); app.get('/healthz', c => c.json({ status: 'ok' }));
  return { app, db,
    contextMonitor: { start() {} }, eventLoopMonitor: { stop() {} },
    deps: {
      rigRepo: { db }, settingsStore: { resolveOne: () => ({ value: false }) },
      psProjectionService: { setPeriodicSnapshotState() {} },
      watchdogScheduler: scheduler, slowOpRecorder: recorder,
      healthDiagnosis: { start() {}, stop: async () => { if (mode === 'health-rejection') throw new Error('private health stop rejection'); } },
      daemonLifecycleStore: store, daemonBootEpoch: epoch,
    },
  };
}
