// Carga de una matriz de conocimiento COMPLETA (archivo Excel) para un país.
// La usan el panel (/admin, botón «Subir matriz») y Make (POST /ingest-excel).
// Lee la PRIMERA pestaña del Excel (la versión vigente va primera), valida las
// filas y, si no es una vista previa, guarda las preguntas con su vector de
// búsqueda. Con `sync`, quita del agente las preguntas que ya no están en el
// Excel, para que el agente quede igual a la matriz.
const XLSX = require("xlsx");
const OpenAI = require("openai").default;
const Anthropic = require("@anthropic-ai/sdk");
const { buildFlowEmbeddingInput } = require("./embedding-text");
const { mergeDatos } = require("./datos-text");
const { parseSteps } = require("./step-parser");
const { stepSummarySystem } = require("./lang");

const CLAUDE_MODEL = "claude-sonnet-4-6";
const COUNTRIES = new Set(["PE", "CO", "BR", "XT"]);
const MAX_ROWS = 1000;
const EMBED_BATCH = 100;

let openai = null;
let anthropic = null;
function clients() {
  if (!openai) openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  if (!anthropic) anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return { openai, anthropic };
}

const txt = (v) => (v === undefined || v === null ? "" : String(v).trim());
const normTipo = (v) => txt(v).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const isSteps = (t) => t === "paso a paso" || t === "paso_a_paso";

// Lee el Excel y devuelve las filas válidas y los problemas encontrados.
function parseMatrix(buffer, countryCode) {
  // Un .xlsx es un ZIP: empieza con «PK».
  if (!buffer || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    return { fatal: "El archivo no es un Excel válido (.xlsx)." };
  }
  let wb;
  try {
    wb = XLSX.read(buffer, { type: "buffer" });
  } catch {
    return { fatal: "El archivo no es un Excel válido (.xlsx)." };
  }
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return { fatal: "El Excel no tiene pestañas." };
  const raw = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { defval: "" });
  if (raw.length === 0) return { fatal: `La pestaña «${sheetName}» está vacía.` };
  const cols = Object.keys(raw[0]).map((c) => c.trim());
  const faltan = ["ID", "Pregunta del usuario", "Respuesta"].filter((c) => !cols.includes(c));
  if (faltan.length) return { fatal: `A la pestaña «${sheetName}» le faltan las columnas: ${faltan.join(", ")}.` };
  if (raw.length > MAX_ROWS) return { fatal: `La pestaña tiene ${raw.length} filas; el máximo es ${MAX_ROWS}.` };

  // Encabezados con espacios de más («Tipo de respuesta ») se normalizan.
  const get = (row, name) => {
    for (const k of Object.keys(row)) if (k.trim() === name) return row[k];
    return "";
  };

  const rows = [];
  const problemas = [];
  const vistos = new Map();
  raw.forEach((r, i) => {
    const fila = i + 2; // fila 1 = encabezados
    let id = txt(get(r, "ID"));
    const question = txt(get(r, "Pregunta del usuario"));
    const answer = txt(get(r, "Respuesta"));
    if (!id && !question && !answer) return; // fila vacía
    if (!id || !question || !answer) {
      problemas.push(`Fila ${fila}: falta ${[!id && "ID", !question && "Pregunta", !answer && "Respuesta"].filter(Boolean).join(", ")}; no se carga.`);
      return;
    }
    // El agente de prueba usa IDs con prefijo «XT-» (ver ingest-excel.js).
    if (countryCode === "XT" && !id.toUpperCase().startsWith("XT-")) id = "XT-" + id;
    if (vistos.has(id)) {
      problemas.push(`Fila ${fila}: el ID ${id} está repetido (también en la fila ${vistos.get(id)}); no se carga.`);
      return;
    }
    vistos.set(id, fila);
    const datos = txt(get(r, "Datos"));
    rows.push({
      flow_id: id,
      category: txt(get(r, "Categoría")) || null,
      subtopic: txt(get(r, "Subtema")) || null,
      question,
      rawAnswer: answer,
      answer: mergeDatos(answer, datos),
      flow_type: normTipo(get(r, "Tipo de respuesta")),
    });
  });

  // Protección contra cargar la matriz de otro país: los IDs deben empezar con
  // el código del país (BR-…, CO-…, PE-…; el de prueba, XT-…).
  const ajenos = rows.filter((r) => !r.flow_id.toUpperCase().startsWith(countryCode + "-"));
  if (rows.length && ajenos.length > rows.length / 2) {
    return { fatal: `Los IDs de este Excel no son de ${countryCode} (por ejemplo, ${ajenos[0].flow_id}). Revisa que elegiste el país y el archivo correctos.` };
  }
  for (const r of ajenos) problemas.push(`El ID ${r.flow_id} no empieza con «${countryCode}-»; revisa si es correcto.`);

  return { sheetName, rows, problemas };
}

