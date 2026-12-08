"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const PBKDF2_ITERATIONS = 200_000;
const MIN_PASSWORD_LENGTH = 6;
const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;
const VALID_ROLES = new Set(["admin", "user"]);

const RATE_LIMIT_MAX_ATTEMPTS = 10;
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const failedAttempts = new Map();

function getSessionHours() {
  const parsed = Number.parseInt(process.env.SESSION_HOURS || "12", 10);
  if (Number.isNaN(parsed)) return 12;
  return Math.max(1, Math.min(parsed, 24 * 30));
}

function nowStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function connectAuthDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: 30000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  return db;
}

function withDb(dbPath, fn) {
  const db = connectAuthDb(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function hashPassword(password, salt = null) {
  const actualSalt = salt || crypto.randomBytes(16);
  const dk = crypto.pbkdf2Sync(password, actualSalt, PBKDF2_ITERATIONS, 32, "sha256");
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${actualSalt.toString("hex")}$${dk.toString("hex")}`;
}

function verifyPassword(password, storedHash) {
  try {
    const parts = String(storedHash || "").split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
    const iterations = Number.parseInt(parts[1], 10);
    const salt = Buffer.from(parts[2], "hex");
    const expected = Buffer.from(parts[3], "hex");
    const actual = crypto.pbkdf2Sync(String(password || ""), salt, iterations, expected.length, "sha256");
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

function validateUsername(username) {
  const cleaned = String(username || "").trim().toLowerCase();
  if (!USERNAME_RE.test(cleaned)) {
    throw new Error("Usuário deve ter entre 3 e 32 caracteres (letras, números, '.', '_' ou '-').");
  }
  return cleaned;
}

function validatePassword(password) {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`A senha deve ter no mínimo ${MIN_PASSWORD_LENGTH} caracteres.`);
  }
  if (password.length > 128) {
    throw new Error("A senha deve ter no máximo 128 caracteres.");
  }
  return password;
}

function validateRole(role) {
  const cleaned = String(role || "").trim().toLowerCase();
  if (!VALID_ROLES.has(cleaned)) {
    throw new Error("Perfil inválido. Use 'admin' ou 'user'.");
  }
  return cleaned;
}

function userDto(row) {
  return {
    id: Number(row.id),
    username: row.username,
    full_name: row.full_name || "",
    role: row.role,
    active: Boolean(row.active),
    must_change_password: Boolean(row.must_change_password),
    created_at: row.created_at,
    last_login: row.last_login || null,
  };
}

class AuthPermissionError extends Error {
  constructor(message, statusCode = 403) {
    super(message);
    this.name = "AuthPermissionError";
    this.statusCode = statusCode;
  }
}

function checkRateLimit(key) {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const attempts = (failedAttempts.get(key) || []).filter((ts) => ts > cutoff);
  failedAttempts.set(key, attempts);
  if (attempts.length >= RATE_LIMIT_MAX_ATTEMPTS) {
    throw new AuthPermissionError("Muitas tentativas de login. Aguarde alguns minutos e tente novamente.", 429);
  }
}

function recordFailedAttempt(key) {
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const attempts = (failedAttempts.get(key) || []).filter((ts) => ts > cutoff);
  attempts.push(now);
  failedAttempts.set(key, attempts);
}

function clearFailedAttempts(key) {
  failedAttempts.delete(key);
}

function clearRateLimits() {
  failedAttempts.clear();
}

function initAuthDb(dbPath) {
  withDb(dbPath, (db) => {
    db.exec(`
      create table if not exists users (
        id integer primary key autoincrement,
        username text not null unique,
        full_name text not null default '',
        password_hash text not null,
        role text not null default 'user',
        active integer not null default 1,
        must_change_password integer not null default 0,
        created_at text not null,
        last_login text
      );

      create table if not exists sessions (
        token_hash text primary key,
        user_id integer not null,
        expires_at real not null,
        created_at text not null,
        foreign key (user_id) references users(id) on delete cascade
      );

      create index if not exists idx_sessions_user on sessions(user_id);
      create index if not exists idx_sessions_expires on sessions(expires_at);
    `);

    const countRow = db.prepare("select count(*) as c from users").get();
    if (Number(countRow.c) === 0) {
      const adminUser = (process.env.ADMIN_USER || "admin").trim().toLowerCase() || "admin";
      const envPassword = (process.env.ADMIN_PASSWORD || "").trim();
      const adminPassword = envPassword || "admin123";
      const mustChange = envPassword ? 0 : 1;

      db.prepare(`
        insert into users (username, full_name, password_hash, role, active, must_change_password, created_at)
        values (?, ?, ?, 'admin', 1, ?, ?)
      `).run(adminUser, "Administrador", hashPassword(adminPassword), mustChange, nowStr());
    }
  });
}

function authenticate(dbPath, username, password, clientIp = "") {
  const cleanedUser = String(username || "").trim().toLowerCase();
  const rateKey = `${clientIp}:${cleanedUser}`;
  checkRateLimit(rateKey);

  if (!cleanedUser || !password) {
    recordFailedAttempt(rateKey);
    throw new Error("Informe usuário e senha.");
  }

  return withDb(dbPath, (db) => {
    const row = db.prepare("select * from users where username = ?").get(cleanedUser);
    if (!row || !verifyPassword(password, row.password_hash)) {
      recordFailedAttempt(rateKey);
      throw new Error("Usuário ou senha inválidos.");
    }

    if (!row.active) {
      recordFailedAttempt(rateKey);
      throw new AuthPermissionError("Este usuário está desativado. Contate o administrador.", 403);
    }

    clearFailedAttempts(rateKey);

    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = hashToken(token);
    const nowSec = Date.now() / 1000;
    const expiresAt = nowSec + getSessionHours() * 3600;
    const timestamp = nowStr();

    db.exec("BEGIN");
    try {
      db.prepare("delete from sessions where expires_at < ?").run(nowSec);
      db.prepare("insert into sessions (token_hash, user_id, expires_at, created_at) values (?, ?, ?, ?)").run(
        tokenHash,
        row.id,
        expiresAt,
        timestamp
      );
      db.prepare("update users set last_login = ? where id = ?").run(timestamp, row.id);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    const updated = db.prepare("select * from users where id = ?").get(row.id);
    return { token, user: userDto(updated) };
  });
}

function getSessionUser(dbPath, token) {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const nowSec = Date.now() / 1000;
  return withDb(dbPath, (db) => {
    const row = db.prepare(`
      select u.*
      from sessions s
      join users u on u.id = s.user_id
      where s.token_hash = ? and s.expires_at > ? and u.active = 1
    `).get(tokenHash, nowSec);
    return row ? userDto(row) : null;
  });
}

function logoutSession(dbPath, token) {
  if (!token) return;
  const tokenHash = hashToken(token);
  withDb(dbPath, (db) => {
    db.prepare("delete from sessions where token_hash = ?").run(tokenHash);
  });
}

function listUsers(dbPath) {
  return withDb(dbPath, (db) => {
    const rows = db.prepare("select * from users order by role asc, username asc").all();
    return rows.map(userDto);
  });
}

function createUser(dbPath, { username, full_name = "", password, role = "user", must_change_password = true }) {
  const cleanedUser = validateUsername(username);
  const cleanedPass = validatePassword(password);
  const cleanedRole = validateRole(role);
  const cleanedName = String(full_name || "").trim().slice(0, 100);

  return withDb(dbPath, (db) => {
    try {
      const info = db.prepare(`
        insert into users (username, full_name, password_hash, role, active, must_change_password, created_at)
        values (?, ?, ?, ?, 1, ?, ?)
      `).run(cleanedUser, cleanedName, hashPassword(cleanedPass), cleanedRole, must_change_password ? 1 : 0, nowStr());

      const row = db.prepare("select * from users where id = ?").get(info.lastInsertRowid);
      return userDto(row);
    } catch (err) {
      if (String(err.message || "").includes("UNIQUE")) {
        throw new Error(`O usuário '${cleanedUser}' já existe.`);
      }
      throw err;
    }
  });
}

function updateUser(dbPath, { id, actorUserId, full_name, role, active, new_password }) {
  const userId = Number(id);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error("ID de usuário inválido.");
  }

  return withDb(dbPath, (db) => {
    const target = db.prepare("select * from users where id = ?").get(userId);
    if (!target) {
      throw new Error("Usuário não encontrado.");
    }

    const newRole = role !== undefined ? validateRole(role) : target.role;
    const newActive = active !== undefined ? (active ? 1 : 0) : Number(target.active);
    const newFullName = full_name !== undefined ? String(full_name || "").trim().slice(0, 100) : target.full_name;

    if (userId === Number(actorUserId)) {
      if (!newActive) {
        throw new Error("Você não pode desativar o seu próprio usuário.");
      }
      if (newRole !== "admin") {
        throw new Error("Você não pode remover o perfil de administrador de si mesmo.");
      }
    }

    if (target.role === "admin" && Number(target.active) === 1 && (newRole !== "admin" || newActive === 0)) {
      const activeAdmins = db.prepare(
        "select count(*) as c from users where role = 'admin' and active = 1 and id != ?"
      ).get(userId);
      if (Number(activeAdmins.c) === 0) {
        throw new Error("É necessário manter pelo menos um administrador ativo no sistema.");
      }
    }

    let passwordHash = target.password_hash;
    let mustChange = Number(target.must_change_password);
    let invalidateSessions = newActive === 0;

    if (new_password !== undefined && new_password !== null && new_password !== "") {
      const cleanedPass = validatePassword(new_password);
      passwordHash = hashPassword(cleanedPass);
      mustChange = userId !== Number(actorUserId) ? 1 : 0;
      invalidateSessions = true;
    }

    db.exec("BEGIN");
    try {
      db.prepare(`
        update users
        set full_name = ?, role = ?, active = ?, password_hash = ?, must_change_password = ?
        where id = ?
      `).run(newFullName, newRole, newActive, passwordHash, mustChange, userId);

      if (invalidateSessions) {
        db.prepare("delete from sessions where user_id = ?").run(userId);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    const updated = db.prepare("select * from users where id = ?").get(userId);
    return userDto(updated);
  });
}

function deleteUser(dbPath, { id, actorUserId }) {
  const userId = Number(id);
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new Error("ID de usuário inválido.");
  }
  if (userId === Number(actorUserId)) {
    throw new Error("Você não pode excluir o seu próprio usuário.");
  }

  withDb(dbPath, (db) => {
    const target = db.prepare("select * from users where id = ?").get(userId);
    if (!target) {
      throw new Error("Usuário não encontrado.");
    }

    if (target.role === "admin" && Number(target.active) === 1) {
      const activeAdmins = db.prepare(
        "select count(*) as c from users where role = 'admin' and active = 1 and id != ?"
      ).get(userId);
      if (Number(activeAdmins.c) === 0) {
        throw new Error("Não é possível excluir o único administrador ativo do sistema.");
      }
    }

    db.prepare("delete from users where id = ?").run(userId);
  });
}

function changeOwnPassword(dbPath, { userId, currentPassword, newPassword, keepToken = null }) {
  const cleanedNew = validatePassword(newPassword);
  return withDb(dbPath, (db) => {
    const row = db.prepare("select * from users where id = ?").get(userId);
    if (!row) {
      throw new Error("Usuário não encontrado.");
    }
    if (!verifyPassword(currentPassword || "", row.password_hash)) {
      throw new Error("Senha atual incorreta.");
    }

    const newHash = hashPassword(cleanedNew);
    db.exec("BEGIN");
    try {
      db.prepare("update users set password_hash = ?, must_change_password = 0 where id = ?").run(newHash, userId);
      if (keepToken) {
        db.prepare("delete from sessions where user_id = ? and token_hash != ?").run(userId, hashToken(keepToken));
      } else {
        db.prepare("delete from sessions where user_id = ?").run(userId);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    const updated = db.prepare("select * from users where id = ?").get(userId);
    return userDto(updated);
  });
}

module.exports = {
  AuthPermissionError,
  getSessionHours,
  hashPassword,
  verifyPassword,
  initAuthDb,
  authenticate,
  getSessionUser,
  logoutSession,
  listUsers,
  createUser,
  updateUser,
  deleteUser,
  changeOwnPassword,
  clearRateLimits,
};
