/**
 * PrintScan — Cloud Relay Server
 *
 * Runs on Railway (or any Node.js cloud host).
 * No Windows dependencies — runs on Linux.
 *
 * Environment variables (set in Railway dashboard):
 *   PORT          – auto-set by Railway
 *   AGENT_SECRET  – shared secret for agent auth (optional)
 */

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const multer = require("multer");
const cors = require("cors");
const { v4: uuidv4 } = require("uuid");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
  maxHttpBufferSize: 100 * 1024 * 1024,
  pingInterval: 20000,
  pingTimeout: 60000,
});

const PORT = process.env.PORT || 4000;
const AGENT_SECRET = process.env.AGENT_SECRET || null;

// --- In-memory file store & per-printer print queues --------------------------
const fileStore = new Map();
const printerQueues = new Map(); // agentId -> { activeJob, queue: [], disconnectTimer: null }
const jobsById = new Map(); // fileId -> job

function getPrinterQueue(agentId) {
  let pq = printerQueues.get(agentId);
  if (!pq) {
    pq = { activeJob: null, queue: [], disconnectTimer: null };
    printerQueues.set(agentId, pq);
  }
  return pq;
}

function serializeJob(job) {
  const pq = getPrinterQueue(job.agentId);
  const queueIdx = pq.queue.findIndex((j) => j.fileId === job.fileId);
  const isQueued = job.status === "queued" && queueIdx !== -1;
  const position = isQueued ? queueIdx + 1 : 0;
  const aheadCount = isQueued ? (pq.activeJob ? 1 : 0) + queueIdx : 0;

  return {
    fileId: job.fileId,
    originalName: job.originalName,
    copies: job.copies,
    color: job.color,
    agentId: job.agentId,
    agentName: job.agentName,
    status: job.status,
    position,
    aheadCount,
    queueLength: pq.queue.length,
    isPrinterBusy: Boolean(pq.activeJob),
    message: job.message || "",
    createdAt: job.createdAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
  };
}

function getAgentSummaries() {
  return [...agents.values()].map((a) => {
    const pq = getPrinterQueue(a.id);
    return {
      id: a.id,
      name: a.name,
      printerName: a.printerName,
      connectedAt: a.connectedAt,
      isBusy: Boolean(pq.activeJob),
      queueLength: pq.queue.length,
    };
  });
}

function emitJobUpdate(job) {
  io.to("job:" + job.fileId).emit("job:update", serializeJob(job));
}

function broadcastQueueState(agentId) {
  const pq = getPrinterQueue(agentId);
  if (pq.activeJob) emitJobUpdate(pq.activeJob);
  for (const queuedJob of pq.queue) {
    emitJobUpdate(queuedJob);
  }
  io.emit("agents:update", { agents: getAgentSummaries() });
}

function clearJobTimers(job) {
  if (job.timeout) {
    clearTimeout(job.timeout);
    job.timeout = null;
  }
  if (job.cancelTimeout) {
    clearTimeout(job.cancelTimeout);
    job.cancelTimeout = null;
  }
}

function finalizeActiveJob(agentId, status, message) {
  const pq = getPrinterQueue(agentId);
  const job = pq.activeJob;
  if (!job) return null;

  clearJobTimers(job);
  job.status = status;
  job.message = message;
  job.finishedAt = Date.now();
  job.buffer = null;
  pq.activeJob = null;

  emitJobUpdate(job);
  return job;
}

function processNextJob(agentId) {
  const pq = getPrinterQueue(agentId);
  if (pq.activeJob) return;

  const agentInfo = agents.get(agentId);
  const agentSocket = agentInfo && io.sockets.sockets.get(agentInfo.socketId);
  if (!agentInfo || !agentSocket) {
    broadcastQueueState(agentId);
    return;
  }

  while (pq.queue.length > 0) {
    const nextJob = pq.queue.shift();
    if (!nextJob || !nextJob.buffer) continue;

    nextJob.status = "printing";
    nextJob.startedAt = Date.now();
    nextJob.message = "Printing on " + agentInfo.name + "...";
    pq.activeJob = nextJob;

    const fileBase64 = nextJob.buffer.toString("base64");
    nextJob.buffer = null; // Free memory immediately once dispatched

    console.log(
      '\n Print job: "' +
        nextJob.originalName +
        '" x' +
        nextJob.copies +
        " (" +
        (nextJob.color ? "Colour" : "B&W") +
        ') -> agent "' +
        agentInfo.name +
        '" (remaining queue: ' +
        pq.queue.length +
        ")"
    );

    nextJob.timeout = setTimeout(() => {
      if (pq.activeJob && pq.activeJob.fileId === nextJob.fileId) {
        console.error('   TIMEOUT: "' + nextJob.originalName + '"');
        finalizeActiveJob(
          agentId,
          "failed",
          "Print agent timed out (15 min). Check the printer and agent."
        );
        processNextJob(agentId);
      }
    }, 15 * 60 * 1000);

    agentSocket.emit("print:execute", {
      fileId: nextJob.fileId,
      originalName: nextJob.originalName,
      fileBase64,
      copies: nextJob.copies,
      color: nextJob.color,
    });

    broadcastQueueState(agentId);
    return;
  }

  broadcastQueueState(agentId);
}

setInterval(() => {
  const tenMin = 10 * 60 * 1000;
  const fifteenMin = 15 * 60 * 1000;
  const now = Date.now();
  for (const [id, f] of fileStore) {
    if (now - f.uploadedAt > tenMin) {
      fileStore.delete(id);
      console.log("[CLEANUP] Auto-deleted stale file: " + f.originalName);
    }
  }
  for (const [id, job] of jobsById) {
    if (
      ["completed", "failed", "canceled"].includes(job.status) &&
      job.finishedAt &&
      now - job.finishedAt > fifteenMin
    ) {
      jobsById.delete(id);
    }
  }
}, 60 * 1000);

// --- Middleware ---------------------------------------------------------------
app.use(cors());
app.use(express.json());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 },
});

// --- Connected agents ---------------------------------------------------------
const agents = new Map();

// --- REST API -----------------------------------------------------------------

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", agents: agents.size, files: fileStore.size, uptime: Math.floor(process.uptime()) });
});

