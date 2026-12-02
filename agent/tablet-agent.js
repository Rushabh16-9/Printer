/**
 * PrintScan — Android Tablet/Phone Agent (Production)
 *
 * PRINTER_MODE=wifi  -> prints via IPP to any Wi-Fi printer
 * PRINTER_MODE=usb   -> prints via USB OTG using Termux:API
 *
 * Required .env:
 *   SERVER_URL    = https://your-app.up.railway.app
 *   AGENT_SECRET  = your-secret-here
 *   AGENT_NAME    = shop-1
 *   PRINTER_MODE  = wifi   (or usb)
 *   PRINTER_URL   = http://192.168.1.50:631/ipp/print  (wifi only)
 */

const { io }   = require('socket.io-client');
const os       = require('os');
const path     = require('path');
const fs       = require('fs');
const { exec } = require('child_process');
const { v4: uuidv4 } = require('uuid');
const ipp      = require('ipp');

// Load .env
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq === -1) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (!process.env[k]) process.env[k] = v;
  }
}

const SERVER_URL   = process.env.SERVER_URL   || 'http://localhost:4000';
const AGENT_SECRET = process.env.AGENT_SECRET || null;
const AGENT_NAME   = process.env.AGENT_NAME   || os.hostname();
const PRINTER_MODE = (process.env.PRINTER_MODE || 'wifi').toLowerCase();
const PRINTER_URL  = process.env.PRINTER_URL  || null;

const ID_FILE = path.join(__dirname, '.agent-id');
let AGENT_ID;
if (fs.existsSync(ID_FILE)) {
  AGENT_ID = fs.readFileSync(ID_FILE, 'utf8').trim();
} else {
  AGENT_ID = uuidv4();
  fs.writeFileSync(ID_FILE, AGENT_ID);
}

