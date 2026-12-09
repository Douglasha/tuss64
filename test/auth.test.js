"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const auth = require("../src/auth");
const { createApp } = require("../src/server");

describe("Auth Unit Tests", () => {
  let tmpDir;
  let usersDb;
  let prevAdminUser;
  let prevAdminPass;

  beforeEach(() => {
    auth.clearRateLimits();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tuss64-auth-"));
    usersDb = path.join(tmpDir, "users.db");
    prevAdminUser = process.env.ADMIN_USER;
    prevAdminPass = process.env.ADMIN_PASSWORD;
  });

  afterEach(() => {
    if (prevAdminUser === undefined) delete process.env.ADMIN_USER;
    else process.env.ADMIN_USER = prevAdminUser;
    if (prevAdminPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPass;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("bootstraps admin user and supports login/logout", () => {
    process.env.ADMIN_USER = "chefe";
    process.env.ADMIN_PASSWORD = "segredo123";
    auth.initAuthDb(usersDb);

    const { token, user } = auth.authenticate(usersDb, "chefe", "segredo123", "127.0.0.1");
    assert.equal(user.username, "chefe");
    assert.equal(user.role, "admin");
    assert.equal(user.must_change_password, false);

    const sessionUser = auth.getSessionUser(usersDb, token);
    assert.equal(sessionUser.username, "chefe");

    auth.logoutSession(usersDb, token);
    assert.equal(auth.getSessionUser(usersDb, token), null);
  });

  it("enforces user CRUD safeguards and password change", () => {
    process.env.ADMIN_USER = "admin";
    process.env.ADMIN_PASSWORD = "adminpassword";
    auth.initAuthDb(usersDb);

    const admin = auth.listUsers(usersDb)[0];
    const created = auth.createUser(usersDb, {
      username: "maria.silva",
      full_name: "Maria Silva",
      password: "senha123",
      role: "user",
    });
    assert.equal(created.username, "maria.silva");
    assert.equal(created.role, "user");
    assert.equal(created.must_change_password, true);

    assert.throws(() => auth.updateUser(usersDb, { id: admin.id, actorUserId: admin.id, active: false }));
    assert.throws(() => auth.updateUser(usersDb, { id: admin.id, actorUserId: admin.id, role: "user" }));
    assert.throws(() => auth.deleteUser(usersDb, { id: admin.id, actorUserId: admin.id }));

    const { token } = auth.authenticate(usersDb, "maria.silva", "senha123", "127.0.0.1");
    assert.ok(auth.getSessionUser(usersDb, token));

    auth.updateUser(usersDb, { id: created.id, actorUserId: admin.id, active: false });
    assert.equal(auth.getSessionUser(usersDb, token), null);
    assert.throws(() => auth.authenticate(usersDb, "maria.silva", "senha123", "127.0.0.1"));

    auth.updateUser(usersDb, { id: created.id, actorUserId: admin.id, active: true });
    const { token: token2 } = auth.authenticate(usersDb, "maria.silva", "senha123", "127.0.0.1");
    const updated = auth.changeOwnPassword(usersDb, {
      userId: created.id,
      currentPassword: "senha123",
      newPassword: "novasenha99",
      keepToken: token2,
    });
    assert.equal(updated.must_change_password, false);
    assert.ok(auth.getSessionUser(usersDb, token2));

    auth.deleteUser(usersDb, { id: created.id, actorUserId: admin.id });
    assert.equal(auth.listUsers(usersDb).length, 1);
  });
});

describe("HTTP Auth & API Integration Tests", () => {
  let tmpDir;
  let server;
  let baseUrl;
  let prevAdminUser;
  let prevAdminPass;

  beforeEach(async () => {
    auth.clearRateLimits();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tuss64-http-"));
    prevAdminUser = process.env.ADMIN_USER;
    prevAdminPass = process.env.ADMIN_PASSWORD;
    process.env.ADMIN_USER = "admin";
    process.env.ADMIN_PASSWORD = "adminpassword";

    const { app, usersDbPath } = createApp({ dataDir: tmpDir });
    auth.createUser(usersDbPath, {
      username: "operador",
      full_name: "Operador",
      password: "operador123",
      role: "user",
    });

    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (prevAdminUser === undefined) delete process.env.ADMIN_USER;
    else process.env.ADMIN_USER = prevAdminUser;
    if (prevAdminPass === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = prevAdminPass;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces login, roles, and exposes public healthcheck", async () => {
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: "ok" });

    const homeAnon = await fetch(`${baseUrl}/`, { redirect: "manual" });
    assert.equal(homeAnon.status, 302);
    assert.equal(homeAnon.headers.get("location"), "/login");

    const apiAnon = await fetch(`${baseUrl}/api/unified-search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "10000000" }),
    });
    assert.equal(apiAnon.status, 401);

    // Login como usuário comum
    const userLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "operador", password: "operador123" }),
    });
    assert.equal(userLogin.status, 200);
    const userCookie = userLogin.headers.get("set-cookie").split(";")[0];

    const homeUser = await fetch(`${baseUrl}/`, { headers: { Cookie: userCookie }, redirect: "manual" });
    assert.equal(homeUser.status, 200);

    const searchUser = await fetch(`${baseUrl}/api/unified-search`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: userCookie },
      body: JSON.stringify({ text: "", table: "18" }),
    });
    assert.equal(searchUser.status, 200);

    const adminUsersAsUser = await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: userCookie } });
    assert.equal(adminUsersAsUser.status, 403);

    const historyAsUser = await fetch(`${baseUrl}/api/admin/history`, { headers: { Cookie: userCookie } });
    assert.equal(historyAsUser.status, 403);

    // Login como admin
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "adminpassword" }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = adminLogin.headers.get("set-cookie").split(";")[0];

    const adminUsersRes = await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: adminCookie } });
    assert.equal(adminUsersRes.status, 200);
    const adminUsersJson = await adminUsersRes.json();
    assert.equal(adminUsersJson.users.length, 2);

    const historyAsAdmin = await fetch(`${baseUrl}/api/admin/history`, { headers: { Cookie: adminCookie } });
    assert.equal(historyAsAdmin.status, 200);
    const historyJson = await historyAsAdmin.json();
    assert.ok(Array.isArray(historyJson.history));
  });
});
