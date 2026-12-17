// Contraseña temporal del panel: quien recibe un usuario creado (o restablecido)
// por otra persona debe cambiar la clave antes de ver cualquier conversación.
const test = require("node:test");
const assert = require("node:assert");
const express = require("express");

process.env.ADMIN_SESSION_SECRET = "secreto-de-prueba";
process.env.ADMIN_USER = "admin";
process.env.ADMIN_PASSWORD = "clave-inicial-prueba";
delete process.env.ADMIN_USERS;
const createAdminRouter = require("../admin");

// Supabase mínimo en memoria.
function fakeSupabase() {
  const tables = { admin_users: [], admin_audit: [], conversations: [] };
  let nextId = 1;
  return {
    tables,
    from(name) {
      const rows = (tables[name] ||= []);
      const filters = [];
      let op = "select", payload;
      const q = {
        select: () => q, order: () => q, limit: () => q, in: () => q, gte: () => q,
        eq: (k, v) => (filters.push((r) => String(r[k]) === String(v)), q),
        ilike: (k, v) => (filters.push((r) => String(r[k]).toLowerCase() === String(v).toLowerCase()), q),
        insert: (p) => ((op = "insert"), (payload = p), q),
        update: (p) => ((op = "update"), (payload = p), q),
        then(ok, bad) {
          let data;
          if (op === "insert") {
            data = [].concat(payload).map((p) => ({ id: nextId++, active: true, ...p }));
            rows.push(...data);
          } else {
            data = rows.filter((r) => filters.every((f) => f(r)));
            if (op === "update") data.forEach((r) => Object.assign(r, payload));
          }
          return Promise.resolve({ data: data.map((r) => ({ ...r })), error: null }).then(ok, bad);
        },
      };
      return q;
    },
  };
}

async function setup(t) {
  const db = fakeSupabase();
  const app = express();
  app.use(express.json(), express.urlencoded({ extended: true }));
  app.use("/admin", createAdminRouter(db));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/admin`;
  const call = async (method, path, { cookie, form, json, basic } = {}) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (basic) headers.authorization = "Basic " + Buffer.from(basic).toString("base64");
    if (json) headers["content-type"] = "application/json";
    const res = await fetch(base + path, {
      method, headers, redirect: "manual",
      body: json ? JSON.stringify(json) : form ? new URLSearchParams(form) : undefined,
    });
    return { status: res.status, to: res.headers.get("location"), cookie: (res.headers.get("set-cookie") || "").split(";")[0], text: await res.text() };
  };
  const login = (user, password) => call("POST", "/login", { form: { user, password } });
  const admin = (await login("admin", "clave-inicial-prueba")).cookie;
  const create = (username, countries = "*") =>
    call("POST", "/api/admin-users", { cookie: admin, json: { username, password: "temporal-123", countries } });
  return { db, call, login, admin, create };
}

test("con la clave temporal no se ve nada hasta cambiarla", async (t) => {
  const { call, login, create } = await setup(t);
  assert.equal((await create("tic")).status, 200);
  const { cookie } = await login("tic", "temporal-123");
  assert.equal((await call("GET", "/", { cookie })).to, "/admin/cambiar-clave");
  for (const p of ["/api/me", "/api/users", "/api/admin-users"]) {
    assert.equal((await call("GET", p, { cookie })).status, 403, p);
  }
  assert.equal((await call("GET", "/api/me", { basic: "tic:temporal-123" })).status, 403);
  const page = await call("GET", "/cambiar-clave", { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /Crea tu contraseña/);
});

test("al cambiarla entra, y la temporal deja de servir", async (t) => {
  const { db, call, login, create } = await setup(t);
  await create("tic");
  const { cookie } = await login("tic", "temporal-123");
  const done = await call("POST", "/cambiar-clave", { cookie, form: { password: "solo-tic-456", password2: "solo-tic-456" } });
  assert.equal(done.to, "/admin/");
  const me = await call("GET", "/api/me", { cookie: done.cookie });
  assert.deepEqual(JSON.parse(me.text), { user: "tic", countries: ["*"] });
  assert.equal((await login("tic", "temporal-123")).to, "/admin/login?error=1");
  const again = await login("tic", "solo-tic-456");
  assert.equal((await call("GET", "/", { cookie: again.cookie })).status, 200);
  // La sesión temporal anterior no puede volver a cambiarla.
  const replay = await call("POST", "/cambiar-clave", { cookie, form: { password: "otra-clave-789", password2: "otra-clave-789" } });
  assert.equal(replay.to, "/admin/logout");
  assert.equal((await login("tic", "solo-tic-456")).to, "/admin/");
  assert.ok(db.tables.admin_audit.some((a) => a.action === "clave_cambiada"));
  assert.ok(!JSON.stringify(db.tables).includes("solo-tic-456"));
});

test("rechaza claves cortas, distintas entre sí o iguales a la temporal", async (t) => {
  const { call, login, create } = await setup(t);
  await create("tic");
  const { cookie } = await login("tic", "temporal-123");
  const probar = async (password, password2 = password) =>
    (await call("POST", "/cambiar-clave", { cookie, form: { password, password2 } })).to;
  assert.equal(await probar("corta"), "/admin/cambiar-clave?error=corta");
  assert.equal(await probar("una-clave-1", "otra-clave-2"), "/admin/cambiar-clave?error=distinta");
  assert.equal(await probar("temporal-123"), "/admin/cambiar-clave?error=igual");
  assert.equal((await call("POST", "/cambiar-clave", { form: { password: "una-clave-1", password2: "una-clave-1" } })).to, "/admin/login");
});

test("los usuarios que ya existían entran igual que antes", async (t) => {
  const { db, call, login, create } = await setup(t);
  await create("peru", "PE");
  db.tables.admin_users[0].password_hash = db.tables.admin_users[0].password_hash.replace(/\$temp$/, "");
  const { cookie } = await login("peru", "temporal-123");
  assert.equal((await call("GET", "/", { cookie })).status, 200);
});

test("restablecer la clave de otra persona es temporal; la propia, no", async (t) => {
  const { db, call, login, admin, create } = await setup(t);
  await create("tic");
  const row = db.tables.admin_users[0];
  const { cookie } = await login("tic", "temporal-123");
  const tic = (await call("POST", "/cambiar-clave", { cookie, form: { password: "solo-tic-456", password2: "solo-tic-456" } })).cookie;
  await call("PATCH", `/api/admin-users/${row.id}`, { cookie: tic, json: { password: "propia-nueva-1" } });
  assert.ok(!row.password_hash.endsWith("$temp"));
  await call("PATCH", `/api/admin-users/${row.id}`, { cookie: admin, json: { countries: "PE" } });
  assert.ok(!row.password_hash.endsWith("$temp"));
  await call("PATCH", `/api/admin-users/${row.id}`, { cookie: admin, json: { password: "puesta-por-otro" } });
  assert.ok(row.password_hash.endsWith("$temp"));
});
