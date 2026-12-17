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
        delete: () => ((op = "delete"), q),
        then(ok, bad) {
          let data;
          if (op === "insert") {
            data = [].concat(payload).map((p) => ({ id: nextId++, active: true, ...p }));
            rows.push(...data);
          } else {
            data = rows.filter((r) => filters.every((f) => f(r)));
            if (op === "update") data.forEach((r) => Object.assign(r, payload));
            if (op === "delete") data.forEach((r) => rows.splice(rows.indexOf(r), 1));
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
  // Entra el principal y cambia su clave; se quita su fila para que cada prueba
  // empiece con la tabla vacía (la sesión sigue sirviendo).
  const inicial = (await login("admin", "clave-inicial-prueba")).cookie;
  const admin = (await call("POST", "/cambiar-clave", { cookie: inicial, form: { password: "solo-admin-456", password2: "solo-admin-456" } })).cookie;
  db.tables.admin_users.length = 0;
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

test("la clave puesta desde Usuarios es temporal, también la propia", async (t) => {
  const { db, call, login, admin, create } = await setup(t);
  await create("tic");
  const row = db.tables.admin_users[0];
  const { cookie } = await login("tic", "temporal-123");
  const tic = (await call("POST", "/cambiar-clave", { cookie, form: { password: "solo-tic-456", password2: "solo-tic-456" } })).cookie;
  await call("PATCH", `/api/admin-users/${row.id}`, { cookie: admin, json: { countries: "*" } });
  assert.ok(!row.password_hash.endsWith("$temp")); // editar los países no la vuelve temporal
  await call("PATCH", `/api/admin-users/${row.id}`, { cookie: tic, json: { password: "propia-nueva-1" } });
  const propia = (await login("tic", "propia-nueva-1")).cookie;
  assert.equal((await call("GET", "/", { cookie: propia })).to, "/admin/cambiar-clave");
  await call("POST", "/cambiar-clave", { cookie: propia, form: { password: "definitiva-1", password2: "definitiva-1" } });
  assert.ok(!row.password_hash.endsWith("$temp"));
  await call("PATCH", `/api/admin-users/${row.id}`, { cookie: admin, json: { password: "puesta-por-otro" } });
  assert.ok(row.password_hash.endsWith("$temp"));
});

test("el usuario principal no se elimina, desactiva ni limita; los demás sí", async (t) => {
  const { db, call, login, admin, create } = await setup(t);
  assert.strictEqual((await create("admin", "PE")).status, 400);
  assert.strictEqual((await create("Admin")).status, 200);
  await create("tic");
  const [principal, tic] = db.tables.admin_users;
  const { cookie } = await login("tic", "temporal-123");
  const otro = (await call("POST", "/cambiar-clave", { cookie, form: { password: "solo-tic-456", password2: "solo-tic-456" } })).cookie;

  const url = `/api/admin-users/${principal.id}`;
  const borrar = await call("DELETE", url, { cookie: otro });
  assert.strictEqual(borrar.status, 400);
  assert.match(borrar.text, /principal no se puede eliminar/);
  assert.strictEqual((await call("PATCH", url, { cookie: otro, json: { active: false } })).status, 400);
  assert.strictEqual((await call("PATCH", url, { cookie: otro, json: { countries: "PE" } })).status, 400);
  assert.ok(principal.active && principal.countries === "*" && db.tables.admin_users.length === 2);

  // Editarle la contraseña sí se puede (el panel envía también los países).
  assert.strictEqual((await call("PATCH", url, { cookie: otro, json: { countries: "*", password: "nueva-temporal-1" } })).status, 200);
  const temporal = (await login("admin", "nueva-temporal-1")).cookie;
  assert.strictEqual((await call("GET", "/", { cookie: temporal })).to, "/admin/cambiar-clave");

  const lista = JSON.parse((await call("GET", "/api/admin-users", { cookie: otro })).text).users;
  assert.deepStrictEqual(lista.map((u) => u.principal), [true, false]);

  assert.strictEqual((await call("PATCH", `/api/admin-users/${tic.id}`, { cookie: admin, json: { active: false } })).status, 200);
  assert.strictEqual((await call("DELETE", `/api/admin-users/${tic.id}`, { cookie: admin })).status, 200);
  assert.strictEqual(db.tables.admin_users.length, 1);
});

test("el admin del servidor debe crear su contraseña, y la del servidor deja de servir", async (t) => {
  const { db, call, login } = await setup(t);
  const { cookie } = await login("admin", "clave-inicial-prueba");
  assert.strictEqual((await call("GET", "/", { cookie })).to, "/admin/cambiar-clave");
  assert.strictEqual((await call("GET", "/api/users", { cookie })).status, 403);
  assert.strictEqual((await call("GET", "/api/me", { basic: "admin:clave-inicial-prueba" })).status, 403);
  const cambiar = (password) => call("POST", "/cambiar-clave", { cookie, form: { password, password2: password } });
  assert.strictEqual((await cambiar("clave-inicial-prueba")).to, "/admin/cambiar-clave?error=igual");

  const listo = await cambiar("solo-tic-456");
  assert.strictEqual(listo.to, "/admin/");
  assert.deepStrictEqual(JSON.parse((await call("GET", "/api/me", { cookie: listo.cookie })).text), { user: "admin", countries: ["*"] });
  assert.strictEqual((await login("admin", "clave-inicial-prueba")).to, "/admin/login?error=1");
  const otraVez = await login("admin", "solo-tic-456");
  assert.strictEqual((await call("GET", "/", { cookie: otraVez.cookie })).status, 200);
  // Una sesión inicial anterior ya no puede pisar la contraseña nueva.
  assert.strictEqual((await cambiar("intento-789")).to, "/admin/logout");
  assert.strictEqual(db.tables.admin_users.length, 1);
});
