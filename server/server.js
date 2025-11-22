const express = require('express');
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const multer = require('multer');
const FormData = require('form-data');
const { spawn } = require('child_process');

/*
 * This is the v2 backend for the "My Lishijie" web game.  It extends
 * the original implementation with support for:
 *
 *  - Configurable image generation engines (local ComfyUI or Liblib
 *    remote service).  The administrator can upload or paste a
 *    workflow JSON and define how user inputs map into the template.
 *
 *  - Configurable text generation engines (local script or HTTP
 *    service).  This allows the second stage of the pipeline
 *    (caption generation) to be swapped out without changing code.
 *
 *  - A simple user/login system suitable for future expansion.  In
 *    development mode the server automatically creates a default
 *    "local" user and bypasses authentication.  When login is
 *    enabled the server exposes endpoints for sending SMS codes and
 *    completing the login process.  Successful logins create a
 *    session via a cookie and record login events for statistics.
 *
 *  - Global (operator) notes that can be scheduled for future
 *    dates.  These notes appear at the top of the notes page for
 *    all users on the configured date and do not consume the
 *    user's generation quota.  Operators can create, edit and
 *    reorder multiple notes per day.
 *
 *  - Basic statistics reporting: the server tracks users, login
 *    events and generation tasks.  An API returns aggregated
 *    metrics such as daily login counts, daily task counts, total
 *    users, total tasks and per-user averages.  These statistics
 *    update in real time as events occur.
 *
 * The design emphasises configuration over code changes.  All
 * engine parameters and workflow templates live in the SQLite
 * database and can be edited via the admin interface.  As a
 * consequence the core server logic remains small and easily
 * testable.
 */

// Use global fetch when available (Node 18+) or fallback to node-fetch.
let fetchFn;
try {
  if (typeof fetch === 'function') {
    fetchFn = fetch;
  }
} catch (_) {}
if (!fetchFn) {
  fetchFn = (...args) => import('node-fetch').then(({ default: f }) => f(...args));
}

// Helper: get YYYY-MM-DD string in America/Los_Angeles timezone.
function getDateInPST() {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
  });
  return formatter.format(new Date());
}

// Determine if the server runs in local development mode.  When true
// (the default) authentication is bypassed and a single "local"
// user account is created automatically.  Set the environment
// variable LOCAL_MODE=false to simulate production behaviour.
const LOCAL_MODE = process.env.LOCAL_MODE !== 'false';

