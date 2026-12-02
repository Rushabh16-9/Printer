const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const multer = require("multer");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const { v4: uuidv4 } = require("uuid");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
  maxHttpBufferSize: 100 * 1024 * 1024, // 100MB
});

app.use(cors());
app.use(express.json());

// Ensure uploads directory exists
const UPLOADS_DIR = path.join(__dirname, "uploads");
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

// Multer storage config
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const uniqueName = `${uuidv4()}-${file.originalname}`;
    cb(null, uniqueName);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
});

// Track connected agents & per-agent print queues
const connectedAgents = new Map(); // socketId -> { id, name, socketId }
const agentQueues = new Map(); // agentSocketId -> { activeJob, queue: [] }

function getQueueState(agentSocketId) {
  let state = agentQueues.get(agentSocketId);
  if (!state) {
    state = { activeJob: null, queue: [] };
    agentQueues.set(agentSocketId, state);
  }
  return state;
}

function getAgentList() {
  return Array.from(connectedAgents.values()).map(({ id, name, socketId }) => {
    const q = getQueueState(socketId);
    return {
      id,
      name,
      socketId,
      isBusy: Boolean(q.activeJob),
      queueLength: q.queue.length,
    };
  });
}

function emitQueuePositions(agentSocketId) {
  const q = getQueueState(agentSocketId);
  const agent = connectedAgents.get(agentSocketId);
  const agentName = agent ? agent.name : "Printer";

  q.queue.forEach((job, idx) => {
    io.to(job.requestSocketId).emit("print:queue:update", {
      fileId: job.fileId,
      originalName: job.originalName,
      agentName,
      status: "queued",
      position: idx + 1,
      aheadCount: (q.activeJob ? 1 : 0) + idx,
      queueLength: q.queue.length,
    });
  });

  io.emit("agents:update", { agents: getAgentList() });
}

function processAgentQueue(agentSocketId) {
  const q = getQueueState(agentSocketId);
  if (q.activeJob) return;

  const agent = connectedAgents.get(agentSocketId);
  if (!agent) {
    while (q.queue.length > 0) {
      const lost = q.queue.shift();
      io.to(lost.requestSocketId).emit("print:error", {
        message: "Agent disconnected before your print could start.",
      });
    }
    return;
  }

  while (q.queue.length > 0) {
    const job = q.queue.shift();
    const filePath = path.join(UPLOADS_DIR, job.fileId);
    if (!fs.existsSync(filePath)) {
      io.to(job.requestSocketId).emit("print:error", {
        message: "File not found on server.",
      });
      continue;
    }

    const fileBuffer = fs.readFileSync(filePath);
    const fileBase64 = fileBuffer.toString("base64");
    q.activeJob = job;

    console.log(
      `[PRINT] Routing "${job.originalName}" to agent "${agent.name}" (${agentSocketId})`
    );

    io.to(job.requestSocketId).emit("print:queued", {
      fileId: job.fileId,
      agentName: agent.name,
      originalName: job.originalName,
      status: "printing",
      position: 0,
      aheadCount: 0,
      queueLength: q.queue.length,
    });

    io.to(agentSocketId).emit("print:execute", {
      fileId: job.fileId,
      originalName: job.originalName,
      fileBase64,
      copies: job.copies,
      color: job.color,
      requestSocketId: job.requestSocketId,
    });

    emitQueuePositions(agentSocketId);
    return;
  }

  emitQueuePositions(agentSocketId);
}

// ─── REST ENDPOINTS ────────────────────────────────────────────────────────

// Health check
app.get("/health", (req, res) => {
  res.json({ status: "ok", agents: connectedAgents.size });
});

// Upload file
app.post("/upload", upload.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No file uploaded" });
  }

  console.log(`[UPLOAD] ${req.file.originalname} → ${req.file.filename}`);

  res.json({
    success: true,
    fileId: req.file.filename,
    originalName: req.file.originalname,
    size: req.file.size,
    mimetype: req.file.mimetype,
  });
});

// Get list of connected agents (for polling fallback)
app.get("/agents", (req, res) => {
  res.json({ agents: getAgentList() });
});

// ─── SOCKET.IO ─────────────────────────────────────────────────────────────