const TEMP_DIR = path.join(__dirname, 'temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
// Wipe any leftover temp files from an earlier crash
try {
  for (const f of fs.readdirSync(TEMP_DIR)) {
    try { fs.unlinkSync(path.join(TEMP_DIR, f)); } catch(_) {}
  }
} catch(_) {}

const LOG_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

// Active IPP jobs: fileId -> { printer, jobId, canceled }
// Used to cancel a specific job on demand.
const activeIppJobs = new Map();
const supportedFormatsCache = new Map();

function log(msg) {
  const line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  console.log(line);
  try { fs.appendFileSync(path.join(LOG_DIR, 'agent.log'), line + '\n'); } catch(_) {}
}

function errMsg(err) {
  if (!err) return 'Unknown error';
  if (typeof err === 'string') return err;
  if (err.message) return err.message;
  if (Array.isArray(err.errors) && err.errors.length) {
    return err.errors.map(errMsg).join('; ');
  }
  if (err.code) return String(err.code);
  try { return JSON.stringify(err); } catch (_) { return String(err); }
}

async function imageToPdfBuffer(imgBuf, ext, fitA4) {
  const { PDFDocument } = require('pdf-lib');
  const doc = await PDFDocument.create();
  const image = ext === '.png' ? await doc.embedPng(imgBuf) : await doc.embedJpg(imgBuf);
  if (fitA4) {
    const isLandscape = image.width > image.height;
    const pageW = isLandscape ? 842 : 595;
    const pageH = isLandscape ? 595 : 842;
    const scale = Math.min(pageW / image.width, pageH / image.height);
    const drawW = image.width * scale;
    const drawH = image.height * scale;
    const page = doc.addPage([pageW, pageH]);
    page.drawImage(image, {
      x: (pageW - drawW) / 2,
      y: (pageH - drawH) / 2,
      width: drawW,
      height: drawH,
    });
  } else {
    const page = doc.addPage([image.width, image.height]);
    page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
  }
  return Buffer.from(await doc.save());
}

/**
 * Convert a PDF buffer to an array of JPEG page buffers using ghostscript.
 * Uses true grayscale (jpeggray) when isColor is false so colour printers cannot ignore B&W.
 * Requires: pkg install ghostscript  (on Termux)
 */
async function pdfToJpegBuffers(pdfBuf, isColor) {
  const tmpId = Date.now() + '_' + Math.floor(Math.random() * 10000);
  const pdfPath  = path.join(TEMP_DIR, 'gs_in_'  + tmpId + '.pdf');
  const outGlob  = 'gs_out_' + tmpId + '_';
  const outPatt  = path.join(TEMP_DIR, outGlob + '%04d.jpg');
  const device   = isColor ? 'jpeg' : 'jpeggray';
  fs.writeFileSync(pdfPath, pdfBuf);
  try {
    await new Promise((resolve, reject) => {
      exec(
        'gs -dNOPAUSE -dBATCH -sDEVICE=' + device + ' -r150 -dJPEGQ=80 "-sOutputFile=' + outPatt + '" "' + pdfPath + '"',
        { timeout: 120000 },
        (err, _, stderr) => {
          if (err) return reject(new Error(
            'Ghostscript failed. Run: pkg install ghostscript\n' + (stderr || err.message)
          ));
          resolve();
        }
      );
    });
    const pages = fs.readdirSync(TEMP_DIR)
      .filter(f => f.startsWith(outGlob) && f.endsWith('.jpg'))
      .sort()
      .map(f => {
        const p = path.join(TEMP_DIR, f);
        const b = fs.readFileSync(p);
        try { fs.unlinkSync(p); } catch(_) {}
        return b;
      });
    if (!pages.length) throw new Error('Ghostscript produced no pages. PDF may be corrupt.');
    return pages;
  } finally {
    try { fs.unlinkSync(pdfPath); } catch(_) {}
  }
}

/**
 * For B&W images or large camera images (>500 KB), render through Ghostscript
 * into a crisp A4-fitted JPEG (true grayscale when !isColor).
 * Falls back cleanly to original buffer if Ghostscript is unavailable.
 */
async function prepareImageForWifi(buf, ext, isColor) {
  if (!['.jpg', '.jpeg', '.png'].includes(ext)) return { buf, ext };
  const needsGrayscale = !isColor;
  const needsCompress = buf.length > 500 * 1024;
  if (!needsGrayscale && !needsCompress && ext !== '.png') return { buf, ext };

  try {
    const pdfBuf = await imageToPdfBuffer(buf, ext, true);
    const pages = await pdfToJpegBuffers(pdfBuf, isColor);
    if (pages.length > 0) {
      log('   Optimized image: ' + (buf.length / 1024).toFixed(0) + ' KB -> ' + (pages[0].length / 1024).toFixed(0) + ' KB (' + (isColor ? 'Colour' : 'Grayscale B&W') + ')');
      return { buf: pages[0], ext: '.jpg' };
    }
  } catch (err) {
    log('   Image optimization skipped (' + errMsg(err).split('\n')[0] + ') — sending original.');
  }
  return { buf, ext };
}

/**
 * Map file extension to MIME type candidates (in priority order).
 * For images we try native format first (HP printers support image/jpeg natively),
 * then fall back to PDF, then octet-stream.
 */
function getMimeCandidates(ext) {
  if (ext === '.jpg' || ext === '.jpeg') return ['image/jpeg', 'application/pdf', 'application/octet-stream'];
  if (ext === '.png')                    return ['image/png',  'application/pdf', 'application/octet-stream'];
  if (ext === '.pdf')                    return ['application/pdf', 'application/octet-stream'];
  return ['application/octet-stream'];
}

/**
 * Query the printer for capabilities via IPP Get-Printer-Attributes.
 * Cached per PRINTER_URL for fast subsequent jobs. Times out after 8s.
 */
function getPrinterCapabilities(printer) {
  if (supportedFormatsCache.has(PRINTER_URL)) {
    return Promise.resolve(supportedFormatsCache.get(PRINTER_URL));
  }
  const fallback = { formats: [], colorModes: [], qualities: [], mediaTypes: [] };
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, 8000);

    printer.execute('Get-Printer-Attributes', {
      'operation-attributes-tag': {
        'requesting-user-name': 'PrintScan',
        'requested-attributes': [
          'document-format-supported',
          'print-color-mode-supported',
          'print-quality-supported',
          'media-type-supported',
        ],
      },
    }, (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err || !res) return resolve(fallback);
      try {
        const attrs = res['printer-attributes-tag'] || {};
        const toArr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
        const caps = {
          formats: toArr(attrs['document-format-supported']),
          colorModes: toArr(attrs['print-color-mode-supported']),
          qualities: toArr(attrs['print-quality-supported']),
          mediaTypes: toArr(attrs['media-type-supported']),
        };
        if (caps.formats.length || caps.colorModes.length) {
          supportedFormatsCache.set(PRINTER_URL, caps);
        }
        resolve(caps);
      } catch (_) { resolve(fallback); }
    });
  });
}