app.post("/api/upload", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: "No file" });
  const fileId = uuidv4();
  fileStore.set(fileId, {
    buffer: req.file.buffer,
    originalName: req.file.originalname,
    mimeType: req.file.mimetype,
    uploadedAt: Date.now(),
  });
  console.log('[UPLOAD] "' + req.file.originalname + '" (' + (req.file.size / 1024).toFixed(0) + ' KB) id=' + fileId);
  res.json({ success: true, fileId, size: req.file.size });
});

app.post("/api/print-job", express.json(), (req, res) => {
  const { fileId, copies = 1, color = true, shopId } = req.body;
  if (!fileId) return res.status(400).json({ success: false, error: "No fileId provided" });

  // Prevent duplicate submission if user clicks twice or retries
  const existingJob = jobsById.get(fileId);
  if (existingJob) {
    return res.json({ success: true, ...serializeJob(existingJob) });
  }

  const stored = fileStore.get(fileId);
  if (!stored) return res.status(404).json({ success: false, error: "File not found or expired. Please re-upload." });

  if (agents.size === 0) {
    return res.status(503).json({ success: false, error: "No printer connected right now. Please tell the shop owner." });
  }

  // Find the agent by shopId (matching agent.name or agent.id)
  let agentInfo;
  if (shopId) {
    agentInfo = [...agents.values()].find(a => a.name.toLowerCase() === shopId.toLowerCase() || a.id === shopId);
  }

  // Fallback: if no shopId provided or not found, use the first connected printer
  if (!agentInfo) {
    agentInfo = [...agents.values()][0];
  }
  const agentId = agentInfo.id;
  const agentSocket = io.sockets.sockets.get(agentInfo.socketId);
  const pq = getPrinterQueue(agentId);

  if (!agentSocket && !pq.offlineTimer) {
    agents.delete(agentId);
    broadcastQueueState(agentId);
    return res.status(503).json({ success: false, error: "Print agent disconnected. Please try again." });
  }

  const isColor = color !== false && color !== "false";
  const numCopies = Math.min(Math.max(parseInt(copies) || 1, 1), 20);

  const job = {
    fileId,
    originalName: stored.originalName,
    copies: numCopies,
    color: isColor,
    agentId,
    agentName: agentInfo.name,
    status: "queued",
    message: "",
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    buffer: stored.buffer,
    timeout: null,
    cancelTimeout: null,
    cancelRequested: false,
  };

  fileStore.delete(fileId);
  jobsById.set(fileId, job);
  pq.queue.push(job);

  if (pq.activeJob) {
    console.log(
      '\n [QUEUE] Added "' +
        job.originalName +
        '" x' +
        numCopies +
        ' -> agent "' +
        agentInfo.name +
        '" at position #' +
        pq.queue.length
    );
  }

  // Starts immediately if printer is idle; otherwise updates queue state
  processNextJob(agentId);

  res.json({ success: true, ...serializeJob(job) });
});

app.get("/api/job/:fileId", (req, res) => {
  const job = jobsById.get(req.params.fileId);
  if (!job) {
    return res.status(404).json({ success: false, error: "Job not found or expired." });
  }
  res.json({ success: true, ...serializeJob(job) });
});

app.get("/api/agents", (req, res) => {
  res.json({ agents: getAgentSummaries() });
});

// Cancel a print job - remove from queue if waiting, or relay cancel to agent if printing
app.post("/api/cancel", express.json(), async (req, res) => {
  const { fileId, originalName, shopId } = req.body;
  if (!fileId) return res.status(400).json({ success: false, error: "No fileId" });

  const job = jobsById.get(fileId);
  if (job) {
    const pq = getPrinterQueue(job.agentId);

    // 1. If still waiting in queue, remove immediately without bothering the printer
    if (job.status === "queued") {
      const idx = pq.queue.findIndex((j) => j.fileId === fileId);
      if (idx !== -1) pq.queue.splice(idx, 1);
      job.status = "canceled";
      job.message = "Print job removed from queue.";
      job.finishedAt = Date.now();
      job.buffer = null;
      console.log('[QUEUE] Canceled queued job "' + job.originalName + '"');
      emitJobUpdate(job);
      broadcastQueueState(job.agentId);
      return res.json({ success: true, removedFromQueue: true, message: job.message });
    }

    // 2. Do not allow cancel once printing has already started
    if (job.status === "printing") {
      return res.status(400).json({
        success: false,
        message: "Printing has already started and cannot be canceled.",
      });
    }

    // 3. If already finished
    return res.json({ success: false, message: "Job already " + job.status + "." });
  }

  return res.status(404).json({ success: false, error: "Queued job not found." });
});