async function createApp() {
  const app = express();
  // Parse JSON and form bodies
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Open SQLite database.  Using sqlite.open returns a promise
  // interface for convenience.  Database file resides next to
  // server.js under the parent directory.
  const db = await open({
    filename: path.join(__dirname, '../database.sqlite'),
    driver: sqlite3.Database,
  });

  // Create necessary tables.  If they already exist the commands
  // have no effect.  We separate user and login tracking from
  // task tracking.  Config is a generic key/value store for
  // arbitrary JSON configuration values.  Global notes hold
  // operator-provided content for future dates.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT UNIQUE,
      created_at TEXT,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS login_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      date TEXT,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      date TEXT,
      status TEXT,
      input_images TEXT,
      image_url TEXT,
      text TEXT,
      image_error TEXT,
      text_error TEXT,
      workflow_version INTEGER,
      created_at TEXT,
      updated_at TEXT,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS global_notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT,
      ordering INTEGER,
      image_url TEXT,
      text TEXT,
      created_at TEXT,
      updated_at TEXT
    );
  `);

  // Ensure default rows in config.  Configuration values are
  // serialized JSON strings (except head_image which is a string
  // filename).  The image_engine config describes which engine is
  // enabled and contains any engine-specific parameters.  The
  // text_engine config behaves similarly.  login_protected
  // determines whether anonymous access is allowed; when false,
  // unauthenticated requests are treated as a single default user.
  async function ensureDefaultConfig() {
    const defaults = {
      head_image: null,
      sample_images: JSON.stringify([]),
      image_engine: JSON.stringify({ engine: 'local', config: {} }),
      text_engine: JSON.stringify({ engine: 'stub', config: {} }),
      login_protected: 'false',
    };
    for (const [key, value] of Object.entries(defaults)) {
      const row = await db.get('SELECT value FROM config WHERE key = ?', key);
      if (!row) {
        await db.run('INSERT INTO config (key, value) VALUES (?, ?)', key, value);
      }
    }
  }
  await ensureDefaultConfig();

  // Ensure a default local user exists if running in local mode.  This
  // user will own all tasks created without authentication.
  let localUserId = null;
  async function ensureLocalUser() {
    const row = await db.get('SELECT id FROM users WHERE phone = ?', 'local');
    if (row) {
      localUserId = row.id;
    } else {
      const now = new Date().toISOString();
      const result = await db.run(
        'INSERT INTO users (phone, created_at, last_login_at) VALUES (?, ?, ?)',
        'local',
        now,
        now
      );
      localUserId = result.lastID;
    }
  }
  if (LOCAL_MODE) {
    await ensureLocalUser();
  }

  // Configure multer storage: save uploaded files into uploads folder.
  const uploadFolder = path.join(__dirname, '../uploads');
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadFolder),
    filename: (req, file, cb) => {
      const timestamp = Date.now();
      const ext = path.extname(file.originalname);
      const base = path
        .basename(file.originalname, ext)
        .replace(/[^a-z0-9-_]/gi, '_');
      cb(null, `${timestamp}_${base}${ext}`);
    },
  });
  const upload = multer({ storage });

  // Middleware to determine current user.  In local mode or when
  // login_protected config is false, all requests are assigned to
  // the local user.  When login protection is enabled the user
  // must have a valid session cookie; otherwise a 401 response is
  // returned.  This middleware also updates last_login_at and
  // records daily login events.
  app.use(async (req, res, next) => {
    try {
      // Determine if login is enforced from config.  We parse
      // login_protected each request in case an admin toggles it.
      const cfg = await db.get('SELECT value FROM config WHERE key = ?', 'login_protected');
      const loginProtected = cfg && cfg.value === 'true';

      if (!loginProtected || LOCAL_MODE) {
        // Assign default local user
        req.userId = localUserId;
        return next();
      }

      // If login is protected, extract uid cookie
      const cookies = req.headers.cookie
        ? Object.fromEntries(
            req.headers.cookie.split(';').map((c) => {
              const [k, ...rest] = c.trim().split('=');
              return [k, decodeURIComponent(rest.join('='))];
            })
          )
        : {};
      const uid = cookies['uid'];
      if (!uid) {
        return res.status(401).json({ error: 'Not authenticated' });
      }
      const userRow = await db.get('SELECT id FROM users WHERE id = ?', uid);
      if (!userRow) {
        return res.status(401).json({ error: 'Invalid user' });
      }
      req.userId = userRow.id;
      // Update last_login_at and record daily login if first request today
      const now = new Date().toISOString();
      await db.run('UPDATE users SET last_login_at = ? WHERE id = ?', now, req.userId);
      const today = getDateInPST();
      const existed = await db.get(
        'SELECT id FROM login_events WHERE user_id = ? AND date = ?',
        req.userId,
        today
      );
      if (!existed) {
        await db.run('INSERT INTO login_events (user_id, date) VALUES (?, ?)', req.userId, today);
      }
      next();
    } catch (err) {
      console.error('Error in auth middleware', err);
      res.status(500).json({ error: 'Authentication middleware error' });
    }
  });

  // Serve static frontend files and uploaded images
  app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
  app.use(express.static(path.join(__dirname, '../public')));

  // Helper: load config value parsed as JSON or raw string
  async function getConfig(key) {
    const row = await db.get('SELECT value FROM config WHERE key = ?', key);
    return row ? row.value : null;
  }
  async function setConfig(key, value) {
    const row = await db.get('SELECT value FROM config WHERE key = ?', key);
    if (row) {
      await db.run('UPDATE config SET value = ? WHERE key = ?', value, key);
    } else {
      await db.run('INSERT INTO config (key, value) VALUES (?, ?)', key, value);
    }
  }

  // ==================== Authentication APIs ====================
  // Send SMS code (stub).  In production this would call a real
  // SMS service.  We store the code in memory keyed by phone for
  // simplicity.  In local mode we accept any code.
  const smsCodes = new Map();
  app.post('/api/auth/send-code', async (req, res) => {
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ error: 'Missing phone number' });
    // Generate 6-digit code
    const code = String(Math.floor(100000 + Math.random() * 900000));
    smsCodes.set(phone, code);
    console.log(`Generated code ${code} for phone ${phone}`);
    // TODO: integrate with real SMS provider when configured
    res.json({ message: 'Verification code sent' });
  });

  // Complete login.  If login_protected=true, this endpoint
  // validates the code and either finds or creates a user row.
  app.post('/api/auth/login', async (req, res) => {
    const { phone, code } = req.body;
    if (!phone || !code) return res.status(400).json({ error: 'Missing phone or code' });
    const cfg = await getConfig('login_protected');
    const loginProtected = cfg === 'true';
    if (!loginProtected) {
      // In non-protected mode we always return the local user cookie
      res.cookie('uid', localUserId, { httpOnly: true });
      return res.json({ message: 'Logged in (local mode)' });
    }
    // Validate code
    const expected = smsCodes.get(phone);
    if (!expected || expected !== code) {
      return res.status(400).json({ error: 'Invalid verification code' });
    }
    smsCodes.delete(phone);
    // Find or create user
    let user = await db.get('SELECT * FROM users WHERE phone = ?', phone);
    const now = new Date().toISOString();
    if (!user) {
      const result = await db.run(
        'INSERT INTO users (phone, created_at, last_login_at) VALUES (?, ?, ?)',
        phone,
        now,
        now
      );
      user = { id: result.lastID, phone };
    } else {
      await db.run('UPDATE users SET last_login_at = ? WHERE id = ?', now, user.id);
    }
    // Record login event for today if not exists
    const today = getDateInPST();
    const exists = await db.get(
      'SELECT id FROM login_events WHERE user_id = ? AND date = ?',
      user.id,
      today
    );
    if (!exists) {
      await db.run('INSERT INTO login_events (user_id, date) VALUES (?, ?)', user.id, today);
    }
    // Set session cookie
    res.cookie('uid', user.id, { httpOnly: true });
    res.json({ message: 'Login successful' });
  });

  // ==================== Configuration APIs ====================

  // GET current public configuration for frontend.  Returns head
  // image (absolute URL), sample images (absolute URLs) and
  // optionally the login_protected flag (to allow front-end to
  // determine whether to show login).  Engine configs are not
  // exposed to the frontend directly.
  app.get('/api/config', async (req, res) => {
    try {
      const headRow = await db.get('SELECT value FROM config WHERE key = ?', 'head_image');
      const sampleRow = await db.get('SELECT value FROM config WHERE key = ?', 'sample_images');
      const loginRow = await db.get('SELECT value FROM config WHERE key = ?', 'login_protected');
      const headImage = headRow && headRow.value ? `/uploads/${headRow.value}` : null;
      let sampleImages;
      try {
        sampleImages = sampleRow && sampleRow.value ? JSON.parse(sampleRow.value) : [];
      } catch (err) {
        sampleImages = [];
      }
      const samplesWithPrefix = sampleImages.map((f) => `/uploads/${f}`);
      res.json({ head_image: headImage, sample_images: samplesWithPrefix, login_protected: loginRow && loginRow.value === 'true' });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load configuration' });
    }
  });

  // Upload new head image
  app.post('/api/upload-head', upload.single('head_image'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No image uploaded' });
    try {
      await setConfig('head_image', req.file.filename);
      res.json({ head_image: `/uploads/${req.file.filename}` });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to save head image' });
    }
  });

  // Upload sample images (append to existing list up to 30)
  app.post('/api/upload-samples', upload.array('samples', 30), async (req, res) => {
    if (!req.files || !req.files.length) return res.status(400).json({ error: 'No images uploaded' });
    try {
      let existing = await getConfig('sample_images');
      let arr;
      try {
        arr = existing ? JSON.parse(existing) : [];
      } catch (err) {
        arr = [];
      }
      const filenames = req.files.map((f) => f.filename);
      const updated = arr.concat(filenames).slice(0, 30);
      await setConfig('sample_images', JSON.stringify(updated));
      const samplesWithPrefix = updated.map((f) => `/uploads/${f}`);
      res.json({ sample_images: samplesWithPrefix });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to update sample images' });
    }
  });

  // Delete a sample image by filename
  app.delete('/api/sample/:filename', async (req, res) => {
    const { filename } = req.params;
    try {
      let existing = await getConfig('sample_images');
      let arr;
      try {
        arr = existing ? JSON.parse(existing) : [];
      } catch (err) {
        arr = [];
      }
      const updated = arr.filter((f) => f !== filename);
      await setConfig('sample_images', JSON.stringify(updated));
      // delete file from disk
      fs.promises.unlink(path.join(uploadFolder, filename)).catch(() => {});
      const samplesWithPrefix = updated.map((f) => `/uploads/${f}`);
      res.json({ sample_images: samplesWithPrefix });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to delete sample image' });
    }
  });

  // Generic file upload.  Used by the admin UI to upload
  // arbitrary images (for global notes or engine config).
  // Accepts a single file field named `file`.  Returns the
  // public URL to the uploaded file.  This endpoint does not
  // modify any configuration itself; the caller should save the
  // returned URL in the appropriate config or note record.
  app.post('/api/upload-file', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
      // Simply return the URL under /uploads for the newly
      // saved file.  The multer upload instance handles
      // generating a unique filename and moving the file into
      // the uploads directory.
      res.json({ url: `/uploads/${req.file.filename}`, filename: req.file.filename });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to upload file' });
    }
  });

  // Update image engine configuration.  Accepts JSON body
  // { engine: 'local' | 'liblib', config: {...} } and stores it
  // under the image_engine key.  Changing this value will affect
  // subsequent tasks.
  app.post('/api/config/image-engine', async (req, res) => {
    const { engine, config: engineConfig } = req.body;
    if (!engine) return res.status(400).json({ error: 'Missing engine type' });
    try {
      const payload = { engine, config: engineConfig || {} };
      await setConfig('image_engine', JSON.stringify(payload));
      res.json({ message: 'Image engine configuration updated' });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to update image engine config' });
    }
  });

  // Update text engine configuration.  Accepts JSON body
  // { engine: 'script' | 'http' | 'stub', config: {...} } and
  // stores it under the text_engine key.  A stub engine simply
  // returns a fixed sentence and is useful for development.
  app.post('/api/config/text-engine', async (req, res) => {
    const { engine, config: engineConfig } = req.body;
    if (!engine) return res.status(400).json({ error: 'Missing engine type' });
    try {
      const payload = { engine, config: engineConfig || {} };
      await setConfig('text_engine', JSON.stringify(payload));
      res.json({ message: 'Text engine configuration updated' });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to update text engine config' });
    }
  });

  // Toggle login protection.  Body: { enabled: true|false }
  app.post('/api/config/login-protected', async (req, res) => {
    const { enabled } = req.body;
    try {
      await setConfig('login_protected', String(!!enabled));
      res.json({ message: 'Login protection updated' });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to update login protection' });
    }
  });

  // Retrieve the current image engine configuration.  Returns
  // { engine: string, config: object }.  If not configured,
  // defaults to { engine: 'local', config: {} }.
  app.get('/api/config/image-engine', async (req, res) => {
    try {
      const raw = await getConfig('image_engine');
      let parsed;
      try {
        parsed = raw ? JSON.parse(raw) : { engine: 'local', config: {} };
      } catch (err) {
        parsed = { engine: 'local', config: {} };
      }
      res.json(parsed);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load image engine config' });
    }
  });

  // Retrieve the current text engine configuration.  Returns
  // { engine: string, config: object }.  Defaults to { engine: 'stub', config: {} }.
  app.get('/api/config/text-engine', async (req, res) => {
    try {
      const raw = await getConfig('text_engine');
      let parsed;
      try {
        parsed = raw ? JSON.parse(raw) : { engine: 'stub', config: {} };
      } catch (err) {
        parsed = { engine: 'stub', config: {} };
      }
      res.json(parsed);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load text engine config' });
    }
  });

  // Retrieve login protection status.  Returns { enabled: boolean }
  app.get('/api/config/login-protected', async (req, res) => {
    try {
      const row = await db.get('SELECT value FROM config WHERE key = ?', 'login_protected');
      const enabled = row && row.value === 'true';
      res.json({ enabled });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load login protection' });
    }
  });

  // ==================== Task APIs ====================

  // Helper: asynchronously process a task through the image and
  // text engines.  This function is intentionally written to
  // never throw; all errors are recorded in the database.  It
  // reads the current image_engine and text_engine configs each
  // time it runs so that configuration changes apply to queued
  // tasks.  The function is called after a task has been inserted
  // with status 'image_pending'.
  async function processTask(taskId) {
    try {
      const task = await db.get('SELECT * FROM tasks WHERE id = ?', taskId);
      if (!task) return;
      // Step 1: image generation if needed
      if (task.status === 'image_pending') {
        // Parse engine config
        const imageCfgStr = await getConfig('image_engine');
        let imageCfg;
        try {
          imageCfg = imageCfgStr ? JSON.parse(imageCfgStr) : { engine: 'local', config: {} };
        } catch (e) {
          imageCfg = { engine: 'local', config: {} };
        }
        let outputImagePath = null;
        let imageError = null;
        try {
          const inputImages = task.input_images ? JSON.parse(task.input_images) : [];
          // Determine engine
          if (imageCfg.engine === 'local') {
            // Use first input image as placeholder output.  A real
            // implementation would call ComfyUI here.
            if (inputImages.length > 0) {
              outputImagePath = `/uploads/${inputImages[0]}`;
            } else {
              throw new Error('No input images provided');
            }
          } else if (imageCfg.engine === 'liblib') {
            // Use Liblib remote service.  config should include
            // at least { api_base, ak, sk, templateUuid, prompt }
            outputImagePath = await runLiblibImageWorkflow(imageCfg.config, inputImages);
          } else {
            throw new Error(`Unknown image engine: ${imageCfg.engine}`);
          }
        } catch (err) {
          console.error('Image processing error', err);
          imageError = err.message || String(err);
        }
        // Update task after image stage
        if (imageError) {
          await db.run(
            'UPDATE tasks SET status = ?, image_error = ?, updated_at = ? WHERE id = ?',
            'image_error',
            imageError,
            new Date().toISOString(),
            task.id
          );
          return; // stop further processing
        } else {
          await db.run(
            'UPDATE tasks SET status = ?, image_url = ?, updated_at = ? WHERE id = ?',
            'text_pending',
            outputImagePath,
            new Date().toISOString(),
            task.id
          );
          task.status = 'text_pending';
          task.image_url = outputImagePath;
        }
      }
      // Step 2: text generation
      if (task.status === 'text_pending') {
        const textCfgStr = await getConfig('text_engine');
        let textCfg;
        try {
          textCfg = textCfgStr ? JSON.parse(textCfgStr) : { engine: 'stub', config: {} };
        } catch (_) {
          textCfg = { engine: 'stub', config: {} };
        }
        let finalText = null;
        let textError = null;
        try {
          if (textCfg.engine === 'stub') {
            finalText = '这是自动生成的文案。';
          } else if (textCfg.engine === 'script') {
            finalText = await runLocalTextScript(textCfg.config, task.image_url, task.id);
          } else if (textCfg.engine === 'http') {
            finalText = await runHttpTextEngine(textCfg.config, task.image_url, task.id);
          } else {
            throw new Error(`Unknown text engine: ${textCfg.engine}`);
          }
        } catch (err) {
          console.error('Text processing error', err);
          textError = err.message || String(err);
        }
        if (textError) {
          await db.run(
            'UPDATE tasks SET status = ?, text_error = ?, updated_at = ? WHERE id = ?',
            'text_error',
            textError,
            new Date().toISOString(),
            task.id
          );
          return;
        } else {
          await db.run(
            'UPDATE tasks SET status = ?, text = ?, updated_at = ? WHERE id = ?',
            'completed',
            finalText,
            new Date().toISOString(),
            task.id
          );
        }
      }
    } catch (err) {
      console.error('Unhandled task processing error', err);
      // Worst case: record generic error
      await db.run(
        'UPDATE tasks SET status = ?, image_error = ?, text_error = ?, updated_at = ? WHERE id = ?',
        'text_error',
        err.message || String(err),
        err.message || String(err),
        new Date().toISOString(),
        taskId
      );
    }
  }

  /**
   * Run Liblib image workflow.  This helper encapsulates the
   * multi-step process described in the LiblibAI documentation.  It
   * first requests an upload signature for the input image (we
   * upload only the first image at present), then uploads the
   * image, then invokes the generate API.  The config object
   * should contain the required fields:
   * {
   *   api_base: string,
   *   ak: string,
   *   sk: string,
   *   templateUuid: string,
   *   prompt: string
   * }
   *
   * The method returns a URL to the generated image on success.
   */
  async function runLiblibImageWorkflow(cfg, inputImages) {
    if (!cfg || !cfg.api_base) {
      throw new Error('Liblib configuration missing api_base');
    }
    // Only handle the first input image
    if (!inputImages || inputImages.length === 0) {
      throw new Error('No input images provided for Liblib');
    }
    const imageFilename = inputImages[0];
    const localPath = path.join(uploadFolder, imageFilename);
    // Step 1: request upload signature
    const signatureUrl = `${cfg.api_base.replace(/\/$/, '')}/api/generate/upload/signature`;
    const ext = path.extname(imageFilename).substring(1) || 'jpg';
    const signatureResponse = await fetchFn(signatureUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Liblib uses AK/SK signed requests; if ak/sk provided we
        // assume the API is fronted by a signing proxy.  For
        // simplicity we omit signature details here and assume
        // liblib-javascript examples handle them.  You can extend
        // this helper to sign the request using cfg.ak/cfg.sk.
        'X-Liblib-AK': cfg.ak || '',
        'X-Liblib-SK': cfg.sk || '',
      },
      body: JSON.stringify({ name: imageFilename, extension: ext }),
    });
    if (!signatureResponse.ok) {
      const text = await signatureResponse.text();
      throw new Error(`Signature request failed: ${signatureResponse.status} ${text}`);
    }
    const signatureData = await signatureResponse.json();
    const sig = signatureData && signatureData.data;
    if (!sig) {
      throw new Error('Invalid signature response from Liblib');
    }
    // Step 2: upload file to postUrl
    const form = new FormData();
    form.append('key', sig.key);
    form.append('policy', sig.policy);
    form.append('x-oss-date', sig.xOssDate);
    form.append('x-oss-expires', String(sig.xOssExpires));
    form.append('x-oss-signature', sig.xOssSignature);
    form.append('x-oss-credential', sig.xOssCredential);
    form.append('x-oss-signature-version', sig.xOssSignatureVersion);
    form.append('file', fs.createReadStream(localPath));
    const uploadResp = await fetchFn(sig.postUrl, {
      method: 'POST',
      body: form,
    });
    if (!uploadResp.ok) {
      const text = await uploadResp.text();
      throw new Error(`File upload failed: ${uploadResp.status} ${text}`);
    }
    // Construct full URL for uploaded image
    const sourceImage = `${sig.postUrl}/${sig.key}`;
    // Step 3: call generate API
    const genUrl = `${cfg.api_base.replace(/\/$/, '')}/api/generate/image`;
    const genBody = {
      templateUuid: cfg.templateUuid,
      generateParams: {
        prompt: cfg.prompt || '',
        imgCount: 1,
        sourceImage,
      },
    };
    const genResp = await fetchFn(genUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Liblib-AK': cfg.ak || '',
        'X-Liblib-SK': cfg.sk || '',
      },
      body: JSON.stringify(genBody),
    });
    if (!genResp.ok) {
      const text = await genResp.text();
      throw new Error(`Liblib generate API failed: ${genResp.status} ${text}`);
    }
    const genData = await genResp.json();
    // Expect data.data.imageUrls[0]
    const genImage = genData && genData.data && genData.data.imageUrls && genData.data.imageUrls[0];
    if (!genImage) {
      throw new Error('Liblib generate API returned no image');
    }
    return genImage;
  }

  /**
   * Run a local text script.  config must contain `command`
   * (string or array) describing how to execute the script.  The
   * placeholder {{IMAGE_PATH}} will be replaced with the actual
   * image path, and {{TASK_ID}} with the task ID.  The script
   * should output the generated text to stdout.  Returns the
   * trimmed stdout string.
   */
  async function runLocalTextScript(config, imageUrl, taskId) {
    if (!config || !config.command) {
      throw new Error('Text script config missing command');
    }
    // Replace placeholders
    const cmdParts = Array.isArray(config.command) ? config.command : config.command.split(' ');
    const replaced = cmdParts.map((p) =>
      p
        .replace(/\{\{IMAGE_PATH\}\}/g, imageUrl)
        .replace(/\{\{TASK_ID\}\}/g, String(taskId))
    );
    return new Promise((resolve, reject) => {
      const proc = spawn(replaced[0], replaced.slice(1), { encoding: 'utf8' });
      let output = '';
      let errorOutput = '';
      proc.stdout.on('data', (data) => {
        output += data.toString();
      });
      proc.stderr.on('data', (data) => {
        errorOutput += data.toString();
      });
      proc.on('close', (code) => {
        if (code === 0) {
          // When script succeeds, attempt to parse the last non-empty line of stdout
          const trimmed = output.trim();
          let resultText = trimmed;
          if (trimmed) {
            try {
              const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
              const last = lines[lines.length - 1];
              // Try to parse as JSON to support structured output like {"text": "..."}
              const parsed = JSON.parse(last);
              if (parsed && typeof parsed.text === 'string') {
                resultText = parsed.text;
              }
            } catch (_) {
              // If JSON parsing fails, fall back to entire trimmed stdout
            }
          }
          resolve(resultText);
        } else {
          reject(new Error(`Text script exited with code ${code}: ${errorOutput.trim()}`));
        }
      });
    });
  }

  /**
   * Call an external HTTP service to generate text.  config must
   * contain at least `url` (string).  Optional headers and body
   * templates may include placeholders {{IMAGE_URL}} and
   * {{TASK_ID}}.  Returns the response body interpreted as the
   * generated text.  It is the caller's responsibility to shape
   * the correct request for their API; this helper simply
   * substitutes placeholders and forwards the response.
   */
  async function runHttpTextEngine(config, imageUrl, taskId) {
    if (!config || !config.url) {
      throw new Error('HTTP text engine config missing url');
    }
    const url = config.url;
    const method = (config.method || 'POST').toUpperCase();
    // Build headers, substituting placeholders
    const headers = {};
    if (config.headers) {
      for (const key of Object.keys(config.headers)) {
        const val = config.headers[key];
        headers[key] = val
          .replace(/\{\{IMAGE_URL\}\}/g, imageUrl)
          .replace(/\{\{TASK_ID\}\}/g, String(taskId));
      }
    }
    // Build body
    let body = null;
    if (config.body) {
      const jsonStr = JSON.stringify(config.body);
      const replaced = jsonStr
        .replace(/\{\{IMAGE_URL\}\}/g, imageUrl)
        .replace(/\{\{TASK_ID\}\}/g, String(taskId));
      body = replaced;
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
    }
    const resp = await fetchFn(url, { method, headers, body });
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`HTTP text engine failed: ${resp.status} ${txt}`);
    }
    const text = await resp.text();
    return text.trim();
  }

  // Submit new task: upload up to 8 images.  Creates a task
  // record with status image_pending and then triggers
  // asynchronous processing.  Responds immediately.
  app.post('/api/tasks', upload.array('images', 8), async (req, res) => {
    if (!req.files || !req.files.length) {
      return res.status(400).json({ error: 'No images uploaded' });
    }
    try {
      const filenames = req.files.map((f) => f.filename);
      const date = getDateInPST();
      const now = new Date().toISOString();
      const result = await db.run(
        'INSERT INTO tasks (user_id, date, status, input_images, created_at, updated_at, workflow_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
        req.userId,
        date,
        'image_pending',
        JSON.stringify(filenames),
        now,
        now,
        1
      );
      const taskId = result.lastID;
      // Kick off processing asynchronously without blocking the
      // response.  We detach it from the request cycle.
      setImmediate(() => {
        processTask(taskId);
      });
      res.json({ message: 'Task submitted successfully' });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to submit task' });
    }
  });

  // Get tasks grouped by date for current user.  Includes global
  // notes and sorts items within each day according to the
  // specification: global notes first (by ordering), then
  // completed tasks, then pending tasks, then error tasks.  The
  // response structure is { dates: [ { date, items: [...] }, ... ] }
  app.get('/api/tasks', async (req, res) => {
    try {
      const userId = req.userId;
      // Fetch tasks for this user
      const taskRows = await db.all(
        'SELECT * FROM tasks WHERE user_id = ? ORDER BY date DESC, id ASC',
        userId
      );
      // Fetch global notes that are enabled up to today
      const today = getDateInPST();
      const noteRows = await db.all(
        'SELECT * FROM global_notes WHERE date <= ? ORDER BY date DESC, ordering ASC',
        today
      );
      // Group tasks and notes by date
      const map = {};
      function addItem(date, item) {
        if (!map[date]) map[date] = [];
        map[date].push(item);
      }
      for (const n of noteRows) {
        addItem(n.date, {
          type: 'global',
          id: `note-${n.id}`,
          text: n.text,
          image: n.image_url,
        });
      }
      for (const t of taskRows) {
        let inputImages = [];
        try {
          inputImages = t.input_images ? JSON.parse(t.input_images).map((f) => `/uploads/${f}`) : [];
        } catch (_) {
          inputImages = [];
        }
        const item = {
          type: 'task',
          id: t.id,
          status: t.status,
          images: inputImages,
          image: t.image_url || null,
          text: t.text || null,
          image_error: t.image_error || null,
          text_error: t.text_error || null,
        };
        addItem(t.date, item);
      }
      // Sort each date's items: global notes first by ordering, then
      // completed tasks, then text_pending/image_pending, then errors.
      const dates = Object.keys(map).sort((a, b) => (a < b ? 1 : -1));
      const result = dates.map((d) => {
        const items = map[d];
        const sorted = items.sort((a, b) => {
          // Global notes come first
          if (a.type === 'global' && b.type !== 'global') return -1;
          if (b.type === 'global' && a.type !== 'global') return 1;
          // Among tasks, completed before pending before error
          const order = (it) => {
            if (it.status === 'completed') return 0;
            if (it.status === 'text_pending' || it.status === 'image_pending') return 1;
            return 2; // errors
          };
          const oa = order(a);
          const ob = order(b);
          if (oa !== ob) return oa - ob;
          return 0;
        });
        return { date: d, items: sorted };
      });
      res.json({ dates: result });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to fetch tasks' });
    }
  });

  // ==================== Global Notes APIs ====================
  // List all global notes (admin)
  app.get('/api/admin/global-notes', async (req, res) => {
    try {
      const rows = await db.all('SELECT * FROM global_notes ORDER BY date DESC, ordering ASC');
      res.json({ notes: rows });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to load global notes' });
    }
  });
  // Create or update a global note.  If id is provided, update
  // existing; otherwise create new.  Body: { id?, date, image_url,
  // text, ordering }
  app.post('/api/admin/global-notes', async (req, res) => {
    const { id, date, image_url, text, ordering } = req.body;
    if (!date) return res.status(400).json({ error: 'Missing date' });
    try {
      const now = new Date().toISOString();
      if (id) {
        await db.run(
          'UPDATE global_notes SET date = ?, image_url = ?, text = ?, ordering = ?, updated_at = ? WHERE id = ?',
          date,
          image_url || null,
          text || null,
          ordering == null ? 0 : parseInt(ordering, 10),
          now,
          id
        );
        res.json({ message: 'Global note updated' });
      } else {
        await db.run(
          'INSERT INTO global_notes (date, image_url, text, ordering, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          date,
          image_url || null,
          text || null,
          ordering == null ? 0 : parseInt(ordering, 10),
          now,
          now
        );
        res.json({ message: 'Global note created' });
      }
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to save global note' });
    }
  });

  // Delete a global note by ID (admin).  Removes the record
  // permanently.  Note that this does not delete any uploaded
  // image file on disk; unused files can be cleaned up manually.
  app.delete('/api/admin/global-notes/:id', async (req, res) => {
    const { id } = req.params;
    try {
      await db.run('DELETE FROM global_notes WHERE id = ?', id);
      res.json({ message: 'Global note deleted' });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to delete global note' });
    }
  });
  // Delete a global note
  app.delete('/api/admin/global-notes/:id', async (req, res) => {
    const { id } = req.params;
    try {
      await db.run('DELETE FROM global_notes WHERE id = ?', id);
      res.json({ message: 'Global note deleted' });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to delete global note' });
    }
  });

  // ==================== Statistics API ====================
  // Return aggregated metrics for admin dashboard.
  app.get('/api/admin/stats', async (req, res) => {
    try {
      const totalUsersRow = await db.get('SELECT COUNT(*) AS cnt FROM users');
      const totalUsers = totalUsersRow ? totalUsersRow.cnt : 0;
      const totalTasksRow = await db.get('SELECT COUNT(*) AS cnt FROM tasks');
      const totalTasks = totalTasksRow ? totalTasksRow.cnt : 0;
      // Daily login counts (last 30 days)
      const loginCounts = await db.all(
        'SELECT date, COUNT(DISTINCT user_id) AS count FROM login_events GROUP BY date ORDER BY date DESC LIMIT 30'
      );
      // Daily task counts (last 30 days)
      const taskCounts = await db.all(
        'SELECT date, COUNT(*) AS count FROM tasks GROUP BY date ORDER BY date DESC LIMIT 30'
      );
      // Average per user totals
      let avgTasksPerUser = 0;
      let avgLoginDaysPerUser = 0;
      if (totalUsers > 0) {
        // tasks per user
        const rows = await db.all('SELECT user_id, COUNT(*) AS cnt FROM tasks GROUP BY user_id');
        const sum = rows.reduce((acc, r) => acc + r.cnt, 0);
        avgTasksPerUser = sum / totalUsers;
        // login days per user
        const lrows = await db.all('SELECT user_id, COUNT(DISTINCT date) AS cnt FROM login_events GROUP BY user_id');
        const lsum = lrows.reduce((acc, r) => acc + r.cnt, 0);
        avgLoginDaysPerUser = lsum / totalUsers;
      }
      res.json({
        total_users: totalUsers,
        total_tasks: totalTasks,
        avg_tasks_per_user: avgTasksPerUser,
        avg_login_days_per_user: avgLoginDaysPerUser,
        daily_logins: loginCounts,
        daily_tasks: taskCounts,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Failed to compute statistics' });
    }
  });

  // Catch-all route to serve HTML files based on path.  This
  // simplifies client routing without requiring a separate
  // front-end framework.  Requests to /notes or /admin will load
  // the respective static pages.
  app.get('*', (req, res) => {
    let file;
    if (req.path.startsWith('/notes')) {
      file = 'notes.html';
    } else if (req.path.startsWith('/admin')) {
      file = 'admin.html';
    } else if (req.path.startsWith('/login')) {
      file = 'login.html';
    } else {
      file = 'index.html';
    }
    res.sendFile(path.join(__dirname, '../public', file));
  });

  return app;
}

// Immediately start the server when run directly.
createApp()
  .then((app) => {
    const port = process.env.PORT || 3000;
    app.listen(port, () => {
      console.log(`My Lishijie server listening on http://localhost:${port}`);
    });
  })
  .catch((err) => {
    console.error(err);
  });