function buildJobAttributes(caps, copies, isColor, minimal) {
  const attrs = {
    'copies': Math.min(parseInt(copies) || 1, 20),
  };

  if (isColor) {
    attrs['print-color-mode'] = caps.colorModes.includes('color') ? 'color' : 'color';
  } else {
    const bwCandidates = ['monochrome', 'auto-monochrome', 'process-monochrome', 'bi-level'];
    const matchedBw = bwCandidates.find((m) => caps.colorModes.includes(m));
    attrs['print-color-mode'] = matchedBw || 'monochrome';
  }

  if (!minimal) {
    // Setting plain paper + normal quality prevents HP inkjets from entering slow 5-min CMY photo mode
    if (caps.qualities.includes(4) || caps.qualities.includes('normal')) {
      attrs['print-quality'] = 4;
    }
    if (caps.mediaTypes.includes('stationery')) {
      attrs['media-type'] = 'stationery';
    }
  }
  return attrs;
}

/**
 * Submit one Print-Job to the printer with a 45s request timeout.
 * Retries on server-error-busy (printer busy with previous job).
 * Returns { docFormat, jobId } on acceptance.
 */
function ippSubmitJob(printer, data, name, docFormat, copies, isColor, caps, retriesLeft, minimalAttrs) {
  if (retriesLeft === undefined) retriesLeft = 10;
  const jobAttrsTag = buildJobAttributes(caps, copies, isColor, minimalAttrs);

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('Printer did not respond to Print-Job within 45s.'));
    }, 45000);

    log('   Sending ' + (data.length / 1024).toFixed(0) + ' KB as ' + docFormat + ' (' + jobAttrsTag['print-color-mode'] + (jobAttrsTag['media-type'] ? ', ' + jobAttrsTag['media-type'] : '') + ')...');
    printer.execute('Print-Job', {
      'operation-attributes-tag': {
        'requesting-user-name': 'PrintScan',
        'job-name': name,
        'document-format': docFormat,
      },
      'job-attributes-tag': jobAttrsTag,
      data,
    }, (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) return reject(new Error('IPP error: ' + errMsg(err)));
      const code = res && res.statusCode;
      if (code === 'server-error-busy') {
        if (retriesLeft > 0) {
          log('   Printer busy — retrying in 2s (' + retriesLeft + ' left)...');
          setTimeout(() => {
            ippSubmitJob(printer, data, name, docFormat, copies, isColor, caps, retriesLeft - 1, minimalAttrs)
              .then(resolve).catch(reject);
          }, 2000);
        } else {
          reject(new Error('Printer stayed busy after all retries. Try again in a moment.'));
        }
        return;
      }
      if (!minimalAttrs && code === 'client-error-attributes-or-values-not-supported') {
        log('   Printer rejected optional job attributes — retrying with minimal attributes...');
        ippSubmitJob(printer, data, name, docFormat, copies, isColor, caps, retriesLeft, true)
          .then(resolve).catch(reject);
        return;
      }
      if (code && !code.startsWith('successful'))
        return reject(new Error(code));
      const jobAttrs = res && res['job-attributes-tag'];
      const jobId = jobAttrs && jobAttrs['job-id'];
      resolve({ docFormat, jobId });
    });
  });
}

/**
 * Poll Get-Job-Attributes until the job reaches a terminal state.
 * Waits up to 15 minutes so slow colour / multi-page prints finish cleanly.
 * job-state values: 3=pending 4=pending-held 5=processing 6=processing-stopped
 *                   7=canceled 8=aborted 9=completed
 */