io.on("connection", (socket) => {
  console.log(`[SOCKET] Client connected: ${socket.id}`);

  // ── Agent registration ──
  socket.on("agent:register", (data) => {
    const agent = {
      id: data.id || uuidv4(),
      name: data.name || "Unknown Machine",
      socketId: socket.id,
    };
    connectedAgents.set(socket.id, agent);
    console.log(`[AGENT] Registered: ${agent.name} (${agent.id})`);

    // Broadcast updated agent list to all web clients
    io.emit("agents:update", { agents: getAgentList() });

    // Acknowledge registration
    socket.emit("agent:registered", { agentId: agent.id });
  });

  // ── Web client requests agent list ──
  socket.on("agents:list", () => {
    socket.emit("agents:update", { agents: getAgentList() });
  });

  // ── Print request from web client ──
  socket.on("print:request", (data) => {
    const { agentSocketId, fileId, originalName, copies = 1, color = true } = data;
    const agent = connectedAgents.get(agentSocketId);

    if (!agent) {
      socket.emit("print:error", { message: "Agent not found or disconnected." });
      return;
    }

    const filePath = path.join(UPLOADS_DIR, fileId);

    if (!fs.existsSync(filePath)) {
      socket.emit("print:error", { message: "File not found on server." });
      return;
    }

    const q = getQueueState(agentSocketId);
    const job = {
      fileId,
      originalName,
      copies,
      color,
      requestSocketId: socket.id,
    };
    q.queue.push(job);

    if (q.activeJob) {
      console.log(
        `[QUEUE] "${originalName}" added for "${agent.name}" at position #${q.queue.length}`
      );
      emitQueuePositions(agentSocketId);
    } else {
      processAgentQueue(agentSocketId);
    }
  });

  // ── Client cancels a queued job ──
  socket.on("print:cancel:queued", (data) => {
    const { fileId } = data || {};
    if (!fileId) return;
    for (const [agentSocketId, q] of agentQueues.entries()) {
      const idx = q.queue.findIndex(
        (j) => j.fileId === fileId && j.requestSocketId === socket.id
      );
      if (idx !== -1) {
        const [removed] = q.queue.splice(idx, 1);
        const filePath = path.join(UPLOADS_DIR, removed.fileId);
        if (fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); } catch (_) {}
        }
        socket.emit("print:queue:canceled", {
          fileId,
          message: "Removed from print queue.",
        });
        emitQueuePositions(agentSocketId);
        return;
      }
    }
  });

  // ── Agent reports print result ──
  socket.on("print:result", (data) => {
    const { requestSocketId, success, message, originalName } = data;
    console.log(
      `[RESULT] Print "${originalName}": ${success ? "SUCCESS" : "FAILED"} — ${message}`
    );

    const q = getQueueState(socket.id);
    if (q.activeJob && (!data.fileId || q.activeJob.fileId === data.fileId)) {
      q.activeJob = null;
    }

    // Relay result back to the web client that requested the print
    io.to(requestSocketId).emit(success ? "print:success" : "print:error", {
      message,
      originalName,
    });

    // Clean up the file after printing
    if (success && data.fileId) {
      const filePath = path.join(UPLOADS_DIR, data.fileId);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        console.log(`[CLEANUP] Deleted ${data.fileId}`);
      }
    }

    // Advance queue to the next waiting job
    processAgentQueue(socket.id);
  });

  // ── Disconnect ──
  socket.on("disconnect", () => {
    if (connectedAgents.has(socket.id)) {
      const agent = connectedAgents.get(socket.id);
      console.log(`[AGENT] Disconnected: ${agent.name}`);
      connectedAgents.delete(socket.id);

      const q = agentQueues.get(socket.id);
      if (q) {
        if (q.activeJob) {
          io.to(q.activeJob.requestSocketId).emit("print:error", {
            message: "Printer agent disconnected while printing.",
          });
          q.activeJob = null;
        }
        while (q.queue.length > 0) {
          const lost = q.queue.shift();
          io.to(lost.requestSocketId).emit("print:error", {
            message: "Printer agent disconnected before your turn.",
          });
        }
        agentQueues.delete(socket.id);
      }

      // Broadcast updated list
      io.emit("agents:update", { agents: getAgentList() });
    } else {
      console.log(`[SOCKET] Client disconnected: ${socket.id}`);
      // Remove any queued jobs owned by disconnected web client
      for (const [agentSocketId, q] of agentQueues.entries()) {
        const before = q.queue.length;
        q.queue = q.queue.filter((j) => j.requestSocketId !== socket.id);
        if (q.queue.length !== before) {
          emitQueuePositions(agentSocketId);
        }
      }
    }
  });
});

// ─── START ──────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 4000;
server.listen(PORT, "0.0.0.0", () => {
  console.log(`\n🖨️  Printer-by-Scanner Server running on port ${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/health`);
  console.log(`   Upload: POST http://localhost:${PORT}/upload`);
  console.log(`   Agents: http://localhost:${PORT}/agents\n`);
});
