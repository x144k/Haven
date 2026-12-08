'use strict';

/**
 * bcryptjs's hash() and compare() on worker threads.
 *
 * bcryptjs is plain JavaScript, and even its async calls run on the calling
 * thread, in slices of about 100 ms. A cost-12 hash takes about 200 ms, and
 * a login attempt pays one even when the username does not exist, so on the
 * main thread a few attempts at once stalled every socket.
 *
 * The workers run the same bcryptjs, so existing hashes still verify and new
 * ones have the same format. hashSync() is bcryptjs's own and still runs on
 * the calling thread.
 */

const os = require('node:os');
const { Worker, workerData, parentPort } = require('node:worker_threads');
const bcrypt = require('bcryptjs');

const WORKER_DATA = 'haven-bcrypt';

if (workerData === WORKER_DATA) {
  parentPort.on('message', async ({ fn, args }) => {
    try { parentPort.postMessage({ ok: true, result: await bcrypt[fn](...args) }); }
    catch (err) { parentPort.postMessage({ ok: false, error: err.message }); }
  });
}

// One fewer than the cores, from one to four, so the main thread keeps a
// core where there is one to spare.
const POOL_SIZE = Math.max(1, Math.min(4, os.availableParallelism() - 1));
const idle = [];
const queue = [];
let running = 0;

function spawn() {
  const worker = new Worker(__filename, { workerData: WORKER_DATA });
  running++;
  worker.on('message', ({ ok, result, error }) => {
    const job = worker.job;
    worker.job = null;
    worker.unref();
    idle.push(worker);
    if (ok) job.resolve(result);
    else job.reject(new Error(error));
    drain();
  });
  worker.on('error', (err) => {
    worker.job?.reject(err);
    worker.job = null;
  });
  worker.on('exit', () => {
    running--;
    if (idle.includes(worker)) idle.splice(idle.indexOf(worker), 1);
    worker.job?.reject(new Error('The bcrypt worker stopped'));
    drain();
  });
  return worker;
}

function drain() {
  while (queue.length && (idle.length || running < POOL_SIZE)) {
    const worker = idle.pop() || spawn();
    worker.job = queue.shift();
    // Referenced only while it has work, so idle workers never keep the
    // process from exiting.
    worker.ref();
    worker.postMessage({ fn: worker.job.fn, args: worker.job.args });
  }
}

function run(fn, args) {
  return new Promise((resolve, reject) => {
    queue.push({ fn, args, resolve, reject });
    drain();
  });
}

module.exports = {
  hash: (s, salt) => run('hash', [s, salt]),
  compare: (s, hash) => run('compare', [s, hash]),
  hashSync: bcrypt.hashSync,
};
