// BR: si un paso a paso trae introducción (las dos formas de pedir refugio), se
// envía primero sola y los pasos empiezan cuando la persona los pide.
process.env.SUPABASE_URL = "http://localhost";
process.env.SUPABASE_SERVICE_ROLE_KEY = "dummy";
process.env.OPENAI_API_KEY = "dummy";
process.env.ANTHROPIC_API_KEY = "dummy";

const { test } = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const { parseSteps, introBeforeSteps, stepsWithoutIntro } = require("../step-parser");
const { mergeDatos } = require("../datos-text");

const INTRO = "Você pode solicitar refúgio pessoalmente nos PITRIG de Boa Vista, Pacaraima e Manaus, ou pela internet, no Sisconare. Pela internet, siga estes passos:";
const RESPUESTA = `${INTRO}\n1. Acesse o Sisconare e selecione “Cadastrar-se”.\n2. Acesse seu e-mail e defina sua senha.\n3. Selecione “Solicitação de refúgio”.`;
const LINK = "https://www.gov.br/pt-br/servicos/solicitar-refugio";
const PREGUNTA = "Como faço para solicitar refúgio?";
const INTRO_MSG = `Você pode pedir refúgio de duas formas:\n\n• *Pessoalmente:* nos PITRIG de Boa Vista, Pacaraima ou Manaus.\n• *Pela internet:* no Sisconare.\n${LINK}\n\nQuer que eu te explique o passo a passo para fazer pela internet?`;

// Base de datos en memoria y modelo simulado (sin red).
const db = { conversations: [], conversation_state: [], knowledge_flows: [], knowledge_steps: [] };
let nextId = 1;
function from(name) {
  const rows = (db[name] ||= []);
  const filters = [];
  let op = "select", payload, single = false, max = Infinity, sort;
  const q = new Proxy({}, {
    get(_t, k) {
      if (k === "then") return (ok, bad) => {
        let data;
        if (op === "insert") { data = [].concat(payload).map((p) => ({ id: nextId++, ...p })); rows.push(...data); }
        else {
          data = rows.filter((r) => filters.every((f) => f(r)));
          if (op === "update") data.forEach((r) => Object.assign(r, payload));
          if (sort) data = [...data].sort((a, b) => (a[sort.k] > b[sort.k] ? 1 : -1) * (sort.asc ? 1 : -1));
          data = data.slice(0, max);
        }
        return Promise.resolve({ data: single ? data[0] || null : data, error: null }).then(ok, bad);
      };
      return (...a) => {
        if (k === "insert" || k === "update") { op = k; payload = a[0]; }
        else if (k === "eq") filters.push((r) => r[a[0]] === a[1]);
        else if (k === "in") filters.push((r) => a[1].includes(r[a[0]]));
        else if (k === "order") sort = { k: a[0], asc: a[1]?.ascending !== false };
        else if (k === "limit") max = a[0];
        else if (k === "maybeSingle" || k === "single") single = true;
        return q;
      };
    },
  });
  return q;
}
const prompts = [];
let stepJson = { accion: "detalle", respuesta: "" };
async function create({ system, messages }) {
  const text = Array.isArray(system) ? system.map((b) => b.text).join("\n") : system;
  prompts.push(text);
  let out;
  if (text.includes("FORMATO DE ESTE MENSAJE")) out = INTRO_MSG;
  else if (text.includes("Responde ÚNICAMENTE con JSON válido")) out = JSON.stringify(stepJson);
  else if (text.includes("DETALLE DEL PASO 1")) out = "Passo 1 de 3:\nAcesse o Sisconare.\n\nQuer que eu te diga o próximo passo?";
  else if (text.includes("guiando al usuario en el Paso")) out = "Passo 2: defina sua senha.";
  else out = JSON.stringify({ intent: "followup", topic_changed: false, standalone_query: messages.at(-1).content, confidence: 0.9 });
  return { content: [{ text: out }], usage: {}, stop_reason: "end_turn" };
}
const load = Module._load;
Module._load = function (id, ...rest) {
  if (id === "@supabase/supabase-js") return { createClient: () => ({ from, rpc: async (_f, p) => ({ data: db.knowledge_flows.filter((f) => f.country_code === p.filter_country).map((f) => ({ ...f, similarity: 0.9 })), error: null }) }) };
  if (id === "@anthropic-ai/sdk") return class { constructor() { this.messages = { create }; } };
  if (id === "openai") return { default: class { constructor() { this.embeddings = { create: async () => ({ data: [{ embedding: [0] }], usage: {} }) }; } } };
  return load.call(this, id, ...rest);
};
const { askAI, stepsIntro } = require("../rag-service");
Module._load = load;

function seed(country) {
  for (const k of Object.keys(db)) db[k].length = 0;
  prompts.length = 0;
  const flow_id = `${country}-CT001-S003-002`;
  db.knowledge_flows.push({ flow_id, country_code: country, flow_type: "Paso a Paso", question: PREGUNTA, answer: mergeDatos(RESPUESTA, `Sisconare: ${LINK}`) });
  for (const s of parseSteps(RESPUESTA)) db.knowledge_steps.push({ flow_id, country_code: country, step_number: s.number, step_summary: `Resumen: ${s.text}`, step_detail: s.text });
}
let clock = Date.now() - 60000;
async function say(country, text) {
  const add = (role, message) => db.conversations.push({ user_id: "u", country_code: country, role, message, created_at: new Date((clock += 100)).toISOString() });
  add("user", text);
  const r = await askAI("u", country, text);
  add("assistant", r.response);
  return r;
}
const activeStep = () => db.conversation_state.filter((s) => s.status === "active").map((s) => s.current_step);