// Resúmenes de los pasos (una llamada a Claude por paso). Va en segundo plano.
async function processSteps(supabase, flowId, answer, countryCode) {
  const steps = parseSteps(answer);
  await supabase.from("knowledge_steps").delete().eq("flow_id", flowId).eq("country_code", countryCode);
  if (steps.length === 0) return;
  const { anthropic } = clients();
  for (const step of steps) {
    const resp = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 100,
      system: stepSummarySystem(countryCode),
      messages: [{ role: "user", content: `Paso ${step.number} de ${steps.length}:\n${step.text}` }],
    });
    await supabase.from("knowledge_steps").upsert({
      flow_id: flowId,
      step_number: step.number,
      step_summary: resp.content[0].text.trim(),
      step_detail: step.text,
      country_code: countryCode,
      source_name: "excel",
      updated_at: new Date().toISOString(),
    }, { onConflict: "flow_id,country_code,step_number" });
  }
}

/**
 * Carga (o previsualiza) una matriz completa.
 * @returns {{ ok, error?, pais, pestana, nuevas, actualizadas, sinCambios, quitar, quitadas, problemas, pasosEnProceso }}
 */
async function ingestMatrix(supabase, { buffer, countryCode, sync = false, dryRun = false }) {
  const pais = String(countryCode || "").toUpperCase();
  if (!COUNTRIES.has(pais)) return { ok: false, error: `País inválido: «${countryCode}». Usa PE, CO, BR o XT.` };
  if (!buffer || !buffer.length) return { ok: false, error: "No llegó ningún archivo." };

  const parsed = parseMatrix(buffer, pais);
  if (parsed.fatal) return { ok: false, error: parsed.fatal };
  const { sheetName, rows, problemas } = parsed;
  if (rows.length === 0) return { ok: false, error: "El Excel no tiene filas válidas para cargar.", problemas };

  const { data: actuales, error } = await supabase
    .from("knowledge_flows")
    .select("flow_id,question,answer,category,subtopic,flow_type")
    .eq("country_code", pais);
  if (error) return { ok: false, error: "No se pudo leer la base de conocimiento: " + error.message };

  const prev = new Map((actuales || []).map((f) => [f.flow_id, f]));
  const enExcel = new Set(rows.map((r) => r.flow_id));
  const nuevas = rows.filter((r) => !prev.has(r.flow_id));
  const cambiadas = rows.filter((r) => {
    const p = prev.get(r.flow_id);
    return p && (p.question !== r.question || p.answer !== r.answer || (p.category || null) !== r.category ||
      (p.subtopic || null) !== r.subtopic || (p.flow_type || "") !== r.flow_type);
  });
  const quitar = [...prev.keys()].filter((id) => !enExcel.has(id)).sort();
  const resumen = {
    ok: true, pais, pestana: sheetName, total: rows.length,
    nuevas: nuevas.map((r) => r.flow_id),
    actualizadas: cambiadas.map((r) => r.flow_id),
    sinCambios: rows.length - nuevas.length - cambiadas.length,
    quitar: sync ? quitar : [],
    noEstanEnExcel: quitar,
    problemas,
    vistaPrevia: dryRun,
  };
  if (dryRun) return resumen;

  // Solo se procesan las filas nuevas o modificadas.
  const aGuardar = [...nuevas, ...cambiadas];
  const { openai } = clients();
  for (let i = 0; i < aGuardar.length; i += EMBED_BATCH) {
    const lote = aGuardar.slice(i, i + EMBED_BATCH);
    const emb = await openai.embeddings.create({
      model: "text-embedding-3-small",
      input: lote.map((r) => buildFlowEmbeddingInput({ category: r.category, subtopic: r.subtopic, question: r.question, answer: r.answer })),
    });
    const ahora = new Date().toISOString();
    const { error: upErr } = await supabase.from("knowledge_flows").upsert(lote.map((r, k) => ({
      flow_id: r.flow_id, category: r.category, subtopic: r.subtopic, question: r.question,
      answer: r.answer, flow_type: r.flow_type, country_code: pais,
      embedding: emb.data[k].embedding, source_name: "excel", updated_at: ahora,
    })), { onConflict: "flow_id,country_code" });
    if (upErr) return { ...resumen, ok: false, error: "Error guardando las preguntas: " + upErr.message };
  }

  let quitadas = [];
  if (sync && quitar.length) {
    await supabase.from("knowledge_steps").delete().eq("country_code", pais).in("flow_id", quitar);
    const { error: delErr } = await supabase.from("knowledge_flows").delete().eq("country_code", pais).in("flow_id", quitar);
    if (delErr) return { ...resumen, ok: false, error: "Las preguntas se cargaron, pero no se pudieron quitar las que ya no están: " + delErr.message };
    quitadas = quitar;
  }

  // Pasos: en segundo plano y de a uno, para responder rápido (Make corta a los 40 s).
  const conPasos = aGuardar.filter((r) => isSteps(r.flow_type));
  (async () => {
    for (const r of conPasos) {
      await processSteps(supabase, r.flow_id, r.rawAnswer, pais)
        .catch((err) => console.error(`❌ Pasos [${r.flow_id}]:`, err.message));
    }
    if (conPasos.length) console.log(`✅ Pasos procesados: ${conPasos.length} preguntas [${pais}]`);
  })();
  // Si una pregunta dejó de ser «paso a paso», se borran sus pasos viejos.
  const sinPasos = cambiadas.filter((r) => !isSteps(r.flow_type)).map((r) => r.flow_id);
  if (sinPasos.length) await supabase.from("knowledge_steps").delete().eq("country_code", pais).in("flow_id", sinPasos);

  console.log(`✅ Matriz ${pais} «${sheetName}»: ${nuevas.length} nuevas, ${cambiadas.length} actualizadas, ${quitadas.length} quitadas`);
  return { ...resumen, quitadas, pasosEnProceso: conPasos.length };
}