function waitForJobCompletion(printer, jobId, fileId, expectedCopies) {
  const MAX_MS  = 15 * 60 * 1000; // 15 min max for slow colour / multi-page printers
  const POLL_MS = 2000;
  const start   = Date.now();
  let lastLogAt = 0;

  return new Promise((resolve, reject) => {
    function poll() {
      const job = fileId && activeIppJobs.get(fileId);
      if (job && job.canceled) return reject(new Error('Print job canceled by user'));

      if (Date.now() - start > MAX_MS)
        return reject(new Error('Timed out waiting for print job to finish (15 min)'));

      printer.execute('Get-Job-Attributes', {
        'operation-attributes-tag': {
          'requesting-user-name': 'PrintScan',
          'job-id': jobId,
          'requested-attributes': ['job-state', 'job-state-reasons', 'job-impressions-completed'],
        },
      }, (err, res) => {
        if (err) return setTimeout(poll, POLL_MS);
        const code = res && res.statusCode;
        if (code === 'client-error-not-found') return resolve(); // printer finished & cleared job

        const attrs = res && res['job-attributes-tag'];
        const state = attrs && attrs['job-state'];
        const rawReasons = attrs && attrs['job-state-reasons'];
        const reasons = Array.isArray(rawReasons) ? rawReasons.join(',') : (rawReasons || '');
        const impressions = (attrs && attrs['job-impressions-completed']) || 0;

        if (state === 9 || reasons.includes('job-completed')) return resolve();
        if (state === 7) return reject(new Error('Print job canceled on printer'));
        if (state === 8) return reject(new Error('Print job aborted: ' + reasons));

        const hasHardwareHold = /media-empty|jam|door-open|offline|paused/i.test(reasons);
        if (impressions >= (expectedCopies || 1) && !hasHardwareHold && Date.now() - start >= 3000) {
          log('   Job #' + jobId + ' impressions=' + impressions + ' — completed.');
          return resolve();
        }

        if (Date.now() - lastLogAt >= 5000) {
          lastLogAt = Date.now();
          log('   Job #' + jobId + ' state=' + (state || '?') + (reasons ? ' (' + reasons + ')' : '') + ' — waiting...');
        }
        setTimeout(poll, POLL_MS);
      });
    }
    poll();
  });
}

/**
 * Submit a print job and wait until it is truly completed on the printer.
 * Reports success only after all pages have physically printed.
 */
async function ippPrint(printer, data, name, docFormat, copies, isColor, fileId, caps) {
  const { jobId } = await ippSubmitJob(printer, data, name, docFormat, copies, isColor, caps);
  if (jobId) {
    if (fileId) activeIppJobs.set(fileId, { printer, jobId, canceled: false });
    log('   Job #' + jobId + ' accepted — waiting for completion...');
    try {
      await waitForJobCompletion(printer, jobId, fileId, copies);
    } finally {
      if (fileId) activeIppJobs.delete(fileId);
    }
    log('   Job #' + jobId + ' completed successfully.');
  } else {
    log('   Job accepted (no job-id). Waiting 4s for printer...');
    await new Promise(r => setTimeout(r, 4000));
  }
  return docFormat;
}


