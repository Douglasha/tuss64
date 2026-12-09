"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const express = require("express");

const auth = require("./auth");
const search = require("./search");
const updater = require("./updater");

const SESSION_COOKIE_NAME = "tuss64_session";
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1GB

function makeSafeFilename(name) {
  const base = path.basename(String(name || ""));
  const cleaned = base.replace(/[^\w.-]/g, "_");
  return cleaned || "tuss_upload.txt";
}

function parseCookies(cookieHeader) {
  const result = {};
  if (!cookieHeader) return result;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = decodeURIComponent(val);
  }
  return result;
}

function buildSessionCookie(token, { clear = false } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${clear ? "deleted" : encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    clear ? "Max-Age=0" : `Max-Age=${auth.getSessionHours() * 3600}`,
  ];
  if (["1", "true", "yes"].includes(String(process.env.COOKIE_SECURE || "0").trim().toLowerCase())) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  if (forwarded) return forwarded;
  return req.socket?.remoteAddress || "";
}

function createApp(options = {}) {
  const baseDir = options.baseDir || path.resolve(__dirname, "..");
  const dataDir = options.dataDir || (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(baseDir, "data"));
  const publicDir = options.publicDir || path.join(baseDir, "public");
  const dbPath = path.join(dataDir, "tuss64.db");
  const usersDbPath = path.join(dataDir, "users.db");
  const tempDir = path.join(dataDir, "temp");
  const inboxDir = path.join(dataDir, "inbox");
  const legacyDbPath = path.join(baseDir, "tuss64_index.db");

  function ensureStorage() {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(inboxDir, { recursive: true });
    if (!fs.existsSync(dbPath) && fs.existsSync(legacyDbPath)) {
      try {
        fs.renameSync(legacyDbPath, dbPath);
      } catch {
        try {
          fs.copyFileSync(legacyDbPath, dbPath);
        } catch {
          // ignore
        }
      }
    }
  }

  ensureStorage();
  updater.initDatabase(dbPath, legacyDbPath);
  auth.initAuthDb(usersDbPath);

  const updateState = {
    running: false,
    progress: 0.0,
    message: "",
    error: null,
    result: null,
  };

  function setUpdateState({ running, progress, message, error = null, result = null }) {
    updateState.running = running;
    updateState.progress = progress;
    updateState.message = message;
    updateState.error = error;
    updateState.result = result;
  }

  function startUpdateWorker(filePaths, options = {}) {
    setUpdateState({ running: true, progress: 0.05, message: "Iniciando processo de atualização..." });
    setImmediate(async () => {
      try {
        const res = await updater.updateDatabaseTables(
          dbPath,
          filePaths,
          (msg, pct) => {
            setUpdateState({ running: true, progress: pct, message: msg });
          },
          options
        );
        updater.cleanFiles(filePaths);
        setUpdateState({
          running: false,
          progress: 1.0,
          message: "Atualização concluída com sucesso!",
          error: null,
          result: res,
        });
      } catch (err) {
        setUpdateState({
          running: false,
          progress: 0.0,
          message: `Erro na atualização: ${err.message}`,
          error: err.message,
          result: null,
        });
      }
    });
  }

  function getSessionToken(req) {
    const cookies = parseCookies(req.headers.cookie);
    return cookies[SESSION_COOKIE_NAME] || null;
  }

  function getCurrentUser(req) {
    return auth.getSessionUser(usersDbPath, getSessionToken(req));
  }

  function requireUser(req, res, next) {
    const user = getCurrentUser(req);
    if (!user) {
      res.status(401).json({ error: "Autenticação obrigatória." });
      return;
    }
    req.user = user;
    next();
  }

  function requireAdmin(req, res, next) {
    requireUser(req, res, () => {
      if (req.user.role !== "admin") {
        res.status(403).json({ error: "Acesso restrito a administradores." });
        return;
      }
      next();
    });
  }

  const app = express();
  app.disable("x-powered-by");

  // Evita cache em rotas de API e páginas autenticadas
  app.use((req, res, next) => {
    if (req.path === "/" || req.path === "/login" || req.path.startsWith("/api/")) {
      res.setHeader("Cache-Control", "no-store");
    }
    next();
  });

  // Assets estáticos (CSS compilado do Tailwind e JS do cliente)
  app.get("/styles.css", (_req, res) => {
    res.sendFile(path.join(publicDir, "styles.css"));
  });

  app.get("/app.js", (_req, res) => {
    res.sendFile(path.join(publicDir, "app.js"));
  });

  // Healthcheck público para Docker / monitoramento
  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  // Páginas HTML
  app.get("/login", (req, res) => {
    if (getCurrentUser(req)) {
      res.redirect(302, "/");
      return;
    }
    res.sendFile(path.join(publicDir, "login.html"));
  });

  app.get("/", (req, res) => {
    if (!getCurrentUser(req)) {
      res.redirect(302, "/login");
      return;
    }
    res.sendFile(path.join(publicDir, "index.html"));
  });

  // Upload binário em streaming (antes do express.json)
  app.post("/api/admin/upload", requireAdmin, async (req, res) => {
    let tempFilePath = null;
    try {
      const rawFilename = String(req.query.filename || "");
      if (!rawFilename) {
        throw new Error("Nome do arquivo não informado.");
      }

      const contentLength = Number.parseInt(String(req.headers["content-length"] || "0"), 10);
      if (contentLength > MAX_UPLOAD_BYTES) {
        throw new Error("Arquivo muito grande (máximo 1GB).");
      }

      const safeName = makeSafeFilename(rawFilename);
      ensureStorage();
      tempFilePath = path.join(tempDir, safeName);

      let receivedBytes = 0;
      const byteCounter = new Transform({
        transform(chunk, _encoding, callback) {
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_UPLOAD_BYTES) {
            callback(new Error("Arquivo muito grande (máximo 1GB)."));
            return;
          }
          callback(null, chunk);
        },
      });
      const writeStream = fs.createWriteStream(tempFilePath);

      await pipeline(req, byteCounter, writeStream);

      if (receivedBytes <= 0) {
        throw new Error("Conteúdo do arquivo vazio.");
      }

      const info = await updater.inspectFile(tempFilePath);
      res.json({
        success: true,
        filename: safeName,
        table_no: info.table_no,
        table_name: info.table_name,
        file_size: info.file_size,
      });
    } catch (err) {
      if (tempFilePath) {
        updater.cleanFiles([tempFilePath]);
      }
      res.status(400).json({ error: err.message });
    }
  });

  app.use(express.json({ limit: "4mb" }));

  // ==================== Rotas de Autenticação ====================
  app.post("/api/auth/login", (req, res) => {
    try {
      const { username = "", password = "" } = req.body || {};
      const { token, user } = auth.authenticate(usersDbPath, username, password, clientIp(req));
      res.setHeader("Set-Cookie", buildSessionCookie(token));
      res.json({ success: true, user });
    } catch (err) {
      if (err instanceof auth.AuthPermissionError) {
        res.status(err.statusCode || 403).json({ error: err.message });
        return;
      }
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/auth/logout", (req, res) => {
    auth.logoutSession(usersDbPath, getSessionToken(req));
    res.setHeader("Set-Cookie", buildSessionCookie("", { clear: true }));
    res.json({ success: true });
  });

  app.get("/api/auth/me", requireUser, (req, res) => {
    res.json({ user: req.user });
  });

  app.post("/api/auth/change-password", requireUser, (req, res) => {
    try {
      const { current_password = "", new_password = "" } = req.body || {};
      const updated = auth.changeOwnPassword(usersDbPath, {
        userId: req.user.id,
        currentPassword: String(current_password),
        newPassword: String(new_password),
        keepToken: getSessionToken(req),
      });
      res.json({ success: true, user: updated });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ==================== Rotas de Pesquisa ====================
  app.get("/api/status", requireUser, (_req, res) => {
    res.json(updater.getDatabaseStatus(dbPath));
  });

  app.get("/api/search", requireUser, (req, res) => {
    try {
      const result = search.searchRows(dbPath, {
        q: String(req.query.q || ""),
        table: String(req.query.table || ""),
        form: String(req.query.form || ""),
        exact: String(req.query.exact || "") === "1",
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/batch", requireUser, (req, res) => {
    try {
      const { text, table = "", form = "" } = req.body || {};
      if (typeof text !== "string" || !text.trim()) {
        throw new Error("Envie um texto para extrair os códigos.");
      }
      if (text.length > 1_000_000) {
        throw new Error("Cole até 1 milhão de caracteres.");
      }
      const result = search.searchBatch(dbPath, text, { table: String(table), form: String(form) });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/unified-search", requireUser, (req, res) => {
    try {
      const { text = "", table = "", form = "", mode = "auto" } = req.body || {};
      if (typeof text !== "string") {
        throw new Error("Campo de pesquisa inválido.");
      }
      if (text.length > 1_000_000) {
        throw new Error("Cole até 1 milhão de caracteres.");
      }
      const result = search.searchUnified(dbPath, {
        text,
        table: String(table),
        form: String(form),
        mode: String(mode),
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ==================== Rotas Admin: Usuários ====================
  app.get("/api/admin/users", requireAdmin, (_req, res) => {
    res.json({ users: auth.listUsers(usersDbPath) });
  });

  app.post("/api/admin/users", requireAdmin, (req, res) => {
    try {
      const { username = "", full_name = "", password = "", role = "user", must_change_password = true } = req.body || {};
      const created = auth.createUser(usersDbPath, {
        username: String(username),
        full_name: String(full_name),
        password: String(password),
        role: String(role),
        must_change_password: Boolean(must_change_password),
      });
      res.status(201).json({ success: true, user: created });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/users/update", requireAdmin, (req, res) => {
    try {
      const body = req.body || {};
      const updated = auth.updateUser(usersDbPath, {
        id: body.id,
        actorUserId: req.user.id,
        full_name: Object.hasOwn(body, "full_name") ? body.full_name : undefined,
        role: Object.hasOwn(body, "role") ? body.role : undefined,
        active: Object.hasOwn(body, "active") ? Boolean(body.active) : undefined,
        new_password: Object.hasOwn(body, "new_password") ? body.new_password : undefined,
      });
      res.json({ success: true, user: updated });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/users/delete", requireAdmin, (req, res) => {
    try {
      const body = req.body || {};
      auth.deleteUser(usersDbPath, { id: body.id, actorUserId: req.user.id });
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ==================== Rotas Admin: Tabelas TUSS ====================
  app.get("/api/admin/progress", requireAdmin, (_req, res) => {
    res.json({ ...updateState });
  });

  app.get("/api/admin/history", requireAdmin, (req, res) => {
    const limit = Number.parseInt(String(req.query.limit || "50"), 10) || 50;
    res.json({ history: updater.getUpdateHistory(dbPath, limit) });
  });

  app.get("/api/admin/inbox", requireAdmin, async (_req, res) => {
    ensureStorage();
    const entries = fs.readdirSync(inboxDir, { withFileTypes: true });
    const inboxFiles = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (ext !== ".txt" && ext !== ".xlsx") continue;
      const fullPath = path.join(inboxDir, entry.name);
      try {
        const info = await updater.inspectFile(fullPath);
        inboxFiles.push({
          filename: entry.name,
          table_no: info.table_no,
          table_name: info.table_name,
          file_size: info.file_size,
        });
      } catch {
        // Ignora arquivos não reconhecidos
      }
    }
    res.json({ files: inboxFiles });
  });

  app.post("/api/admin/process", requireAdmin, (req, res) => {
    if (updateState.running) {
      res.status(409).json({ error: "Já existe uma atualização em andamento." });
      return;
    }
    try {
      ensureStorage();
      const filenames = Array.isArray(req.body?.files) ? req.body.files : [];
      let filePaths;
      if (filenames.length > 0) {
        filePaths = filenames
          .map((f) => path.join(tempDir, makeSafeFilename(f)))
          .filter((p) => fs.existsSync(p));
      } else {
        filePaths = fs
          .readdirSync(tempDir, { withFileTypes: true })
          .filter((e) => e.isFile() && [".txt", ".xlsx"].includes(path.extname(e.name).toLowerCase()))
          .map((e) => path.join(tempDir, e.name));
      }

      if (filePaths.length === 0) {
        throw new Error("Nenhum arquivo encontrado para processamento.");
      }

      const mode = req.body?.mode === "append" ? "append" : "replace";
      startUpdateWorker(filePaths, { mode, username: req.user.username });
      res.json({ started: true, message: "Atualização iniciada com sucesso." });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/process-inbox", requireAdmin, (req, res) => {
    if (updateState.running) {
      res.status(409).json({ error: "Já existe uma atualização em andamento." });
      return;
    }
    try {
      ensureStorage();
      const inboxFiles = fs
        .readdirSync(inboxDir, { withFileTypes: true })
        .filter((e) => e.isFile() && [".txt", ".xlsx"].includes(path.extname(e.name).toLowerCase()))
        .map((e) => path.join(inboxDir, e.name));

      if (inboxFiles.length === 0) {
        throw new Error("Nenhum arquivo .txt ou .xlsx encontrado em data/inbox/.");
      }

      const mode = req.body?.mode === "append" ? "append" : "replace";
      startUpdateWorker(inboxFiles, { mode, username: req.user.username });
      res.json({ started: true, message: "Atualização dos arquivos da pasta inbox iniciada." });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/admin/cancel-upload", requireAdmin, (_req, res) => {
    try {
      ensureStorage();
      const files = fs
        .readdirSync(tempDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name !== ".gitkeep")
        .map((e) => path.join(tempDir, e.name));
      updater.cleanFiles(files);
      res.json({ success: true });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Tratamento de erros JSON malformado
  app.use((err, _req, res, _next) => {
    if (err && err.type === "entity.parse.failed") {
      res.status(400).json({ error: "Corpo JSON inválido." });
      return;
    }
    if (err && err.type === "entity.too.large") {
      res.status(413).json({ error: "Requisição muito grande." });
      return;
    }
    res.status(500).json({ error: "Erro interno no servidor." });
  });

  return { app, dbPath, usersDbPath, tempDir, inboxDir };
}

function main() {
  const { app } = createApp();
  const host = process.env.HOST || "127.0.0.1";
  const port = Number.parseInt(process.env.PORT || "8064", 10);

  const server = app.listen(port, host, () => {
    console.log("Pesquisa TUSS 64 (Node.js + Tailwind)");
    console.log(`Escutando em: http://${host}:${port}`);
  });
  server.requestTimeout = 30 * 60 * 1000; // 30 min para uploads grandes
  server.headersTimeout = 120 * 1000;

  const shutdown = () => {
    console.log("Encerrando servidor...");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  main();
}

module.exports = { createApp };