// --- Socket.IO ----------------------------------------------------------------
io.on("connection", (socket) => {
  console.log("[WS] New connection: " + socket.id);
  socket.emit("agents:update", { agents: getAgentSummaries() });

  socket.on("job:subscribe", (data) => {
    const fileId = data && data.fileId;
    if (!fileId) return;
    socket.join("job:" + fileId);
    const job = jobsById.get(fileId);
    if (job) {
      socket.emit("job:update", serializeJob(job));
    }
  });

  socket.on("agent:register", (data) => {
    const { id, name, secret } = data;
    if (AGENT_SECRET && secret !== AGENT_SECRET) {
      console.warn('[WS] Agent rejected - wrong secret');
      socket.emit("agent:rejected", { reason: "Invalid secret" });
      socket.disconnect(true);
      return;
    }
    const printerName = data.printerName || '(unknown)';
    agents.set(id, { id, socketId: socket.id, name: name || socket.id, printerName, connectedAt: new Date().toISOString() });
    console.log('[WS] Agent printer: ' + printerName);
    socket.data.agentId = id;
    console.log('[WS] Agent registered: "' + name + '" (' + id + ')');

    const pq = getPrinterQueue(id);
    if (pq.offlineTimer) {
      clearTimeout(pq.offlineTimer);
      pq.offlineTimer = null;
    }
    if (pq.disconnectTimer) {
      clearTimeout(pq.disconnectTimer);
      pq.disconnectTimer = null;
    }

    socket.emit("agent:registered", { agentId: id });
    io.emit("agents:update", { agents: getAgentSummaries() });
    processNextJob(id);
  });

  socket.on("print:result", (data) => {
    const { fileId } = data;
    console.log('[WS] Print result for "' + data.originalName + '": ' + (data.success ? "OK" : "FAIL") + " " + data.message);

    const job = jobsById.get(fileId);
    if (job) {
      const pq = getPrinterQueue(job.agentId);
      if (pq.activeJob && pq.activeJob.fileId === fileId) {
        const finalStatus = job.cancelRequested ? "canceled" : data.success ? "completed" : "failed";
        const finalMessage = job.cancelRequested
          ? "Print job canceled."
          : data.message || (data.success ? "File printed!" : "Print failed.");
        finalizeActiveJob(job.agentId, finalStatus, finalMessage);
        processNextJob(job.agentId);
      }
    }
  });

  // Relay cancel request from REST to the agent
  socket.on("print:cancel:request", (data) => {
    socket.emit("print:cancel", data);
  });

  // Agent sends back cancel result - relay via event
  socket.on("print:cancel:result", (data) => {
    io.emit("print:cancel:result:" + data.fileId, data);
    console.log('[WS] Cancel result for "' + data.fileId + '": ' + (data.success ? 'OK' : 'FAIL'));
  });

  socket.on("disconnect", (reason) => {
    const agentId = socket.data.agentId;
    if (!agentId) return;

    const current = agents.get(agentId);
    // Ignore disconnect from an older/replaced socket so it never deletes the active connection
    if (!current || current.socketId !== socket.id) {
      console.log('[WS] Ignored stale socket disconnect for agent ' + agentId + ' (' + reason + ')');
      return;
    }

    console.log('[WS] Agent socket disconnected: "' + current.name + '" - ' + reason + ' (waiting for reconnect)');
    const pq = getPrinterQueue(agentId);
    const disconnectedSocketId = socket.id;

    // 10s grace period before marking agent offline (avoids false "offline" on brief proxy blips)
    if (!pq.offlineTimer) {
      pq.offlineTimer = setTimeout(() => {
        pq.offlineTimer = null;
        const latest = agents.get(agentId);
        if (latest && latest.socketId === disconnectedSocketId) {
          agents.delete(agentId);
          console.log('[WS] Agent marked offline after grace period: "' + latest.name + '"');
          io.emit("agents:update", { agents: getAgentSummaries() });
        }
      }, 10000);
    }

    // 30s grace period before failing active/queued jobs
    if ((pq.activeJob || pq.queue.length > 0) && !pq.disconnectTimer) {
      pq.disconnectTimer = setTimeout(() => {
        pq.disconnectTimer = null;
        const latest = agents.get(agentId);
        if (!latest || latest.socketId === disconnectedSocketId) {
          if (pq.activeJob) {
            finalizeActiveJob(agentId, "failed", "Print agent stayed disconnected during printing. Please try again.");
          }
          while (pq.queue.length > 0) {
            const qJob = pq.queue.shift();
            qJob.status = "failed";
            qJob.message = "Printer agent stayed disconnected. Please try again.";
            qJob.finishedAt = Date.now();
            qJob.buffer = null;
            emitJobUpdate(qJob);
          }
          io.emit("agents:update", { agents: getAgentSummaries() });
        }
      }, 30000);
    }
  });
});