// Saca el archivo del cuerpo de la petición: binario directo
// (application/octet-stream) o el primer archivo de un multipart/form-data
// (así lo manda el módulo HTTP de Make). Requiere express.raw en la ruta.
function fileFromRequest(req) {
  const body = Buffer.isBuffer(req.body) ? req.body : null;
  if (!body || !body.length) return null;
  const ct = String(req.headers["content-type"] || "");
  const mb = ct.match(/multipart\/form-data;.*boundary="?([^";]+)"?/i);
  if (!mb) return body;
  const sep = Buffer.from("--" + mb[1]);
  let pos = body.indexOf(sep);
  while (pos !== -1) {
    const next = body.indexOf(sep, pos + sep.length);
    if (next === -1) break;
    const part = body.subarray(pos + sep.length, next);
    const headEnd = part.indexOf("\r\n\r\n");
    if (headEnd !== -1) {
      const head = part.subarray(0, headEnd).toString("utf8");
      if (/filename=/i.test(head)) return part.subarray(headEnd + 4, part.length - 2); // sin el \r\n final
    }
    pos = next;
  }
  return null;
}

// Permiso temporal para que Make pueda reenviar el Excel sin guardar ninguna
// clave: el panel firma (con INGEST_SECRET) el país, las opciones, el
// vencimiento y la huella del archivo; /ingest-excel lo verifica. Sirve solo
// para ESE archivo y vence a los pocos minutos.
const crypto = require("crypto");
const TOKEN_TTL_MS = 10 * 60 * 1000;
function tokenPayload({ country, sync, dryRun, exp, buffer }) {
  const hash = crypto.createHash("sha256").update(buffer).digest("hex");
  return [String(country || "").toUpperCase(), sync ? "1" : "0", dryRun ? "1" : "0", String(exp), hash].join("|");
}
function signUpload(opts) {
  const secret = String(process.env.INGEST_SECRET || "").trim();
  return crypto.createHmac("sha256", secret).update(tokenPayload(opts)).digest("hex");
}
function verifyUpload({ token, ...opts }) {
  const secret = String(process.env.INGEST_SECRET || "").trim();
  const exp = Number(opts.exp);
  if (!secret || !token || !Number.isFinite(exp)) return false;
  const now = Date.now();
  if (exp < now || exp > now + TOKEN_TTL_MS) return false;
  const a = Buffer.from(String(token)), b = Buffer.from(signUpload(opts));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = { ingestMatrix, parseMatrix, fileFromRequest, signUpload, verifyUpload, TOKEN_TTL_MS };