async function printWifi(buf, name, copies, isColor, fileId) {
  if (!PRINTER_URL) throw new Error('PRINTER_URL not set in .env');

  let ext = path.extname(name).toLowerCase();
  const printer = ipp.Printer(PRINTER_URL);

  const caps = await getPrinterCapabilities(printer);
  const supported = caps.formats;
  log('   Printer supports: ' + (supported.join(', ') || '(unknown)'));
  if (caps.colorModes.length) log('   Color modes: ' + caps.colorModes.join(', '));
  if (caps.mediaTypes.length) log('   Media types: ' + caps.mediaTypes.slice(0, 6).join(', '));

  // PDF but printer doesn't support application/pdf -> convert pages to JPEG
  if (ext === '.pdf' && !supported.includes('application/pdf') && supported.includes('image/jpeg')) {
    log('   PDF not natively supported. Converting pages via ghostscript (' + (isColor ? 'Colour' : 'B&W Grayscale') + ')...');
    const pages = await pdfToJpegBuffers(buf, isColor);
    log('   Converted ' + pages.length + ' page(s). Printing...');
    for (let i = 0; i < pages.length; i++) {
      log('   Printing page ' + (i + 1) + '/' + pages.length + '...');
      await ippPrint(printer, pages[i], name + '_p' + (i + 1), 'image/jpeg', copies, isColor, fileId, caps);
    }
    return 'Printed ' + pages.length + ' page(s) (' + (isColor ? 'Colour' : 'B&W') + ')';
  }

  // Convert image to true grayscale when B&W or shrink huge camera images for speed
  if (['.jpg', '.jpeg', '.png'].includes(ext) && (supported.length === 0 || supported.includes('image/jpeg'))) {
    const prepared = await prepareImageForWifi(buf, ext, isColor);
    buf = prepared.buf;
    ext = prepared.ext;
  }

  // Generic format retry loop
  const candidates = getMimeCandidates(ext);
  const toTry = supported.length > 0
    ? [...candidates.filter(f => supported.includes(f)), 'application/octet-stream']
    : candidates;
  const queue = [...new Set(toTry)];
  log('   Will try formats in order: ' + queue.join(' -> '));

  for (const fmt of queue) {
    let data = buf;
    if (fmt === 'application/pdf' && ['.jpg', '.jpeg', '.png'].includes(ext)) {
      log('   Converting image to PDF for format ' + fmt + '...');
      data = await imageToPdfBuffer(buf, ext, false);
    }
    log('   Trying document-format: ' + fmt);
    try {
      await ippPrint(printer, data, name, fmt, copies, isColor, fileId, caps);
      return 'Printed (' + (isColor ? 'Colour' : 'B&W') + ')';
    } catch (err) {
      const msg = errMsg(err);
      if (msg.includes('document-format-not-supported') || msg.includes('client-error')) {
        log('   Format ' + fmt + ' rejected — trying next...');
        continue;
      }
      throw err;
    }
  }

  throw new Error('Printer rejected all attempted formats: ' + queue.join(', '));
}

async function printUSB(buf, name, copies) {
  // For USB: convert images to PDF, send PDFs as-is
  let data = buf;
  const ext = path.extname(name).toLowerCase();
  if (['.jpg', '.jpeg', '.png'].includes(ext)) {
    log('   Converting image to PDF for USB...');
    data = await imageToPdfBuffer(buf, ext);
  }
  const tmpPath = path.join(TEMP_DIR, 'usb_' + Date.now() + '.pdf');
  fs.writeFileSync(tmpPath, data);
  const numCopies = Math.min(parseInt(copies) || 1, 20);
  return new Promise((resolve, reject) => {
    exec('termux-usb -l', { timeout: 10000 }, (err, stdout) => {
      if (err) {
        try { fs.unlinkSync(tmpPath); } catch(_) {}
        return reject(new Error('Termux:API not installed. Install from F-Droid.'));
      }
      let devices = [];
      try { devices = JSON.parse(stdout.trim()); } catch(_) {}
      if (!devices.length) {
        try { fs.unlinkSync(tmpPath); } catch(_) {}
        return reject(new Error('No USB printer found. Connect via OTG cable.'));
      }
      const device = devices[0];
      log('   USB device: ' + device);
      const cmd = 'termux-usb -r "' + device + '" -e "sh -c \'for i in $(seq 1 ' + numCopies + '); do cat ' + tmpPath + ' > /proc/self/fd/$TERMUX_USB_FD; done\'"';
      exec(cmd, { timeout: 120000 }, (err2, _, stderr2) => {
        try { fs.unlinkSync(tmpPath); } catch(_) {}
        if (err2) return reject(new Error('USB print failed: ' + (stderr2 || err2.message)));
        resolve('Printed via USB OTG (' + numCopies + ' copies)');
      });
    });
  });
}

async function print(buf, name, copies, isColor, fileId) {
  return PRINTER_MODE === 'usb'
    ? await printUSB(buf, name, copies)
    : await printWifi(buf, name, copies, isColor, fileId);
}