test("separa la introducción de los pasos", () => {
  assert.strictEqual(introBeforeSteps(RESPUESTA), INTRO);
  assert.strictEqual(introBeforeSteps("1. Uno\n2. Dos"), "");
  assert.strictEqual(introBeforeSteps("Solo texto"), "");
  assert.strictEqual(introBeforeSteps("Intro\nFASE 1: PAGOS\n1. Uno"), "");
  const rows = parseSteps(RESPUESTA).map((s) => ({ step_number: s.number, step_summary: "IA", step_detail: s.text }));
  const clean = stepsWithoutIntro(rows, INTRO);
  assert.strictEqual(clean[0].step_detail, "Acesse o Sisconare e selecione “Cadastrar-se”.");
  assert.strictEqual(clean[1].step_summary, "IA");
  assert.strictEqual(stepsWithoutIntro(rows, ""), rows);
});

test("solo BR envía primero la introducción", () => {
  assert.strictEqual(stepsIntro("BR", RESPUESTA), INTRO);
  for (const c of ["PE", "CO", "XT"]) assert.strictEqual(stepsIntro(c, RESPUESTA), "");
});

test("BR: primero las dos formas; con «sim» empieza el paso 1 y luego el 2", async () => {
  seed("BR");
  const a = await say("BR", PREGUNTA);
  assert.strictEqual(a.metadata.route, "flow_steps_intro");
  assert.strictEqual(a.response, INTRO_MSG);
  assert.deepStrictEqual(activeStep(), [0]);

  const b = await say("BR", "sim");
  assert.match(b.response, /^Passo 1 de 3/);
  assert.deepStrictEqual(activeStep(), [1]);
  assert.ok(!prompts.at(-1).includes("Boa Vista, Pacaraima"), "el paso 1 no repite la introducción");

  await say("BR", "próximo");
  assert.deepStrictEqual(activeStep(), [2]);
});

test("BR: si repite la pregunta, vuelve a recibir las dos formas", async () => {
  seed("BR");
  await say("BR", PREGUNTA);
  const again = await say("BR", "como faço para solicitar refugio");
  assert.strictEqual(again.metadata.route, "flow_steps_intro");
  assert.deepStrictEqual(activeStep(), [0]);
  await say("BR", "sim");
  assert.strictEqual((await say("BR", PREGUNTA)).response, INTRO_MSG);
  assert.deepStrictEqual(activeStep(), [0]);
});

test("BR: al elegir una opción con sus palabras, el modelo sabe que no empezó los pasos", async () => {
  seed("BR");
  await say("BR", PREGUNTA);
  stepJson = { accion: "detalle", respuesta: "Você pode ir a Boa Vista, Pacaraima ou Manaus." };
  await say("BR", "prefiro ir pessoalmente");
  assert.match(prompts.at(-1), /Todavía NO ha empezado los pasos/);
  assert.deepStrictEqual(activeStep(), [0]);
  stepJson = { accion: "siguiente", respuesta: "Passo 1 de 3: acesse o Sisconare." };
  await say("BR", "quero fazer pela internet");
  assert.deepStrictEqual(activeStep(), [1]);
});

test("BR: si prefiere ir en persona, el modelo recibe la orden de no preguntar la ciudad", async () => {
  for (const antes of [[], ["sim"]]) { // antes de empezar los pasos y en el paso 1
    seed("BR");
    await say("BR", PREGUNTA);
    for (const m of antes) await say("BR", m);
    stepJson = { accion: "detalle", respuesta: "Você pode ir a Boa Vista, Pacaraima ou Manaus." };
    await say("BR", "Prefiro ir pessoalmente");
    assert.match(prompts.at(-1), /NO le preguntes en qué ciudad está[^\n]*$/);
    assert.ok(prompts.at(-1).includes(INTRO));
    assert.deepStrictEqual(activeStep(), [antes.length]);
  }
});

test("CO: la regla de la opción sin pasos no se envía", async () => {
  seed("CO");
  await say("CO", PREGUNTA);
  stepJson = { accion: "detalle", respuesta: "Claro." };
  await say("CO", "prefiero ir en persona");
  assert.doesNotMatch(prompts.at(-1), /OPCIÓN SIN PASO A PASO/);
});

test("BR: «não» cierra la guía sin avanzar", async () => {
  seed("BR");
  await say("BR", PREGUNTA);
  assert.strictEqual((await say("BR", "não")).metadata.route, "active_flow_decline");
  assert.deepStrictEqual(activeStep(), []);
});

test("CO: el paso a paso empieza en el paso 1, como antes", async () => {
  seed("CO");
  assert.strictEqual((await say("CO", PREGUNTA)).metadata.route, "flow_step_start");
  assert.deepStrictEqual(activeStep(), [1]);
});