// --- Inline HTML UI (what the phone sees) ------------------------------------
const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0" />
  <title>PrintScan - Wireless Print</title>
  <meta name="description" content="Upload a file and print it wirelessly from any device, anywhere in the world." />
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700;800;900&display=swap" rel="stylesheet" />
  <script src="/socket.io/socket.io.js"></script>
  <style>
    *,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
    :root{--bg:#09090f;--surface2:rgba(255,255,255,0.04);--border:rgba(255,255,255,0.08);--accent:#8b5cf6;--accent2:#a78bfa;--accentdark:#6d28d9;--glow:rgba(139,92,246,0.25);--cyan:#06b6d4;--success:#10b981;--warn:#f59e0b;--error:#ef4444;--txt:#f8fafc;--txt2:#94a3b8;--txt3:#475569}
    html,body{min-height:100%;font-family:'Outfit',system-ui,sans-serif;background:var(--bg);color:var(--txt);-webkit-font-smoothing:antialiased;overflow-x:hidden}
    .bg-grid{position:fixed;inset:0;z-index:0;pointer-events:none;background-image:linear-gradient(rgba(139,92,246,.04) 1px,transparent 1px),linear-gradient(90deg,rgba(139,92,246,.04) 1px,transparent 1px);background-size:56px 56px}
    .orb1{position:fixed;top:-220px;left:-220px;width:580px;height:580px;background:radial-gradient(circle,rgba(139,92,246,.15) 0%,transparent 70%);pointer-events:none;z-index:0}
    .orb2{position:fixed;bottom:-180px;right:-120px;width:500px;height:500px;background:radial-gradient(circle,rgba(6,182,212,.1) 0%,transparent 70%);pointer-events:none;z-index:0}
    .page{position:relative;z-index:1;min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:48px 16px 80px}
    .header{text-align:center;max-width:600px;margin-bottom:44px}
    .badge{display:inline-flex;align-items:center;gap:8px;padding:5px 16px;background:rgba(139,92,246,.15);border:1px solid rgba(139,92,246,.4);border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#a78bfa;margin-bottom:20px}
    .badge .dot{width:6px;height:6px;background:#a78bfa;border-radius:50%;animation:blink 2s infinite}
    @keyframes blink{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(1.5)}}
    h1{font-size:clamp(2rem,6vw,3.4rem);font-weight:900;line-height:1.08;letter-spacing:-.03em;background:linear-gradient(135deg,#f8fafc 0%,#a78bfa 55%,#67e8f9 100%);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;margin-bottom:14px}
    .subtitle{font-size:1rem;color:var(--txt2);line-height:1.65;max-width:440px;margin:0 auto}
    .steps{display:flex;align-items:center;gap:10px;margin-bottom:36px;flex-wrap:wrap;justify-content:center}
    .step{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--txt3)}
    .step.active{color:var(--accent2)}.step.done{color:var(--success)}
    .step-n{width:26px;height:26px;border-radius:50%;background:var(--surface2);border:1px solid var(--border);display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;flex-shrink:0}
    .step.active .step-n{background:rgba(139,92,246,.2);border-color:var(--accent);color:var(--accent2)}
    .step.done .step-n{background:rgba(16,185,129,.2);border-color:var(--success);color:var(--success)}
    .arrow{color:var(--txt3);font-size:14px}
    .card{width:100%;max-width:620px;background:rgba(255,255,255,.04);border:1px solid var(--border);border-radius:24px;backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);padding:36px;transition:border-color .3s}
    .card:hover{border-color:rgba(139,92,246,.3)}
    .agent-status{display:flex;align-items:center;gap:10px;padding:10px 16px;background:rgba(255,255,255,.03);border:1px solid var(--border);border-radius:12px;margin-bottom:28px;font-size:.82rem;color:var(--txt2)}
    .agent-dot{width:8px;height:8px;border-radius:50%;background:var(--txt3);flex-shrink:0;transition:background .5s}
    .agent-dot.online{background:var(--success);box-shadow:0 0 8px rgba(16,185,129,.6);animation:pulse 2s infinite}
    .agent-dot.busy{background:var(--warn);box-shadow:0 0 8px rgba(245,158,11,.6);animation:pulse 1.5s infinite}
    .agent-dot.offline{background:var(--error)}
    @keyframes pulse{0%,100%{opacity:1}50%{opacity:.5}}
    #drop-zone{border:2px dashed var(--border);border-radius:16px;padding:56px 28px;text-align:center;cursor:pointer;transition:all .3s ease;position:relative;overflow:hidden}
    #drop-zone::after{content:'';position:absolute;inset:0;background:radial-gradient(ellipse at 50% 120%,rgba(139,92,246,.12),transparent 65%);opacity:0;transition:opacity .3s}
    #drop-zone:hover,#drop-zone.over{border-color:var(--accent)}
    #drop-zone:hover::after,#drop-zone.over::after{opacity:1}
    #drop-zone.over{transform:scale(1.01);background:rgba(139,92,246,.05)}
    .upload-icon{width:76px;height:76px;margin:0 auto 20px;background:linear-gradient(135deg,var(--accentdark),var(--accent));border-radius:20px;display:flex;align-items:center;justify-content:center;box-shadow:0 0 40px var(--glow);position:relative;z-index:1}
    .upload-icon svg{width:34px;height:34px}
    #drop-zone h3{font-size:1.15rem;font-weight:700;margin-bottom:8px;position:relative;z-index:1}
    #drop-zone p{font-size:.875rem;color:var(--txt2);margin-bottom:22px;position:relative;z-index:1}
    .chips{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;position:relative;z-index:1}
    .chip{padding:4px 14px;background:rgba(255,255,255,.05);border:1px solid var(--border);border-radius:999px;font-size:11px;font-weight:600;color:var(--txt2);letter-spacing:.04em}
    #preview{display:none;align-items:center;gap:16px;padding:18px 20px;background:rgba(255,255,255,.03);border:1px solid var(--border);border-radius:14px}
    .file-icon{width:54px;height:54px;border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:800;letter-spacing:.04em;flex-shrink:0}
    .file-icon.pdf{background:rgba(239,68,68,.15);color:#f87171}.file-icon.word{background:rgba(37,99,235,.15);color:#60a5fa}.file-icon.img{background:rgba(16,185,129,.15);color:#34d399}.file-icon.other{background:rgba(139,92,246,.15);color:#a78bfa}
    .file-details{flex:1;min-width:0}
    .file-name{font-size:.95rem;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .file-meta{font-size:.78rem;color:var(--txt3);margin-top:4px}
    .progress-wrap{margin-top:10px}
    .progress-track{height:4px;background:rgba(255,255,255,.06);border-radius:99px;overflow:hidden}
    .progress-fill{height:100%;background:linear-gradient(90deg,var(--accent),var(--cyan));border-radius:99px;transition:width .25s ease;width:0%}
    .copies-row{display:flex;align-items:center;gap:12px;margin:28px 0 16px}
    .copies-label{font-size:.875rem;color:var(--txt2)}
    .copies-input{width:72px;padding:8px 12px;background:rgba(255,255,255,.06);border:1px solid var(--border);border-radius:10px;color:var(--txt);font-family:'Outfit',sans-serif;font-size:.9rem;outline:none;transition:border-color .2s}
    .copies-input:focus{border-color:var(--accent)}
    .color-row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:16px 0 20px}
    .color-label{font-size:.875rem;color:var(--txt2);font-weight:500}
    .color-toggle-group{display:flex;gap:8px}
    .color-btn{padding:8px 14px;border-radius:10px;background:rgba(255,255,255,.05);border:1px solid var(--border);color:var(--txt2);font-family:'Outfit',sans-serif;font-size:.85rem;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:6px;transition:all .2s ease}
    .color-btn:hover{border-color:rgba(139,92,246,.5)}
    .color-btn.active{background:rgba(139,92,246,.25);border-color:var(--accent);color:#fff;box-shadow:0 0 14px rgba(139,92,246,.3)}
    .divider{display:flex;align-items:center;gap:14px;margin:28px 0 22px;color:var(--txt3);font-size:.75rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
    .divider::before,.divider::after{content:'';flex:1;height:1px;background:var(--border)}
    .rm-btn{width:32px;height:32px;border:none;background:rgba(239,68,68,.1);color:var(--error);border-radius:8px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .2s;flex-shrink:0}
    .rm-btn:hover{background:rgba(239,68,68,.22)}.rm-btn svg{width:16px;height:16px}
    .queue-hint{display:none;align-items:center;gap:10px;padding:11px 14px;margin-bottom:14px;border-radius:12px;background:rgba(245,158,11,.12);border:1px solid rgba(245,158,11,.35);color:#fbbf24;font-size:.84rem;font-weight:500;line-height:1.45}
    #queue-card{display:none;margin-top:18px;padding:20px;border-radius:16px;background:linear-gradient(135deg,rgba(245,158,11,.12),rgba(139,92,246,.12));border:1px solid rgba(245,158,11,.4);animation:slide-up .3s ease}
    .queue-top{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px}
    .queue-pill{display:inline-flex;align-items:center;gap:7px;padding:4px 12px;border-radius:999px;background:rgba(245,158,11,.18);border:1px solid rgba(245,158,11,.45);color:#fbbf24;font-size:11px;font-weight:800;letter-spacing:.08em;text-transform:uppercase}
    .queue-pill .qdot{width:7px;height:7px;border-radius:50%;background:#fbbf24;animation:pulse 1.3s infinite}
    .queue-live{font-size:11px;color:var(--txt2);font-weight:600}
    .queue-pos-row{display:flex;align-items:center;gap:16px;margin-bottom:10px}
    .queue-num{min-width:64px;height:64px;padding:0 12px;border-radius:16px;background:rgba(245,158,11,.2);border:1px solid rgba(245,158,11,.5);display:flex;align-items:center;justify-content:center;font-size:1.65rem;font-weight:900;color:#fde68a;flex-shrink:0}
    .queue-title{font-size:1.05rem;font-weight:700;color:#fff;margin-bottom:4px}
    .queue-sub{font-size:.86rem;color:#cbd5e1;line-height:1.45}
    .queue-file{font-size:.8rem;color:var(--txt2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}
    .queue-footer{margin-top:14px;padding-top:12px;border-top:1px solid rgba(255,255,255,.08);display:flex;align-items:center;justify-content:space-between;gap:12px}
    .leave-queue-btn{padding:7px 14px;background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.35);border-radius:10px;color:#fca5a5;font-family:'Outfit',sans-serif;font-size:.8rem;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px;flex-shrink:0;transition:background .2s,border-color .2s,color .2s}
    .leave-queue-btn:hover:not(:disabled){background:rgba(239,68,68,.2);border-color:rgba(239,68,68,.6);color:#fff}
    .leave-queue-btn:disabled{opacity:.45;cursor:not-allowed}
    #done-card{display:none;margin-top:18px;padding:22px;border-radius:16px;background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.4);animation:slide-up .3s ease}
    .done-row{display:flex;align-items:flex-start;gap:14px}
    .done-icon{width:44px;height:44px;border-radius:12px;background:rgba(16,185,129,.22);border:1px solid rgba(16,185,129,.45);color:#34d399;display:flex;align-items:center;justify-content:center;flex-shrink:0}
    .done-icon svg{width:22px;height:22px}
    .done-title{font-size:1.1rem;font-weight:800;color:#ecfdf5;margin-bottom:4px}
    .done-sub{font-size:.87rem;color:#a7f3d0;line-height:1.45}
    .another-btn{margin-top:16px;width:100%;padding:12px 18px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.14);border-radius:12px;color:#fff;font-family:'Outfit',sans-serif;font-size:.9rem;font-weight:700;cursor:pointer;transition:background .2s,border-color .2s}
    .another-btn:hover{background:rgba(255,255,255,.12);border-color:rgba(139,92,246,.5)}
    #print-btn{width:100%;padding:18px 28px;background:linear-gradient(135deg,var(--accentdark) 0%,var(--accent) 50%,var(--cyan) 100%);background-size:200% auto;border:none;border-radius:14px;color:#fff;font-family:'Outfit',sans-serif;font-size:1.05rem;font-weight:800;letter-spacing:.01em;cursor:pointer;transition:background-position .4s,transform .15s,box-shadow .3s,opacity .2s;box-shadow:0 0 36px var(--glow);display:flex;align-items:center;justify-content:center;gap:10px}
    #print-btn:hover:not(:disabled){background-position:right center;transform:translateY(-2px);box-shadow:0 10px 50px var(--glow)}
    #print-btn:active:not(:disabled){transform:translateY(0)}
    #print-btn:disabled{opacity:.4;cursor:not-allowed}
    #print-btn svg{width:20px;height:20px}
    #status{display:none;margin-top:18px;padding:14px 18px;border-radius:12px;font-size:.9rem;font-weight:500;align-items:center;gap:10px;animation:slide-up .3s ease}
    @keyframes slide-up{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
    #status.success{background:rgba(16,185,129,.18);border:1px solid rgba(16,185,129,.3);color:#34d399}
    #status.error{background:rgba(239,68,68,.15);border:1px solid rgba(239,68,68,.3);color:#f87171}
    #status.loading{background:rgba(139,92,246,.15);border:1px solid rgba(139,92,246,.35);color:#a78bfa}
    .spin{width:18px;height:18px;flex-shrink:0;border:2px solid rgba(255,255,255,.25);border-top-color:#fff;border-radius:50%;animation:rot .7s linear infinite}
    @keyframes rot{to{transform:rotate(360deg)}}
    @media(max-width:500px){.card{padding:22px 16px}#drop-zone{padding:40px 16px}h1{font-size:2.1rem}}
  </style>
</head>
<body>
<div class="bg-grid"></div><div class="orb1"></div><div class="orb2"></div>
<div class="page">
  <header class="header">
    <div class="badge"><span class="dot"></span> Wireless Print</div>
    <h1>Print From<br>Anywhere</h1>
    <p class="subtitle">Upload any file and send it to the printer — works on any internet, no WiFi sharing needed.</p>
  </header>
  <div class="steps" id="steps">
    <div class="step active" id="s1"><span class="step-n">1</span> Upload file</div>
    <span class="arrow">&#8250;</span>
    <div class="step" id="s2"><span class="step-n">2</span> Click Print</div>
    <span class="arrow">&#8250;</span>
    <div class="step" id="s3"><span class="step-n">3</span> Done!</div>
  </div>
  <div class="card">
    <div class="agent-status" id="agent-status">
      <div class="agent-dot" id="agent-dot"></div>
      <span id="agent-label">Checking printer status...</span>
    </div>
    <div id="drop-zone" role="button" tabindex="0" aria-label="Upload file">
      <div class="upload-icon" aria-hidden="true">
        <svg fill="none" viewBox="0 0 24 24" stroke="white" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"/></svg>
      </div>
      <h3>Drop your file here</h3>
      <p>or tap to choose from your device</p>
      <div class="chips"><span class="chip">PDF</span><span class="chip">Word</span><span class="chip">JPG / PNG</span><span class="chip">Any File</span></div>
    </div>
    <div id="preview">
      <div class="file-icon other" id="file-icon" aria-hidden="true">FILE</div>
      <div class="file-details">
        <div class="file-name" id="file-name">filename.pdf</div>
        <div class="file-meta" id="file-meta">0 KB</div>
        <div class="progress-wrap" id="prog-wrap" style="display:none"><div class="progress-track"><div class="progress-fill" id="prog-fill"></div></div></div>
      </div>
      <button class="rm-btn" id="rm-btn" aria-label="Remove file">
        <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
      </button>
    </div>
    <div id="print-section" style="display:none">
      <div class="copies-row">
        <label class="copies-label" for="copies">Copies:</label>
        <input class="copies-input" type="number" id="copies" min="1" max="20" value="1" />
      </div>
      <div class="color-row">
        <label class="color-label">Colour Print:</label>
        <div class="color-toggle-group">
          <button type="button" class="color-btn active" id="btn-color-yes" aria-pressed="true">Yes (Colour)</button>
          <button type="button" class="color-btn" id="btn-color-no" aria-pressed="false">No (B&amp;W)</button>
        </div>
      </div>
      <div class="divider">Ready to print</div>
      <div class="queue-hint" id="queue-hint"></div>
      <button id="print-btn" disabled aria-label="Send to printer">
        <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 9V2h12v7M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2M6 14h12v8H6v-8z"/></svg>
        Print
      </button>
    </div>
    <div id="queue-card" aria-live="polite">
      <div class="queue-top">
        <span class="queue-pill"><span class="qdot"></span> In Queue</span>
        <span class="queue-live" id="queue-live">Auto-updating</span>
      </div>
      <div class="queue-pos-row">
        <div class="queue-num" id="queue-num">#1</div>
        <div>
          <div class="queue-title" id="queue-title">Waiting in print queue</div>
          <div class="queue-sub" id="queue-sub">1 job ahead of you.</div>
        </div>
      </div>
      <div class="queue-footer">
        <div class="queue-file" id="queue-file"></div>
        <button type="button" class="leave-queue-btn" id="leave-queue-btn" aria-label="Leave print queue">
          <svg width="14" height="14" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
          Leave Queue
        </button>
      </div>
    </div>
    <div id="done-card" role="status" aria-live="polite">
      <div class="done-row">
        <div class="done-icon" aria-hidden="true">
          <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>
        </div>
        <div>
          <div class="done-title" id="done-title">Printed Successfully!</div>
          <div class="done-sub" id="done-sub">Your file has been printed. Please collect your pages from the printer.</div>
        </div>
      </div>
      <button type="button" class="another-btn" id="another-btn">Print Another File</button>
    </div>
    <div id="status" role="alert" aria-live="polite"></div>
  </div>
</div>
<input type="file" id="file-input" style="display:none" aria-hidden="true" />
<script>
(function(){
  const dropZone=document.getElementById('drop-zone'),fileInput=document.getElementById('file-input'),
    preview=document.getElementById('preview'),fileIcon=document.getElementById('file-icon'),
    fileName=document.getElementById('file-name'),fileMeta=document.getElementById('file-meta'),
    progWrap=document.getElementById('prog-wrap'),progFill=document.getElementById('prog-fill'),
    rmBtn=document.getElementById('rm-btn'),printSec=document.getElementById('print-section'),
    printBtn=document.getElementById('print-btn'),statusEl=document.getElementById('status'),
    copiesIn=document.getElementById('copies'),agentDot=document.getElementById('agent-dot'),
    agentLabel=document.getElementById('agent-label'),
    s1=document.getElementById('s1'),s2=document.getElementById('s2'),s3=document.getElementById('s3'),
    btnColorYes=document.getElementById('btn-color-yes'),btnColorNo=document.getElementById('btn-color-no'),
    queueHint=document.getElementById('queue-hint'),queueCard=document.getElementById('queue-card'),
    queueNum=document.getElementById('queue-num'),queueTitle=document.getElementById('queue-title'),
    queueSub=document.getElementById('queue-sub'),queueFile=document.getElementById('queue-file'),
    leaveQueueBtn=document.getElementById('leave-queue-btn'),doneCard=document.getElementById('done-card'),
    doneTitle=document.getElementById('done-title'),doneSub=document.getElementById('done-sub'),
    anotherBtn=document.getElementById('another-btn');

  const STORAGE_KEY='printscan_active_job_id';
  let currentFile=null,fileReady=false,isColourSelected=true,currentFileId=null,needsReupload=false;
  let activeJobId=null,jobPollTimer=null,resetTimer=null;

  const urlParams=new URLSearchParams(window.location.search);
  const targetShop=urlParams.get('shop')||'';

  const socket=(typeof io==='function')?io():null;
  if(socket){
    socket.on('connect',function(){
      if(activeJobId)socket.emit('job:subscribe',{fileId:activeJobId});
    });
    socket.on('agents:update',function(d){
      if(d&&d.agents)renderAgents(d.agents);
    });
    socket.on('job:update',function(job){
      if(job&&job.fileId===activeJobId)applyJobUpdate(job);
    });
  }

  function renderAgents(agentList){
    let foundAgent=null;
    if(targetShop){
      foundAgent=agentList.find(function(a){return a.name.toLowerCase()===targetShop.toLowerCase()||a.id===targetShop;});
    }else if(agentList&&agentList.length>0){
      foundAgent=agentList[0];
    }

    if(foundAgent){
      if(foundAgent.isBusy){
        agentDot.className='agent-dot busy';
        const qTxt=foundAgent.queueLength>0?(' ('+(foundAgent.queueLength)+' in queue)'):'';
        agentLabel.textContent='Printer busy — '+foundAgent.name+' (1 printing'+qTxt+')';
        if(!activeJobId&&fileReady){
          const nextPos=foundAgent.queueLength+1;
          queueHint.style.display='flex';
          queueHint.textContent='Printer is busy right now. Clicking Print will place you at Queue #'+nextPos+'.';
        }else{
          queueHint.style.display='none';
        }
      }else{
        agentDot.className='agent-dot online';
        agentLabel.textContent='Printer ready — '+foundAgent.name;
        queueHint.style.display='none';
      }
    }else{
      agentDot.className='agent-dot offline';
      queueHint.style.display='none';
      agentLabel.textContent=targetShop?('Printer offline: '+targetShop):'No printer connected. Scan a shop QR code.';
    }
  }

  async function checkAgentStatus(){
    try{
      const r=await fetch('/api/agents');
      const d=await r.json();
      renderAgents(d.agents||[]);
    }catch(_){
      agentDot.className='agent-dot offline';
      agentLabel.textContent='Cannot reach server.';
    }
  }
  checkAgentStatus();
  setInterval(checkAgentStatus,5000);

  btnColorYes.addEventListener('click',function(){
    if(activeJobId)return;
    isColourSelected=true;
    btnColorYes.classList.add('active');btnColorYes.setAttribute('aria-pressed','true');
    btnColorNo.classList.remove('active');btnColorNo.setAttribute('aria-pressed','false');
  });
  btnColorNo.addEventListener('click',function(){
    if(activeJobId)return;
    isColourSelected=false;
    btnColorNo.classList.add('active');btnColorNo.setAttribute('aria-pressed','true');
    btnColorYes.classList.remove('active');btnColorYes.setAttribute('aria-pressed','false');
  });

  function fmtBytes(b){if(b<1024)return b+' B';if(b<1048576)return(b/1024).toFixed(1)+' KB';return(b/1048576).toFixed(1)+' MB';}
  function getCategory(name){const ext=name.split('.').pop().toLowerCase();if(ext==='pdf')return'pdf';if(['doc','docx'].includes(ext))return'word';if(['jpg','jpeg','png','gif','bmp','webp','tiff','svg'].includes(ext))return'img';return'other';}
  function getIconLabel(cat){return{pdf:'PDF',word:'DOC',img:'IMG',other:'FILE'}[cat];}

  function showStatus(msg,type){
    statusEl.className='status '+type;
    statusEl.style.display='flex';
    statusEl.innerHTML='';
    if(type==='loading'){
      const sp=document.createElement('div');
      sp.className='spin';
      statusEl.appendChild(sp);
    }else{
      const sym=document.createElement('span');
      sym.textContent=type==='success'?'\u2713 ':'\u2715 ';
      sym.style.fontWeight='800';
      statusEl.appendChild(sym);
    }
    const txt=document.createElement('span');
    txt.textContent=msg;
    statusEl.appendChild(txt);
  }
  function hideStatus(){statusEl.style.display='none';statusEl.innerHTML='';}
  function setStep(n){[s1,s2,s3].forEach(function(s,i){s.className='step'+(i<n-1?' done':i===n-1?' active':'');});}

  function stopJobPolling(){
    if(jobPollTimer){clearInterval(jobPollTimer);jobPollTimer=null;}
  }

  function setControlsLocked(locked){
    copiesIn.disabled=locked;
    rmBtn.disabled=locked;
    rmBtn.style.opacity=locked?'0.35':'1';
    printBtn.disabled=locked||!fileReady;
  }

  function reset(){
    stopJobPolling();
    if(resetTimer){clearTimeout(resetTimer);resetTimer=null;}
    activeJobId=null;
    try{sessionStorage.removeItem(STORAGE_KEY);}catch(_){}
    currentFile=null;fileReady=false;currentFileId=null;window._uploadedFileId=null;needsReupload=false;
    dropZone.style.display='';
    preview.style.display='none';
    printSec.style.display='none';
    progWrap.style.display='none';
    queueCard.style.display='none';
    doneCard.style.display='none';
    queueHint.style.display='none';
    leaveQueueBtn.disabled=false;
    setControlsLocked(false);
    printBtn.disabled=true;
    hideStatus();
    setStep(1);
    checkAgentStatus();
  }

  function uploadFileAsync(file){
    return new Promise(function(resolve,reject){
      progFill.style.width='0%';
      progWrap.style.display='';
      const fd=new FormData();
      fd.append('file',file);
      const xhr=new XMLHttpRequest();
      xhr.open('POST','/api/upload');
      xhr.upload.onprogress=function(e){if(e.lengthComputable)progFill.style.width=Math.round(e.loaded/e.total*100)+'%';};
      xhr.onload=function(){
        progWrap.style.display='none';
        if(xhr.status===200){
          const res=JSON.parse(xhr.responseText);
          window._uploadedFileId=res.fileId;
          currentFileId=res.fileId;
          needsReupload=false;
          resolve(res.fileId);
        }else{
          reject(new Error('Upload failed. Please try again.'));
        }
      };
      xhr.onerror=function(){progWrap.style.display='none';reject(new Error('Network error.'));};
      xhr.send(fd);
    });
  }

  function handleFile(file){
    if(!file)return;
    if(resetTimer){clearTimeout(resetTimer);resetTimer=null;}
    currentFile=file;fileReady=false;printBtn.disabled=true;needsReupload=false;
    const cat=getCategory(file.name);
    fileIcon.className='file-icon '+cat;
    fileIcon.textContent=getIconLabel(cat);
    fileName.textContent=file.name;
    fileMeta.textContent=fmtBytes(file.size)+' — Uploading...';
    dropZone.style.display='none';
    preview.style.display='flex';
    printSec.style.display='block';
    queueCard.style.display='none';
    doneCard.style.display='none';
    hideStatus();
    setStep(2);

    uploadFileAsync(file).then(function(){
      fileMeta.textContent=fmtBytes(file.size)+' — Ready';
      fileReady=true;
      printBtn.disabled=false;
      checkAgentStatus();
    }).catch(function(err){
      showStatus(err.message,'error');
      reset();
    });
  }

  function applyJobUpdate(job){
    if(!job)return;
    if(job.status==='queued'){
      setControlsLocked(true);
      hideStatus();
      queueHint.style.display='none';
      queueCard.style.display='block';
      queueNum.textContent='#'+job.position;
      if(job.position===1){
        queueTitle.textContent='You are next in queue!';
        queueSub.textContent='1 job is currently printing ahead of you on '+job.agentName+'. Your print will start automatically right after.';
      }else{
        const waitingAhead=job.position-1;
        queueTitle.textContent='Queue Position #'+job.position;
        queueSub.textContent=job.aheadCount+' jobs ahead of you (1 printing, '+waitingAhead+' waiting) on '+job.agentName+'.';
      }
      queueFile.textContent=job.originalName+' ('+job.copies+(job.copies===1?' copy':' copies')+', '+(job.color?'Colour':'B&W')+')';
      leaveQueueBtn.disabled=false;
      doneCard.style.display='none';
      setStep(3);
      return;
    }

    if(job.status==='printing'){
      setControlsLocked(true);
      queueCard.style.display='none';
      doneCard.style.display='none';
      queueHint.style.display='none';
      showStatus('Printing now on '+job.agentName+' ('+job.originalName+')...','loading');
      setStep(3);
      return;
    }

    // Terminal states: completed, failed, canceled
    stopJobPolling();
    activeJobId=null;
    try{sessionStorage.removeItem(STORAGE_KEY);}catch(_){}
    queueCard.style.display='none';
    leaveQueueBtn.disabled=false;
    setControlsLocked(false);

    if(job.status==='completed'){
      hideStatus();
      printSec.style.display='none';
      doneTitle.textContent='Printed Successfully!';
      doneSub.textContent='"'+job.originalName+'" has been printed ('+(job.message||'Done')+'). Please collect your pages from the printer.';
      doneCard.style.display='block';
      s1.className='step done';s2.className='step done';s3.className='step done';
      checkAgentStatus();
    }else{
      doneCard.style.display='none';
      needsReupload=true;
      window._uploadedFileId=null;
      showStatus(job.message||'Print did not complete.','error');
      setStep(2);
      printBtn.disabled=!currentFile;
      checkAgentStatus();
    }
  }

  function startTrackingJob(job){
    activeJobId=job.fileId;
    currentFileId=job.fileId;
    try{sessionStorage.setItem(STORAGE_KEY,job.fileId);}catch(_){}
    if(socket)socket.emit('job:subscribe',{fileId:job.fileId});
    applyJobUpdate(job);

    stopJobPolling();
    jobPollTimer=setInterval(async function(){
      if(!activeJobId)return stopJobPolling();
      try{
        const r=await fetch('/api/job/'+encodeURIComponent(activeJobId));
        if(r.status===404){
          stopJobPolling();
          activeJobId=null;
          try{sessionStorage.removeItem(STORAGE_KEY);}catch(_){}
          return;
        }
        const d=await r.json();
        if(d&&d.success)applyJobUpdate(d);
      }catch(_){}
    },2000);
  }

  // Restore active queued/printing job if user refreshed browser
  (async function restoreActiveJob(){
    let savedId=null;
    try{savedId=sessionStorage.getItem(STORAGE_KEY);}catch(_){}
    if(!savedId)return;
    try{
      const r=await fetch('/api/job/'+encodeURIComponent(savedId));
      if(!r.ok){
        try{sessionStorage.removeItem(STORAGE_KEY);}catch(_){}
        return;
      }
      const job=await r.json();
      if(job&&job.success&&(job.status==='queued'||job.status==='printing')){
        dropZone.style.display='none';
        preview.style.display='flex';
        const cat=getCategory(job.originalName);
        fileIcon.className='file-icon '+cat;
        fileIcon.textContent=getIconLabel(cat);
        fileName.textContent=job.originalName;
        fileMeta.textContent='Active job restored';
        printSec.style.display='block';
        copiesIn.value=job.copies||1;
        startTrackingJob(job);
      }else{
        try{sessionStorage.removeItem(STORAGE_KEY);}catch(_){}
      }
    }catch(_){}
  })();

  dropZone.addEventListener('click',()=>fileInput.click());
  dropZone.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' ')fileInput.click();});
  dropZone.addEventListener('dragover',e=>{e.preventDefault();dropZone.classList.add('over');});
  dropZone.addEventListener('dragleave',()=>dropZone.classList.remove('over'));
  dropZone.addEventListener('drop',e=>{e.preventDefault();dropZone.classList.remove('over');const f=e.dataTransfer.files[0];if(f)handleFile(f);});
  fileInput.addEventListener('change',e=>{const f=e.target.files[0];if(f)handleFile(f);e.target.value='';});
  rmBtn.addEventListener('click',reset);

  printBtn.addEventListener('click',async function(){
    if(activeJobId)return;
    printBtn.disabled=true;
    hideStatus();
    showStatus('Submitting print job...','loading');
    setStep(3);
    try{
      let fileIdToUse=window._uploadedFileId;
      if((!fileIdToUse||needsReupload)&&currentFile){
        showStatus('Re-uploading file...','loading');
        fileIdToUse=await uploadFileAsync(currentFile);
        fileReady=true;
      }
      if(!fileIdToUse)throw new Error('Please upload a file first.');

      const reqBody={
        fileId:fileIdToUse,
        originalName:currentFile?currentFile.name:'document',
        copies:parseInt(copiesIn.value)||1,
        color:isColourSelected,
        shopId:targetShop
      };
      const res=await fetch('/api/print-job',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify(reqBody)
      });
      const data=await res.json();
      if(!data.success)throw new Error(data.error||'Unknown error');
      startTrackingJob(data);
    }catch(err){
      const msg=(err&&err.message)?err.message:String(err||'Unknown error');
      showStatus('Print error: '+msg,'error');
      printBtn.disabled=false;
      setStep(2);
    }
  });

  anotherBtn.addEventListener('click',reset);

  leaveQueueBtn.addEventListener('click',async function(){
    const idToCancel=activeJobId||currentFileId;
    if(!idToCancel)return;
    leaveQueueBtn.disabled=true;
    try{
      const res=await fetch('/api/cancel',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({fileId:idToCancel,shopId:targetShop})
      });
      const data=await res.json();
      if(data.removedFromQueue){
        applyJobUpdate({
          fileId:idToCancel,
          originalName:currentFile?currentFile.name:fileName.textContent,
          status:'canceled',
          message:data.message||'Removed from print queue.'
        });
      }else if(!data.success){
        showStatus(data.message||'Could not leave queue.','error');
        leaveQueueBtn.disabled=false;
      }
    }catch(e){
      showStatus('Cancel request failed: '+e.message,'error');
      leaveQueueBtn.disabled=false;
    }
  });
})();
</script>
</body>
</html>`;

app.get("/", (req, res) => res.send(HTML));

// --- Start --------------------------------------------------------------------
server.listen(PORT, "0.0.0.0", () => {
  console.log("\n PrintScan Cloud Server Ready on port " + PORT);
});
