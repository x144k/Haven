// Backup download (GET /api/admin/backup) and restore (POST /api/admin/restore),
// admin only. A restore is staged on disk, then swapped in while the server
// exits, so the process supervisor starts Haven again on the restored data.
// `late` holds values server.js creates after this file is loaded (the
// socket server, bot audio); they are read from it when a request needs them.

const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { DATA_DIR, DB_PATH, UPLOADS_DIR } = require('../paths');
const { verifyToken, authLimiter } = require('../auth');
const express = require('express');
const { checkAdminReauth, issueTicket, takeTicket } = require('../adminReauth');
const { extractFullBackup } = require('../backupExtract');
const storage = require('../storage');
const { auditHttp } = require('../httpAudit');

module.exports = function registerBackup(deps) {
  const { app, verifyAdminFromDb, late } = deps;
  // ── Admin: Server backup download (admin only) ──
  // Configurable per-section via ?include=channels,users,settings,messages,files
  // Backwards-compat: ?mode=structure → channels,users,settings ;
  //                   ?mode=full      → channels,users,settings,messages,files
  // Token may be passed via ?token=... so the browser can trigger a normal download.
  const ALL_BACKUP_SECTIONS = ['channels', 'users', 'settings', 'messages', 'dms', 'files'];

  // Resolve the requested sections into a concrete backup plan (sync, no IO).
  function backupPlan(includeRaw) {
    let include = Array.isArray(includeRaw)
      ? includeRaw.map(s => String(s).trim().toLowerCase()).filter(s => ALL_BACKUP_SECTIONS.includes(s))
      : ALL_BACKUP_SECTIONS.slice();
    if (!include.length) include = ALL_BACKUP_SECTIONS.slice();
    const has = (s) => include.includes(s);
    const mode = (has('messages') && has('files')) ? 'full' : 'partial';
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const filename = `haven-backup-${mode === 'full' ? 'full' : include.join('-')}-${ts}.zip`;
    return { include, has, mode, filename };
  }

  // Build a backup zip and pipe it into `destStream` (a file write stream OR the
  // HTTP response). Resolves when the archive has been fully written.
  //
  // Everything is streamed via `archiver` rather than built in memory. The old
  // adm-zip path called `zip.toBuffer()`, holding every upload plus the whole
  // compressed archive in RAM at once. A ~30GB backup blew past Node's Buffer
  // limit (RangeError) and the heap (OOM), crashing the server. Streaming to the
  // response (instead of building a temp file first) also means bytes start
  // flowing immediately, so a large manual download no longer sits silent long
  // enough for a proxy in front of Haven to time out with a 502. See issue #5434.
  function pipeBackupArchive(plan, destStream) {
    const archiver = require('archiver');
    const { include, has, mode } = plan;

    return new Promise((resolve, reject) => {
      let tmpDb = null;
      let archive = null;
      let settled = false;
      let cloning = false;
      const cleanup = () => {
        if (!tmpDb) return;
        try { fs.unlinkSync(tmpDb); } catch (err) {
          // Missing just means VACUUM INTO never wrote it. Anything else leaves a
          // full copy of the database lying in the data folder.
          if (err.code !== 'ENOENT') console.warn('[Backup] Could not remove temporary database copy:', err.message);
        }
      };
      // Resolve/reject exactly once, always after the temp DB clone is removed,
      // unless its worker is still writing it: then the clone is removed when
      // the worker is done.
      // Settling before the archive has ended (a closed download or a failed
      // write) leaves nothing reading it, and it would wait forever with its
      // buffer full and the current file open. So it is unpiped first (the
      // pipe's own 'close' handler, which runs after this one, would pause it
      // again; the caller closes the destination), aborted to drop the queued
      // entries, and resumed so the entry in progress drains and closes its
      // file. After an archive error or a warning it is stopped the same way.
      // abort() ends the archive at once if archiver's queue is idle, and
      // otherwise once the entry being read is in. Just after archiver adds
      // an entry, or reports one failed, its queue stays busy until the next
      // setImmediate with no entry being read, so neither happens; the archive
      // is then ended here the way abort() would (archiver has no public call
      // for it).
      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (archive && !archive.readableEnded) {
          archive.unpipe(destStream);
          archive.abort();
          if (!archive.writableEnded && !archive._task) archive._shutdown();
          archive.resume();
        }
        if (!cloning) cleanup();
        if (err) reject(err);
        else resolve(plan);
      };

      try {
        const { getDb } = require('../database');
        const db = getDb();

        archive = archiver('zip', { zlib: { level: 6 } });
        // 'finish' fires for both fs write streams and the HTTP response once all
        // bytes are written; 'close' covers a client that disconnects mid-stream.
        destStream.on('finish', () => finish());
        destStream.on('close', () => finish());
        destStream.on('error', finish);
        archive.on('error', finish);
        // ENOENT here just means a file vanished mid-walk (e.g. an attachment was
        // deleted); skip it rather than failing the whole backup.
        archive.on('warning', (w) => { if (w.code !== 'ENOENT') finish(w); });
        archive.pipe(destStream);

        const manifest = {
          app: 'haven',
          version: require('../../package.json').version,
          exportedAt: new Date().toISOString(),
          mode,
          include,
          serverName: process.env.SERVER_NAME || 'Haven',
        };
        archive.append(Buffer.from(JSON.stringify(manifest, null, 2)), { name: 'manifest.json' });

        const structureTables = [];
        if (has('channels')) structureTables.push('channels', 'roles', 'role_permissions', 'user_roles', 'channel_members');
        if (has('users')) structureTables.push('users');
        if (has('settings')) structureTables.push('server_settings', 'whitelist');

        if (structureTables.length) {
          const data = {};
          for (const tbl of structureTables) {
            try { data[tbl] = db.prepare(`SELECT * FROM ${tbl}`).all(); }
            catch { data[tbl] = []; }
          }
          // Filter out DM channels (and their members) when DMs aren't included.
          // DM bodies are E2E-encrypted, but the channel rows still leak who
          // talked to whom; keep the metadata out unless the admin opted in.
          if (!has('dms') && data.channels) {
            const dmChannelIds = new Set(data.channels.filter(c => c.is_dm).map(c => c.id));
            data.channels = data.channels.filter(c => !c.is_dm);
            if (data.channel_members) {
              data.channel_members = data.channel_members.filter(m => !dmChannelIds.has(m.channel_id));
            }
          }
          if (data.users) {
            data.users = data.users.map(u => {
              const safe = { ...u };
              delete safe.password_hash;
              delete safe.password_version;
              delete safe.totp_secret;
              delete safe.totp_backup_codes;
              delete safe.recovery_codes_hash;
              delete safe.recovery_codes;
              delete safe.email;
              return safe;
            });
          }
          if (data.server_settings) {
            const SENSITIVE_KEYS = new Set(['vanity_code', 'server_invite_code']);
            data.server_settings = data.server_settings.filter(r => !SENSITIVE_KEYS.has(r.key));
          }
          archive.append(Buffer.from(JSON.stringify(data, null, 2)), { name: 'structure.json' });
        }

        if (has('messages')) {
          tmpDb = path.join(DATA_DIR, `.backup-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
          try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* optional tidy-up; VACUUM INTO reads a consistent snapshot either way */ }
          cloning = true;
          cloneDatabase(tmpDb, has('dms')).then(() => {
            cloning = false;
            if (settled) return cleanup();
            // Streamed from disk during finalize; the temp clone is unlinked in finish().
            archive.file(tmpDb, { name: 'haven.db' });
            addFilesAndFinalize();
          }).catch((err) => {
            cloning = false;
            if (settled) cleanup();
            finish(err);
          });
          return;
        }

        addFilesAndFinalize();
      } catch (err) {
        finish(err);
      }

      // The uploads go in after the database copy, then the zip is ended.
      function addFilesAndFinalize() {
        if (has('files') && storage.getStorage().kind === 's3') {
          addBucketFiles(archive, () => settled).then(() => { if (!settled) archive.finalize(); }, finish);
          return;
        }
        if (has('files') && fs.existsSync(UPLOADS_DIR)) {
          const walk = (dir, rel) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              if (entry.name === 'deleted-attachments') continue;
              if (!rel && entry.name === 'bot-audio') continue;
              const full = path.join(dir, entry.name);
              const sub = rel ? `${rel}/${entry.name}` : entry.name;
              try {
                if (entry.isFile()) archive.file(full, { name: `uploads/${sub}` });
                else if (entry.isDirectory()) walk(full, sub);
              } catch (err) {
                // Keep going, but the backup is missing these files, so say so.
                console.warn(`[Backup] Skipped uploads/${sub}:`, err.message);
              }
            }
          };
          walk(UPLOADS_DIR, '');
        }

        archive.finalize();
      }
    });
  }
  // The database copy (and its journal, if a write on it was cut off) goes
  // only when its backup ends, so a restart mid-backup leaves it in the data
  // folder. No backup has started yet, so clear them.
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (/^\.backup-\d+-[0-9a-z]*\.db(-journal)?$/.test(f)) fs.unlinkSync(path.join(DATA_DIR, f));
    }
  } catch (err) {
    console.warn('[Backup] Could not remove temporary database copy:', err.message);
  }

  // VACUUM INTO, the scrub and the VACUUM of the copy run in a worker thread
  // (src/backupCloneWorker.js), so the server keeps answering meanwhile.
  // Settles only once the worker has exited, so the copy is closed by then.
  function cloneDatabase(tmpDb, includeDms) {
    const { Worker } = require('worker_threads');
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, '..', 'backupCloneWorker.js'), {
        workerData: { dbPath: DB_PATH, tmpDb, includeDms },
      });
      let failure = null;
      worker.on('error', (err) => { failure = err; });
      worker.on('exit', (code) => {
        if (failure || code !== 0) reject(failure || new Error(`The database copy stopped with exit code ${code}`));
        else resolve();
      });
    });
  }

  // A bucket has no folder to walk: the live files the media index lists go in
  // one after another, each read only once the one before is in the zip, so
  // a single download is open at a time. On a large bucket this is slow, and
  // the bucket is the better backup of the files themselves.
  // If the backup ends early (`stopped`), no more files are fetched, and a
  // download fetched after the stop is closed. The aborted archive drops the
  // entries still queued and sends no more 'entry' events, so the wait ends
  // instead when the archive ends, once the entry in progress is in, or when
  // it reports an error. The downloads it never finished reading are closed
  // when it ends, as the loop may already have returned with some still in
  // the archive. A bucket file it is still reading is left for it to finish:
  // a closed download never ends its entry, and the archive would never end.
  async function addBucketFiles(archive, stopped) {
    const rows = require('../database').getDb()
      .prepare("SELECT rel_path FROM media_objects WHERE state = 'live' ORDER BY rel_path").all();
    const unread = new Set();
    const closeUnread = () => { if (stopped()) for (const stream of unread) stream.destroy(); };
    archive.once('end', closeUnread);
    for (const { rel_path: rel } of rows) {
      if (stopped()) break;
      try {
        const body = await storage.getStream(rel);
        if (!body) continue;
        if (stopped()) { body.stream.destroy(); break; }
        unread.add(body.stream);
        body.stream.once('end', () => unread.delete(body.stream));
        const added = new Promise((resolve) => {
          const done = () => { archive.off('entry', done); archive.off('end', done); archive.off('error', done); resolve(); };
          archive.on('entry', done);
          archive.on('end', done);
          archive.on('error', done);
        });
        archive.append(body.stream, { name: `uploads/${rel}` });
        await added;
      } catch (err) {
        console.warn(`[Backup] Skipped uploads/${rel}:`, err.message);
      }
    }
  }

  // A restored database's media index describes the files of the server the
  // backup came from; the next start rebuilds it from the restored files, and
  // on a bucket sends those files on to it first (src/storage).
  // The restore replaces the database, log included, so its own entry is
  // written into the restored copy before the swap.
  function auditRestoreInto(dbFile, user, manifest) {
    const Database = require('better-sqlite3');
    const restored = new Database(dbFile);
    try {
      const hasLog = restored.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'").get();
      if (!hasLog) return;
      restored.prepare('INSERT INTO audit_log (actor_id, actor_username, action, details) VALUES (?, ?, ?, ?)')
        .run(null, user.username || user.displayName || null, 'backup_restore',
          JSON.stringify({ backupMadeAt: manifest && manifest.exportedAt ? manifest.exportedAt : null }));
    } finally {
      restored.close();
    }
  }

  function markRestoredMedia(dbFile) {
    const Database = require('better-sqlite3');
    const restored = new Database(dbFile);
    try {
      restored.prepare("DELETE FROM server_settings WHERE key = 'media_index_built'").run();
      restored.prepare("INSERT OR REPLACE INTO server_settings (key, value) VALUES ('media_restore_pending', '1')").run();
    } finally {
      restored.close();
    }
  }

  // Build a backup zip to a file on disk (used by the auto-backup scheduler).
  // Returns a Promise<{ filePath, filename, mode, include }>.
  function buildBackupFile(includeRaw, outPath) {
    const plan = backupPlan(includeRaw);
    const output = fs.createWriteStream(outPath);
    return pipeBackupArchive(plan, output)
      .then(() => ({ filePath: outPath, filename: plan.filename, mode: plan.mode, include: plan.include }))
      .catch((err) => { output.destroy(); try { fs.unlinkSync(outPath); } catch { /* partial zip may not exist; the real error is rethrown */ } throw err; });
  }

  // A backup download, or an auto-backup's, starts here: the admin's password
  // (and two-factor code) for a two-minute, one-time ticket. The download
  // itself carries only the ticket, never the session token.
  app.post('/api/admin/download-ticket', authLimiter, express.json({ limit: '4kb' }), async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!verifyAdminFromDb(user)) return res.status(403).json({ error: 'Admin only' });
    const purpose = req.body && req.body.purpose === 'auto-backup' ? 'auto-backup' : 'backup';
    const { getDb } = require('../database');
    const refusal = await checkAdminReauth(getDb(), user.id, { password: req.body?.password, code: req.body?.code, ip: req.ip });
    if (refusal) return res.status(401).json({ error: refusal });
    const data = purpose === 'auto-backup'
      ? { name: typeof req.body.name === 'string' ? req.body.name : '' }
      : { include: typeof req.body.include === 'string' ? req.body.include : '' };
    auditHttp(user, purpose === 'auto-backup' ? 'backup_download' : 'backup_create',
      { details: purpose === 'auto-backup' ? { file: data.name } : { include: data.include || 'default' } });
    res.json({ ticket: issueTicket(user.id, purpose, data) });
  });

  app.get('/api/admin/backup', async (req, res) => {
    const entry = takeTicket(req.query.ticket, 'backup');
    if (!entry) return res.status(401).json({ error: 'This download link has expired. Start the backup again.' });
    if (!verifyAdminFromDb({ id: entry.userId })) return res.status(403).json({ error: 'Admin only' });

    // Resolve which sections to include
    let include = [];
    if (typeof entry.data.include === 'string' && entry.data.include.trim()) {
      include = entry.data.include.split(',');
    } else if (req.query.mode === 'full') {
      include = ALL_BACKUP_SECTIONS.slice();
    } else {
      include = ['channels', 'users', 'settings'];
    }

    // Stream the zip straight to the response. Building a temp file first meant a
    // large (30GB) backup produced no response for minutes, so a proxy in front of
    // Haven returned 502 and the download "failed" (#5434). Piping to res starts
    // the bytes immediately and keeps the connection active; clear the inactivity
    // timeout since a big backup takes longer than the 2 min socket timeout.
    req.setTimeout(0);
    res.setTimeout(0);
    const plan = backupPlan(include);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${plan.filename}"`);
    try {
      await pipeBackupArchive(plan, res);
    } catch (err) {
      console.error('[Backup] Failed:', err);
      if (!res.headersSent) res.status(500).json({ error: 'Backup failed: ' + err.message });
      else { try { res.destroy(); } catch { /* response may already be closed; failure was logged above */ } }
    }
  });

  // ── Admin: Server backup restore (admin only, full backups only) ──
  // Stages the uploaded backup, then schedules a process exit so the
  // supervisor (Docker / systemd / installer service) restarts the server
  // with the restored DB and uploads in place. The pre-restore data is
  // preserved at haven.db.pre-restore / uploads.pre-restore for one cycle.
  const restoreUpload = multer({
    dest: path.join(DATA_DIR, 'tmp-restore'),
    // Admin-only endpoint. A full backup that includes files can be very large
    // (reporters hit 15GB+), and the old 4GB cap rejected the upload part-way,
    // which surfaced to the browser as a "failed to fetch" (#5436). The practical
    // limit is the host's disk, not this number.
    limits: { fileSize: 512 * 1024 * 1024 * 1024, fields: 20, fieldSize: 16 * 1024 },
  });

  app.post('/api/admin/restore', authLimiter, async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    const user = token ? verifyToken(token) : null;
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    if (!verifyAdminFromDb(user)) return res.status(403).json({ error: 'Admin only' });
    // A restore can rewrite every account, so it asks for the password (and
    // two-factor code) again, sent as headers ahead of the upload.
    {
      const { getDb } = require('../database');
      const refusal = await checkAdminReauth(getDb(), user.id, {
        password: req.headers['x-haven-password'] ? decodeURIComponent(String(req.headers['x-haven-password'])) : '',
        code: req.headers['x-haven-code'] ? String(req.headers['x-haven-code']) : '',
        ip: req.ip,
      });
      if (refusal) return res.status(401).json({ error: refusal });
    }

    // A large restore uploads a multi-GB body and then stages it to disk, both of
    // which run far longer than the 2 min socket inactivity timeout. Clear the
    // timeout on this admin-only connection so it isn't killed mid-restore (#5436).
    req.setTimeout(0);
    res.setTimeout(0);

    const tmpDir = path.join(DATA_DIR, 'tmp-restore');
    if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

    restoreUpload.single('backup')(req, res, async (err) => {
      if (err) return res.status(400).json({ error: err.message });
      if (!req.file) return res.status(400).json({ error: 'No backup file uploaded' });

      const cleanupTmp = () => {
        try { fs.unlinkSync(req.file.path); } catch (err) {
          // The upload can be many GB, so a leftover copy is worth knowing about.
          if (err.code !== 'ENOENT') console.warn('[Restore] Could not remove uploaded backup temp file:', err.message);
        }
      };
      const stagedDb = DB_PATH + '.restore';
      const stagedUploads = UPLOADS_DIR + '.restore';

      // Push extraction progress to the requesting admin's live socket(s) so the
      // restore UI can show a real "extracting" bar during the long staging step.
      const sendRestoreProgress = (p) => {
        if (!late.io) return;
        for (const [, s] of late.io.sockets.sockets) {
          if (s.user && s.user.id === user.id) { try { s.emit('restore-progress', p); } catch { /* socket may have disconnected */ } }
        }
      };

      let manifest;
      try {
        manifest = await extractFullBackup(req.file.path, stagedDb, stagedUploads, sendRestoreProgress);
      } catch (e) {
        cleanupTmp();
        try { fs.unlinkSync(stagedDb); } catch (err2) {
          if (err2.code !== 'ENOENT') console.warn('[Restore] Could not remove staged database:', err2.message);
        }
        try { fs.rmSync(stagedUploads, { recursive: true, force: true }); } catch (err2) {
          console.warn('[Restore] Could not remove staged uploads:', err2.message);
        }
        const status = e && e.status ? e.status : 500;
        if (status === 500) console.error('[Restore] Failed:', e);
        if (!res.headersSent) res.status(status).json({ error: status === 500 ? ('Restore failed: ' + e.message) : e.message });
        return;
      }

      cleanupTmp();
      res.json({
        ok: true,
        message: 'Backup staged. Server will restart in ~2 seconds to apply. If the server does not come back up, your hosting setup may not auto-restart; start Haven manually.',
        scheduled: true,
      });

      // Apply swap and exit so the supervisor restarts us cleanly
      setTimeout(() => {
        console.log('🔄 Applying staged backup restore and restarting...');
        late.botAudioManager?.shutdown();
        try {
          if (fs.existsSync(stagedDb)) {
            const liveDb = require('../database').getDb();
            // Fold recent writes from the WAL into haven.db first, so the safety
            // copy below has everything, not just what was last checkpointed.
            try {
              const [cp] = liveDb.pragma('wal_checkpoint(TRUNCATE)');
              if (cp && cp.busy) console.warn('[Restore] The database was busy during the checkpoint, so haven.db.pre-restore may miss the last few writes');
            } catch (err2) {
              console.warn('[Restore] Could not checkpoint the database before copying it:', err2.message);
            }
            try { fs.copyFileSync(DB_PATH, DB_PATH + '.pre-restore'); } catch (err2) {
              // Without a copy of the current database, the restore would leave
              // no way back, so it is not applied and the server comes back up
              // on the database it has now.
              throw new Error(`Could not save haven.db.pre-restore (${err2.message}), so the restore was not applied; the server restarts on its current database`);
            }
            // Close the database before swapping files. Windows will not replace
            // or delete a file that is still open, so without this the restore
            // never took effect there. Closing also removes the WAL and SHM.
            liveDb.close();
            try { fs.unlinkSync(DB_PATH + '-wal'); } catch (err2) {
              if (err2.code !== 'ENOENT') console.error('[Restore] Could not remove old haven.db-wal:', err2.message);
            }
            try { fs.unlinkSync(DB_PATH + '-shm'); } catch (err2) {
              if (err2.code !== 'ENOENT') console.error('[Restore] Could not remove old haven.db-shm:', err2.message);
            }
            try { auditRestoreInto(stagedDb, user, manifest); } catch (err2) {
              console.warn('[Restore] Could not record the restore in the audit log:', err2.message);
            }
            try { markRestoredMedia(stagedDb); } catch (err2) {
              console.warn('[Restore] Could not mark the media index for rebuilding; run scripts/reconcile-media.js after the restart:', err2.message);
            }
            fs.renameSync(stagedDb, DB_PATH);
          }
          if (fs.existsSync(stagedUploads)) {
            const oldUploads = UPLOADS_DIR + '.pre-restore';
            if (fs.existsSync(oldUploads)) fs.rmSync(oldUploads, { recursive: true, force: true });
            if (fs.existsSync(UPLOADS_DIR)) fs.renameSync(UPLOADS_DIR, oldUploads);
            fs.renameSync(stagedUploads, UPLOADS_DIR);
          }
        } catch (e) {
          console.error('[Restore] Swap failed:', e);
          // Whatever was not applied is removed: a staged copy can be gigabytes,
          // and the backup file it came from is still with the admin.
          try { fs.rmSync(stagedDb, { force: true }); } catch (err2) {
            console.error('[Restore] Could not remove the staged database:', err2.message);
          }
          try { fs.rmSync(stagedUploads, { recursive: true, force: true }); } catch (err2) {
            console.error('[Restore] Could not remove the staged uploads:', err2.message);
          }
        }
        process.exit(0);
      }, 1500);
    });
  });

  return { buildBackupFile };
};