log('PrintScan Agent starting...');
log('Shop : ' + AGENT_NAME + ' | Mode: ' + PRINTER_MODE.toUpperCase());
log('Cloud: ' + SERVER_URL);

const pendingResults = [];

function emitPrintResult(payload) {
  if (socket.connected) {
    socket.emit('print:result', payload);
  } else {
    pendingResults.push(payload);
    log('   Socket reconnecting — buffered print result to send on reconnect.');
  }
}

const socket = io(SERVER_URL, {
  transports: ['websocket', 'polling'],
  reconnection: true,
  reconnectionDelay: 1500,
  reconnectionDelayMax: 5000,
  reconnectionAttempts: Infinity,
});

socket.on('connect', () => {
  log('Connected! Registering as: ' + AGENT_NAME);
  socket.emit('agent:register', {
    id:          AGENT_ID,
    name:        AGENT_NAME,
    secret:      AGENT_SECRET,
    printerName: PRINTER_MODE === 'usb' ? 'USB Printer (OTG)' : (PRINTER_URL || 'Wi-Fi (not configured)'),
  });
});

socket.on('agent:registered', () => {
  log('Ready! Waiting for print jobs...');
  while (pendingResults.length > 0 && socket.connected) {
    const res = pendingResults.shift();
    socket.emit('print:result', res);
    log('   Flushed buffered print result for: ' + res.originalName);
  }
});

socket.on('agent:rejected', (data) => {
  log('ERROR: Rejected — ' + data.reason);
  process.exit(1);
});

socket.on('print:execute', async (data) => {
  const { fileId, originalName, fileBase64, copies, color = true, requestSocketId } = data;
  const isColor = color !== false && color !== 'false';
  const numCopies = Math.min(parseInt(copies) || 1, 20);
  log('\n--- Print Job ---');
  log('File   : ' + originalName);
  log('Copies : ' + numCopies + ' | Colour: ' + (isColor ? 'Yes' : 'No (B&W)'));
  try {
    const buf = Buffer.from(fileBase64, 'base64');
    const message = await print(buf, originalName, numCopies, isColor, fileId);
    log('SUCCESS: ' + message);
    emitPrintResult({ fileId, originalName, success: true, message, requestSocketId });
  } catch (err) {
    const reason = errMsg(err);
    log('FAILED : ' + reason);
    emitPrintResult({ fileId, originalName, success: false, message: 'Print error: ' + reason, requestSocketId });
  } finally {
    activeIppJobs.delete(fileId);
  }
});

// ── Cancel handler ────────────────────────────────────────────────────────────
socket.on('print:cancel', (data) => {
  const { fileId } = data;
  log('\nCancel request for job: ' + fileId);

  const job = activeIppJobs.get(fileId);
  if (!job) {
    log('   No active IPP job found — may have already finished.');
    socket.emit('print:cancel:result', { fileId, success: false, message: 'No active print job found to cancel.' });
    return;
  }

  // Signal the polling loop to stop immediately
  job.canceled = true;

  if (job.jobId && job.printer) {
    log('   Sending IPP Cancel-Job #' + job.jobId + '...');
    job.printer.execute('Cancel-Job', {
      'operation-attributes-tag': {
        'requesting-user-name': 'PrintScan',
        'job-id': job.jobId,
      },
    }, (err, res) => {
      const code = res && res.statusCode;
      const ok = !err && code && code.startsWith('successful');
      log('   Cancel-Job result: ' + (ok ? 'OK' : (err ? err.message : code)));
      socket.emit('print:cancel:result', {
        fileId,
        success: true,
        message: ok
          ? 'Print job #' + job.jobId + ' canceled on printer.'
          : 'Stop signal sent. Printer may finish current page.',
      });
    });
  } else {
    socket.emit('print:cancel:result', { fileId, success: true, message: 'Print job stopped.' });
  }

  activeIppJobs.delete(fileId);
});

socket.on('disconnect', (reason) => log('Disconnected: ' + reason + '. Reconnecting...'));
socket.on('connect_error', (err) => log('Connection error: ' + errMsg(err)));
process.on('SIGINT', () => { log('Agent stopped.'); socket.disconnect(); process.exit(0); });