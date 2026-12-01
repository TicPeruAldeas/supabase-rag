require("dotenv").config({ quiet: true });

const REQUIRED_ENV = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "OPENAI_API_KEY",        // embeddings (text-embedding-3-small)
  "ANTHROPIC_API_KEY",     // LLM (Claude)
  "WHATSAPP_VERIFY_TOKEN",
  "INGEST_SECRET",
];
const missing = REQUIRED_ENV.filter((k) => !process.env[k]);
if (missing.length > 0) {
  console.error(`❌ Variables de entorno faltantes: ${missing.join(", ")}`);
  process.exit(1);
}

const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const OpenAI = require("openai").default;
const Anthropic = require("@anthropic-ai/sdk");
const { buildFlowEmbeddingInput } = require("./embedding-text");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const express = require("express");
const { askAI, saveConversationTurn, buildTopicsMenu, getActiveState } = require("./rag-service");
const { strings, stepSummarySystem } = require("./lang");
const { createInactivityTimers } = require("./inactivity");
const { SURVEY_GOOD_ID, SURVEY_IMPROVE_ID, usesSurvey, classifyRating, looksLikeQuery, createSurveyStore } = require("./survey");

const CLAUDE_MODEL = "claude-sonnet-4-6";

// App Secret(s) de Meta — validan la firma X-Hub-Signature-256 del webhook.
// Se admiten VARIOS: META_APP_SECRET y META_APP_SECRET_2, _3, ... (o cualquier
// sufijo). Un número en OTRA WhatsApp Business/app de Meta firma su webhook con
// otro App Secret; la firma se acepta si coincide con CUALQUIERA de los
// configurados. .trim(): Railway suele dejar un salto de línea/espacio al pegar
// el valor, lo que rompe el HMAC.
const META_APP_SECRETS = Object.entries(process.env)
  .filter(([k, v]) => /^META_APP_SECRET(_[A-Z0-9]+)?$/.test(k) && String(v || "").trim())
  .map(([, v]) => v.trim());

if (META_APP_SECRETS.length === 0) {
  console.warn("⚠️  Sin META_APP_SECRET(_*) — el webhook NO verificará la firma de Meta (riesgo de mensajes falsos).");
} else {
  console.log(`🔐 App Secrets configurados: ${META_APP_SECRETS.length}`);
}

// Columna "Datos" (contactos) de la base de conocimiento: ver datos-text.js.
const { mergeDatos } = require("./datos-text");
const { parseSteps } = require("./step-parser");

const app = express();
// Guardamos el cuerpo crudo para poder verificar el HMAC de Meta byte a byte.
app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));

// ── Verificación de firma del webhook de Meta ─────────────────
// Meta firma cada POST con HMAC-SHA256(appSecret, rawBody). Si la firma no
// coincide, el mensaje no proviene de Meta y se rechaza.
function verifyMetaSignature(req) {
  if (META_APP_SECRETS.length === 0) return true; // sin secret configurado no se puede validar (warning al arranque)
  const signature = req.headers["x-hub-signature-256"];
  if (!signature || !req.rawBody) {
    console.warn(`🔏 Firma ausente: header=${Boolean(signature)} rawBody=${Boolean(req.rawBody)}`);
    return false;
  }

  const sigBuf = Buffer.from(signature);
  // Se acepta si la firma coincide con CUALQUIERA de los App Secrets (una app u
  // otra WhatsApp Business). timingSafeEqual requiere buffers de igual longitud.
  const ok = META_APP_SECRETS.some((secret) => {
    const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody).digest("hex");
    const expBuf = Buffer.from(expected);
    return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
  });

  if (!ok) {
    // Diagnóstico sin filtrar el secret: si rawBodyLen != contentLength → body
    // alterado; si no coincide con ninguno → App Secret equivocado/mal pegado.
    console.warn(
      `🔏 Firma inválida — recibida=${signature.slice(0, 16)}… ` +
      `rawBodyLen=${req.rawBody.length} contentLength=${req.headers["content-length"]} secretsProbados=${META_APP_SECRETS.length}`
    );
  }
  return ok;
}

// ── Mapa multi-país: phoneNumberId → { countryCode, phoneNumberId, token }
// Formato nuevo: WHATSAPP_PHONE_NUMBER_ID_PE + WHATSAPP_TOKEN_PE (por cada país)
// Formato legacy: WHATSAPP_PHONE_NUMBER_ID + WHATSAPP_TOKEN (se asume PE)
const COUNTRY_MAP = {};

for (const [key, value] of Object.entries(process.env)) {
  const match = key.match(/^WHATSAPP_PHONE_NUMBER_ID_([A-Z]{2})$/);
  if (match && value) {
    const cc = match[1];
    const token = process.env[`WHATSAPP_TOKEN_${cc}`];
    if (token) {
      COUNTRY_MAP[value] = { countryCode: cc, phoneNumberId: value, token };
    } else {
      console.warn(`⚠️  WHATSAPP_TOKEN_${cc} no configurado — se ignorará ${cc}`);
    }
  }
}

// Compatibilidad con formato de un solo país
if (Object.keys(COUNTRY_MAP).length === 0 &&
    process.env.WHATSAPP_PHONE_NUMBER_ID &&
    process.env.WHATSAPP_TOKEN) {
  const id = process.env.WHATSAPP_PHONE_NUMBER_ID;
  COUNTRY_MAP[id] = { countryCode: "PE", phoneNumberId: id, token: process.env.WHATSAPP_TOKEN };
  console.warn("⚠️  Formato legacy detectado. Migra a WHATSAPP_PHONE_NUMBER_ID_XX / WHATSAPP_TOKEN_XX");
}

if (Object.keys(COUNTRY_MAP).length === 0) {
  console.error("❌ No hay países configurados. Define WHATSAPP_PHONE_NUMBER_ID_XX y WHATSAPP_TOKEN_XX para cada país.");
  process.exit(1);
}

const configuredCountries = [...new Set(Object.values(COUNTRY_MAP).map(c => c.countryCode))];
console.log(`🌎 Países configurados: ${configuredCountries.join(", ")}`);

const WHATSAPP_VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const ASK_SECRET = process.env.ASK_SECRET || process.env.INGEST_SECRET;

// ── Dedup de reintentos de Meta ───────────────────────────────
// Meta reenvía el mismo mensaje si el webhook tarda en responder. Recordamos
// los wa_message_id recientes para no procesar (ni responder) dos veces.
const seenMessageIds = new Map(); // wa_message_id → timestamp
const MESSAGE_DEDUP_TTL_MS = 5 * 60 * 1000;

// Edad máxima de un mensaje entrante. Mensajes más viejos (reentregas de Meta
// tras un redeploy) se descartan para no responder mensajes "fantasma".
const MAX_INBOUND_MESSAGE_AGE_MS = (Number(process.env.MAX_INBOUND_MESSAGE_AGE_SECONDS) || 180) * 1000;

function alreadyProcessed(messageId) {
  if (!messageId) return false;
  const now = Date.now();

  if (seenMessageIds.size > 1000) {
    for (const [id, ts] of seenMessageIds) {
      if (now - ts > MESSAGE_DEDUP_TTL_MS) seenMessageIds.delete(id);
    }
  }

  const seen = seenMessageIds.get(messageId);
  if (seen && now - seen < MESSAGE_DEDUP_TTL_MS) return true;

  seenMessageIds.set(messageId, now);
  return false;
}

function hasBearerSecret(req, secret) {
  const authHeader = req.headers["authorization"];
  const apiKey = req.headers["x-api-key"];
  return authHeader === `Bearer ${secret}` || apiKey === secret;
}

// ── Destinatario del envío ────────────────────────────────────
// Un número clásico es solo dígitos → campo `to`. Un BSUID / username (formato
// "CC.alfanumérico", p. ej. "PE.1092950830124536", de quien escribe por nombre
// de usuario) va en `recipient` (+recipient_type) y se OMITE `to`, según la API
// de Meta. Enviar un BSUID en `to` da error "The phone number is malformed".
function whatsappRecipient(to) {
  return /^\d+$/.test(String(to || ""))
    ? { to: String(to) }
    : { recipient_type: "individual", recipient: String(to) };
}

// ── Enviar mensaje por WhatsApp (usa credenciales del país) ───
async function sendWhatsAppMessage(to, message, phoneNumberId, token) {
  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      ...whatsappRecipient(to),
      type: "text",
      text: { body: message },
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(data));
  return data;
}

// ── Enviar mensaje interactivo con botones (WhatsApp) ─────────
async function sendWhatsAppButton(to, bodyText, buttons, phoneNumberId, token) {
  const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      ...whatsappRecipient(to),
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: bodyText },
        action: { buttons: buttons.map((b) => ({ type: "reply", reply: b })) },
      },
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(data));
  return data;
}

// ── Consentimiento (pantalla "Continuar" al iniciar conversación) ──
// Se pide al inicio de cada CONVERSACIÓN nueva: si el usuario no aceptó dentro
// de la ventana de sesión, se muestra la tarjeta con el botón Continuar y no se
// procesa la consulta hasta que acepte. El consentimiento se registra como un
// turno role="system" (invisible al historial/citas) con event=consent_accepted.
const CONSENT_SESSION_MS = (Number(process.env.CONSENT_SESSION_HOURS) || 24) * 60 * 60 * 1000;
const CONSENT_BUTTON_ID = "consent_continue";
const CONSENT_TEXT_REGEX = /^\s*(continuar|acepto|aceptar|s[ií][\s,]+acepto|de acuerdo|estoy de acuerdo|aceito|aceitar|concordo|de acordo|estou de acordo|sim[\s,]+aceito)\b/i;

function isConsentAcceptance(buttonId, text) {
  return buttonId === CONSENT_BUTTON_ID || CONSENT_TEXT_REGEX.test(text || "");
}

// userText: mensaje de la persona. En el agente de prueba (XT) decide si los
// textos fijos salen en portugués; los demás países lo ignoran (ver lang.js).
function buildConsentText(userName, countryCode, userText) {
  return strings(countryCode, userText).consentText(userName);
}

// Último mensaje con el que se envió la tarjeta de consentimiento, por
// país:usuario. Al pulsar "Continuar" no llega texto, así que la bienvenida usa
// este mensaje para mantener el idioma. Solo en memoria: tras un reinicio la
// bienvenida sale en el idioma por defecto del país, sin otro efecto.
const CONSENT_TEXT_TTL_MS = 24 * 60 * 60 * 1000;
const consentPromptText = new Map(); // `${país}:${usuario}` → { text, ts }

function rememberConsentText(countryCode, userId, text) {
  if (!text) return;
  const now = Date.now();
  if (consentPromptText.size > 5000) {
    for (const [k, v] of consentPromptText) if (now - v.ts > CONSENT_TEXT_TTL_MS) consentPromptText.delete(k);
  }
  consentPromptText.set(`${countryCode}:${userId}`, { text, ts: now });
}

function recallConsentText(countryCode, userId) {
  const hit = consentPromptText.get(`${countryCode}:${userId}`);
  return hit && Date.now() - hit.ts <= CONSENT_TEXT_TTL_MS ? hit.text : "";
}

async function hasRecentConsent(userId, countryCode) {
  const cutoff = new Date(Date.now() - CONSENT_SESSION_MS).toISOString();
  // El consentimiento se detecta por el turno de aceptación del usuario
  // (event=consent_accept, role="user"). La tabla `conversations` de Aldeas
  // solo admite roles user/assistant (constraint conversations_role_check), por
  // eso NO se usa un turno role="system" como marcador.
  const { data, error } = await supabase
    .from("conversations")
    .select("id")
    .eq("user_id", userId)
    .eq("country_code", countryCode)
    .contains("metadata", { event: "consent_accept" })
    .gte("created_at", cutoff)
    .limit(1);
  if (error) {
    // Ante un error de BD no bloqueamos al usuario (fail-open).
    console.error(`⚠️  hasRecentConsent [${userId}/${countryCode}]:`, error.message);
    return true;
  }
  return (data || []).length > 0;
}

async function sendConsentCard(to, userName, phoneNumberId, token, countryCode, userText) {
  await sendWhatsAppButton(
    to,
    buildConsentText(userName, countryCode, userText),
    [{ id: CONSENT_BUTTON_ID, title: strings(countryCode, userText).consentButtonTitle() }],
    phoneNumberId,
    token
  );
}

// ── Procesar pasos "paso a paso" en background ────────────────
// Se ejecuta fuera del ciclo request/response de /ingest-row para no exceder
// el timeout del webhook (Make): cada paso requiere una llamada a Claude.
// Los resúmenes se generan en paralelo para minimizar la latencia total.
async function processStepsInBackground(flowId, answer, countryCode) {
  const steps = parseSteps(answer);
  if (steps.length === 0) return;

  await supabase
    .from("knowledge_steps")
    .delete()
    .eq("flow_id", flowId)
    .eq("country_code", countryCode);

  await Promise.all(steps.map(async (step) => {
    const summaryResponse = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 100,
      system: stepSummarySystem(countryCode),
      messages: [{
        role: "user",
        content: `Paso ${step.number} de ${steps.length}:\n${step.text}`,
      }],
    });

    await supabase.from("knowledge_steps").upsert({
      flow_id: flowId,
      step_number: step.number,
      step_summary: summaryResponse.content[0].text.trim(),
      step_detail: step.text,
      country_code: countryCode,
      source_name: "google_sheets",
      updated_at: new Date().toISOString(),
    }, { onConflict: "flow_id,country_code,step_number" });
  }));

  console.log(`✅ ${steps.length} pasos procesados en background [${flowId}]`);
}

// ── Panel de administración (visor de conversaciones) ─────────
app.use("/admin", require("./admin")(supabase));

// ── Verificación Meta ─────────────────────────────────────────
app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === WHATSAPP_VERIFY_TOKEN) {
    console.log("✅ Webhook verificado");
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// ── Cola por usuario (serialización) ──────────────────────────
// Meta puede entregar varios mensajes del mismo usuario casi a la vez. Sin
// serializar, se procesan en paralelo y se pisan el conversation_state (un
// mensaje cancela el flujo mientras otro lo avanza). Encadenamos las tareas
// del mismo usuario para que se ejecuten en orden, una tras otra.
const userQueues = new Map(); // key (país:usuario) → promesa con la cola de tareas

function runSerialized(key, task) {
  const prev = userQueues.get(key) || Promise.resolve();
  // .catch en la tarea → la cola nunca queda en estado rechazado y la siguiente
  // tarea siempre arranca, haya fallado o no la anterior.
  const current = prev.then(() => task()).catch((err) =>
    console.error(`❌ Error en tarea serializada [${key}]:`, err.message)
  );
  userQueues.set(key, current);
  // Libera la entrada cuando esta tarea es la última de la cola (evita fuga de memoria).
  current.finally(() => {
    if (userQueues.get(key) === current) userQueues.delete(key);
  });
  return current;
}

// ── Indicador "escribiendo…" ──────────────────────────────────
// Marca el mensaje entrante como leído y muestra "escribiendo…" al usuario
// mientras se genera la respuesta (Meta lo quita al enviar la respuesta o a los
// ~25 s). No acelera nada, pero evita que la espera parezca un bot colgado.
// Nunca bloquea ni rompe el flujo: cualquier error solo se registra.
// Activo en el agente de PRUEBA (XT), PE y BR.
const TYPING_INDICATOR_COUNTRIES = new Set(["XT", "PE", "BR", "CO"]);

async function sendTypingIndicator(messageId, phoneNumberId, token) {
  if (!messageId) return;
  try {
    const response = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        status: "read",
        message_id: messageId,
        typing_indicator: { type: "text" },
      }),
    });
    if (!response.ok) console.warn(`⚠️  Indicador "escribiendo" rechazado: ${(await response.text()).slice(0, 200)}`);
  } catch (err) {
    console.warn(`⚠️  Indicador "escribiendo" falló: ${err.message}`);
  }
}

// Despedida automática: si la persona deja de escribir durante 10 minutos tras
// una respuesta del agente, se le envía un mensaje de cierre (una sola vez; cada
// mensaje nuevo reinicia la cuenta). No se envía si el agente ya se despidió; a
// mitad de un paso a paso se envía una variante que invita a retomarlo. En PE, BR y el agente de prueba XT.
const FAREWELL_COUNTRIES = new Set(["PE", "XT", "BR", "CO"]);
const INACTIVITY_FAREWELL_MS = 10 * 60 * 1000;

// ¿La última respuesta avanzó un paso a paso que sigue abierto? Un flujo activo
// pero sin movimiento reciente (la persona cambió de tema) no cuenta.
async function isMidStepFlow(from, countryCode) {
  const state = await getActiveState(from, countryCode);
  if (!state) return false;
  const idleMs = Date.now() - new Date(state.updated_at).getTime();
  return idleMs <= INACTIVITY_FAREWELL_MS + 2 * 60 * 1000;
}

const inactivityTimers = createInactivityTimers(INACTIVITY_FAREWELL_MS, (key, ctx) =>
  runSerialized(key, async () => {
    // Si ya hubo encuesta en esta conversación (respondida o no), solo se despide.
    const surveyedAlready = Boolean(surveyStore.get(key));
    surveyStore.clear(key);
    const midSteps = await isMidStepFlow(ctx.from, ctx.countryCode);
    const s = strings(ctx.countryCode);
    // Países con encuesta: la despedida lleva la pregunta y los botones (salvo
    // a mitad de un paso a paso, donde se invita a retomarlo).
    const withSurvey = usesSurvey(ctx.countryCode) && !surveyedAlready && !midSteps;
    const message = withSurvey
      ? s.surveyInactivityFarewell()
      : (midSteps ? s.inactivityFarewellSteps() : s.inactivityFarewell());
    if (withSurvey) {
      await sendWhatsAppButton(ctx.from, message, [
        { id: SURVEY_GOOD_ID, title: s.surveyGoodTitle() },
        { id: SURVEY_IMPROVE_ID, title: s.surveyImproveTitle() },
      ], ctx.phoneNumberId, ctx.token);
      surveyStore.set(key, "rating", true);
    } else {
      await sendWhatsAppMessage(ctx.from, message, ctx.phoneNumberId, ctx.token);
    }
    await saveConversationTurn({
      userId: ctx.from, countryCode: ctx.countryCode, role: "assistant", message, source: "whatsapp",
      metadata: { event: "inactivity_farewell", survey: withSurvey, phone_number_id: ctx.incomingPhoneNumberId },
    }).catch((err) => console.error("Error guardando despedida:", err.message));
    console.log(`👋 [${ctx.countryCode}] ${ctx.from} — despedida por inactividad`);
  })
);

function scheduleFarewell(ctx) {
  if (!FAREWELL_COUNTRIES.has(ctx.countryCode)) return;
  inactivityTimers.schedule(`${ctx.countryCode}:${ctx.from}`, ctx);
}

// ── Encuesta de satisfacción al despedirse (ver survey.js) ────
const surveyStore = createSurveyStore();

// Envía la pregunta con los botones "Foi boa" / "Pode melhorar".
async function sendSurveyPrompt({ from, countryCode, phoneNumberId, token, incomingPhoneNumberId, closingMetadata }) {
  const s = strings(countryCode);
  const question = s.surveyQuestion();
  await sendWhatsAppButton(
    from,
    question,
    [
      { id: SURVEY_GOOD_ID, title: s.surveyGoodTitle() },
      { id: SURVEY_IMPROVE_ID, title: s.surveyImproveTitle() },
    ],
    phoneNumberId,
    token
  );
  surveyStore.set(`${countryCode}:${from}`, "rating");
  // Si no responde la encuesta, a los 10 minutos recibe igual la despedida.
  scheduleFarewell({ from, countryCode, phoneNumberId, token, incomingPhoneNumberId });
  await saveConversationTurn({
    userId: from, countryCode, role: "assistant", message: question, source: "whatsapp",
    metadata: { ...(closingMetadata || {}), event: "survey_prompt", phone_number_id: incomingPhoneNumberId },
  }).catch((err) => console.error("Error guardando encuesta:", err.message));
  console.log(`📝 [${countryCode}] ${from} — encuesta de satisfacción enviada`);
}

// Atiende la respuesta a la encuesta. Devuelve true si el mensaje era parte de
// la encuesta (calificación o comentario); false si debe procesarse normal.
async function handleSurveyReply({ from, text, buttonId, countryCode, phoneNumberId, token, messageId, incomingPhoneNumberId }) {
  if (!usesSurvey(countryCode)) return false;
  const key = `${countryCode}:${from}`;
  // "done": ya respondió hace poco; no hay nada pendiente.
  const stored = surveyStore.get(key);
  const stage = stored === "done" ? null : stored;
  const isSurveyButton = buttonId === SURVEY_GOOD_ID || buttonId === SURVEY_IMPROVE_ID;
  if (!stage && !isSurveyButton) return false;

  const s = strings(countryCode);
  const reply = async (message, event) => {
    await sendWhatsAppMessage(from, message, phoneNumberId, token);
    await saveConversationTurn({
      userId: from, countryCode, role: "assistant", message, source: "whatsapp",
      metadata: { event, phone_number_id: incomingPhoneNumberId },
    }).catch((err) => console.error("Error guardando respuesta de encuesta:", err.message));
  };

  // Calificación: botón, o texto equivalente mientras la pregunta está abierta.
  // late: la encuesta vino con la despedida automática (o ya venció): al
  // calificar solo se agradece, sin volver a despedirse.
  const late = surveyStore.isLate(key);
  const rating = isSurveyButton || stage === "rating" ? classifyRating(buttonId, text) : null;
  if (rating) {
    await saveConversationTurn({
      userId: from, countryCode, role: "user",
      message: text || (rating === "good" ? s.surveyGoodTitle() : s.surveyImproveTitle()),
      source: "whatsapp",
      metadata: { event: "survey_rating", rating, wa_message_id: messageId, phone_number_id: incomingPhoneNumberId },
    }).catch((err) => console.error("Error guardando calificación:", err.message));
    if (rating === "good") {
      surveyStore.set(key, "done");
      await reply(late ? s.surveyThanksGoodLate() : s.surveyThanksGood(), "survey_thanks");
    } else {
      surveyStore.set(key, "comment", late);
      await reply(s.surveyAskComment(), "survey_ask_comment");
      // Si no escribe el comentario, a los 10 minutos recibe la despedida
      // (si ya fue despedida, no se le vuelve a escribir).
      if (!late) scheduleFarewell({ from, countryCode, phoneNumberId, token, incomingPhoneNumberId });
    }
    console.log(`📝 [${countryCode}] ${from} — calificación: ${rating}`);
    return true;
  }

  // Comentario de mejora (si no parece una consulta nueva).
  if (stage === "comment" && text && !looksLikeQuery(text)) {
    surveyStore.set(key, "done");
    await saveConversationTurn({
      userId: from, countryCode, role: "user", message: text, source: "whatsapp",
      metadata: { event: "survey_comment", comment: text, wa_message_id: messageId, phone_number_id: incomingPhoneNumberId },
    }).catch((err) => console.error("Error guardando comentario:", err.message));
    await reply(late ? s.surveyThanksCommentLate() : s.surveyThanksComment(), "survey_thanks");
    console.log(`📝 [${countryCode}] ${from} — comentario de mejora recibido`);
    return true;
  }

  // Escribió otra cosa (una consulta): se cierra la encuesta y se responde normal.
  if (stage) surveyStore.clear(key);
  return false;
}

// Procesa un mensaje entrante completo: guarda turno, consulta RAG, responde y
// guarda la respuesta. Los `await` de guardado mantienen el orden cronológico en
// la BD para que el historial del siguiente mensaje sea consistente.
async function handleIncomingMessage({ from, text, countryCode, phoneNumberId, token, messageId, incomingPhoneNumberId }) {
  try {
    console.log(`📩 [${countryCode}] ${from}: ${text}`);

    // Sin await: corre en paralelo con el guardado y la consulta RAG.
    if (TYPING_INDICATOR_COUNTRIES.has(countryCode)) sendTypingIndicator(messageId, phoneNumberId, token);

    await saveConversationTurn({
      userId: from,
      countryCode,
      role: "user",
      message: text,
      source: "whatsapp",
      metadata: {
        event: "incoming_whatsapp_message",
        wa_message_id: messageId,
        phone_number_id: incomingPhoneNumberId,
      },
    }).catch((err) => console.error("Error guardando user:", err.message));

    const result = await askAI(from, countryCode, text, {
      source: "whatsapp",
      waMessageId: messageId,
      phoneNumberId: incomingPhoneNumberId,
    });

    // Al despedirse, en los países con encuesta se pregunta por la conversación
    // antes de la despedida (que llega después de calificar).
    // Si ya respondió la encuesta hace poco, se despide sin volver a preguntar.
    if (result.metadata?.search_type === "closing" && usesSurvey(countryCode)
        && surveyStore.get(`${countryCode}:${from}`) !== "done") {
      await sendSurveyPrompt({ from, countryCode, phoneNumberId, token, incomingPhoneNumberId, closingMetadata: result.metadata });
      return;
    }

    await sendWhatsAppMessage(from, result.response, phoneNumberId, token);
    console.log(`✅ [${countryCode}] ${from} → ${result.metadata?.search_type} ${result.metadata?.total_ms}ms`);
    if (result.metadata?.search_type !== "closing") {
      scheduleFarewell({ from, countryCode, phoneNumberId, token, incomingPhoneNumberId });
    }

    await saveConversationTurn({
      userId: from,
      countryCode,
      role: "assistant",
      message: result.response,
      source: "whatsapp",
      metadata: {
        event: "outgoing_whatsapp_message",
        phone_number_id: incomingPhoneNumberId,
        ...(result.metadata || {}),
      },
    }).catch((err) => console.error("Error guardando assistant:", err.message));

  } catch (err) {
    console.error("❌ Error procesando mensaje:", err.message);
    try {
      await sendWhatsAppMessage(
        from,
        strings(countryCode, text).technicalError(),
        phoneNumberId,
        token
      );
    } catch (sendErr) {
      console.error("❌ Error enviando fallback:", sendErr.message);
    }
  }
}

// ── Gate de consentimiento + ruteo del mensaje ────────────────
// 1. Si el mensaje es la aceptación (botón Continuar o "acepto"): registra el
//    consentimiento y da la bienvenida.
// 2. Si no hay consentimiento vigente en la sesión: envía la tarjeta Continuar
//    y NO procesa la consulta todavía.
// 3. Si ya consintió: procesa el mensaje normalmente.
async function handleConsentGate({ from, text, buttonId, userName, countryCode, phoneNumberId, token, messageId, incomingPhoneNumberId }) {
  // Texto que representa lo que envió el usuario (un botón sin texto = "Continuar").
  const inbound = text || (buttonId ? "Continuar" : "");
  try {
    if (isConsentAcceptance(buttonId, text)) {
      // Guarda el "Continuar" del usuario: este turno (event=consent_accept) es
      // el que marca el consentimiento vigente (ver hasRecentConsent).
      await saveConversationTurn({
        userId: from, countryCode, role: "user", message: inbound, source: "whatsapp",
        metadata: { event: "consent_accept", wa_message_id: messageId, phone_number_id: incomingPhoneNumberId },
      }).catch((err) => console.error("Error guardando aceptación:", err.message));

      // Agente de prueba (XT): la bienvenida lista los temas de su base. Para
      // los demás países el menú es "" y el texto no cambia. Un error no la bloquea.
      const topics = await buildTopicsMenu(countryCode).catch((err) => {
        console.error("⚠️  buildTopicsMenu:", err.message);
        return "";
      });
      // Idioma de la bienvenida: el del mensaje de aceptación si lo escribió, o
      // el del mensaje que originó la tarjeta (al pulsar el botón no hay texto).
      const langText = text || recallConsentText(countryCode, from);
      const welcome = strings(countryCode, langText).welcome(userName, topics);
      await sendWhatsAppMessage(from, welcome, phoneNumberId, token);
      scheduleFarewell({ from, countryCode, phoneNumberId, token, incomingPhoneNumberId });
      await saveConversationTurn({
        userId: from, countryCode, role: "assistant", message: welcome, source: "whatsapp",
        metadata: { event: "consent_welcome", phone_number_id: incomingPhoneNumberId },
      }).catch((err) => console.error("Error guardando bienvenida:", err.message));
      console.log(`✅ [${countryCode}] ${from} aceptó el consentimiento`);
      return;
    }

    // Respuesta a la encuesta de satisfacción (calificación o comentario).
    if (await handleSurveyReply({ from, text, buttonId, countryCode, phoneNumberId, token, messageId, incomingPhoneNumberId })) {
      return;
    }

    if (!(await hasRecentConsent(from, countryCode))) {
      // Guarda el mensaje del usuario y la tarjeta para reflejar el hilo completo.
      if (inbound) {
        await saveConversationTurn({
          userId: from, countryCode, role: "user", message: inbound, source: "whatsapp",
          metadata: { event: "incoming_whatsapp_message", wa_message_id: messageId, phone_number_id: incomingPhoneNumberId },
        }).catch((err) => console.error("Error guardando entrante:", err.message));
      }
      const card = buildConsentText(userName, countryCode, inbound);
      await sendConsentCard(from, userName, phoneNumberId, token, countryCode, inbound);
      rememberConsentText(countryCode, from, inbound);
      await saveConversationTurn({
        userId: from, countryCode, role: "assistant", message: card, source: "whatsapp",
        metadata: { event: "consent_prompt", phone_number_id: incomingPhoneNumberId },
      }).catch((err) => console.error("Error guardando tarjeta:", err.message));
      console.log(`📋 [${countryCode}] ${from} — tarjeta de consentimiento enviada`);
      return;
    }

    // Ya consintió: procesa solo si hay texto (handleIncomingMessage guarda los turnos).
    if (!text) return;
    await handleIncomingMessage({ from, text, countryCode, phoneNumberId, token, messageId, incomingPhoneNumberId });
  } catch (err) {
    console.error("❌ Error en gate de consentimiento:", err.message);
  }
}

// ── Mensajes entrantes ────────────────────────────────────────
app.post("/webhook", (req, res) => {
  // Rechaza cualquier POST que no esté firmado por Meta con el App Secret.
  if (!verifyMetaSignature(req)) {
    console.warn("⚠️  Firma de Meta inválida o ausente — webhook rechazado");
    return res.sendStatus(403);
  }

  res.sendStatus(200); // Siempre primero — evita reintento de Meta

  const value = req.body.entry?.[0]?.changes?.[0]?.value;
  const message = value?.messages?.[0];
  const metadata = value?.metadata;

  if (!message) return;

  const incomingPhoneNumberId = metadata?.phone_number_id;
  const countryConfig = COUNTRY_MAP[incomingPhoneNumberId];

  if (!countryConfig) {
    console.log(`⏭️  Ignorando — número no configurado: ${incomingPhoneNumberId}`);
    return;
  }

  const { countryCode, phoneNumberId, token } = countryConfig;
  // WhatsApp "usernames": los mensajes enviados por nombre de usuario NO traen
  // `from` (número), sino `from_user_id` (id opaco, p. ej. "PE.1092950830124536");
  // el perfil trae `username` en vez del número. Se responde a ese mismo
  // identificador. Aceptamos ambos formatos (número clásico y username).
  const from = message.from || message.from_user_id;
  const userName = value?.contacts?.[0]?.profile?.name || null;
  const text = message.text?.body;
  // Respuesta a un botón/lista interactiva (p. ej. el botón "Continuar").
  const buttonId = message.interactive?.button_reply?.id || message.interactive?.list_reply?.id || null;

  if (!text && !buttonId) return;

  // Guard: mensaje sin remitente. Con un payload inesperado (sin `from`), más
  // abajo fallaría el guardado (user_id null) y el envío (Meta: "to is required").
  // Registramos la forma del mensaje para diagnosticar y salimos limpio.
  if (!from) {
    console.warn(
      `⚠️  Webhook sin 'from' — type=${message.type} keys=[${Object.keys(message).join(",")}] ` +
      `contacts=${JSON.stringify(value?.contacts || null).slice(0, 300)} ` +
      `msg=${JSON.stringify(message).slice(0, 400)}`
    );
    return;
  }

  // Descarta mensajes viejos: tras un redeploy, el dedup en memoria se borra y
  // Meta puede reentregar webhooks pendientes de mensajes antiguos. El timestamp
  // (hora en que el usuario lo envió) permite ignorarlos para no responder
  // mensajes "fantasma" que el usuario percibe como no enviados.
  const messageAgeMs = Date.now() - Number(message.timestamp) * 1000;
  if (Number.isFinite(messageAgeMs) && messageAgeMs > MAX_INBOUND_MESSAGE_AGE_MS) {
    console.log(`⏭️  Mensaje viejo ignorado (${Math.round(messageAgeMs / 1000)}s): ${message.id}`);
    return;
  }

  // Ignora reintentos de Meta del mismo mensaje
  if (alreadyProcessed(message.id)) {
    console.log(`⏭️  Mensaje duplicado ignorado: ${message.id}`);
    return;
  }

  // La persona volvió a escribir: ya no corresponde la despedida pendiente.
  inactivityTimers.cancel(`${countryCode}:${from}`);

  // Serializa por usuario: los mensajes del mismo número se procesan en orden.
  runSerialized(`${countryCode}:${from}`, () =>
    handleConsentGate({
      from,
      text,
      buttonId,
      userName,
      countryCode,
      phoneNumberId,
      token,
      messageId: message.id || null,
      incomingPhoneNumberId,
    })
  );
});

// ── Endpoint REST para testing / ChatFuel ─────────────────────
app.post("/ask", async (req, res) => {
  if (!hasBearerSecret(req, ASK_SECRET)) {
    return res.status(401).json({ error: "No autorizado" });
  }

  try {
    const { question, country_code, user_id, source } = req.body;

    if (!question) return res.status(400).json({ error: "Falta question" });
    if (!user_id) return res.status(400).json({ error: "Falta user_id" });

    const countryCode = country_code || "PE";
    const inputSource = source || "api";

    saveConversationTurn({
      userId: user_id, countryCode, role: "user",
      message: question, source: inputSource,
      metadata: { event: "incoming_message" },
    }).catch((err) => console.error("Error guardando user:", err.message));

    const result = await askAI(user_id, countryCode, question, {
      source: inputSource,
    });

    res.json({ response: result.response, debug: result.metadata || {} });

    saveConversationTurn({
      userId: user_id, countryCode, role: "assistant",
      message: result.response, source: inputSource,
      metadata: { event: "assistant_response", ...(result.metadata || {}) },
    }).catch((err) => console.error("Error guardando assistant:", err.message));

  } catch (err) {
    console.error("Error en /ask:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Endpoint para Make / ingestión de filas ───────────────────
app.post("/ingest-row", async (req, res) => {
  const INGEST_SECRET = process.env.INGEST_SECRET;

  const authHeader = req.headers["authorization"];
  if (!authHeader || authHeader !== `Bearer ${INGEST_SECRET}`) {
    return res.status(401).json({ error: "No autorizado" });
  }

  try {
    const { ID, Categoria, Subtema, Pregunta, Respuesta, Datos, Tipo, country_code } = req.body;

    if (!ID || !Pregunta || !Respuesta || !Tipo) {
      return res.status(400).json({ error: "Faltan campos obligatorios: ID, Pregunta, Respuesta, Tipo" });
    }

    const rowCountryCode = country_code || "PE";
    const flowType = Tipo.toString().trim().toLowerCase()
      .normalize("NFD").replace(/[̀-ͯ]/g, "");

    // "Datos" (teléfonos, sedes, correos…) va dentro de `answer` bajo una sección
    // etiquetada; los pasos se parsean de la Respuesta original (ver datos-text.js).
    const storedAnswer = mergeDatos(Respuesta, Datos);

    // Generar embedding con OpenAI (Anthropic no tiene API de embeddings)
    const embeddingInput = buildFlowEmbeddingInput({
      category: Categoria,
      subtopic: Subtema,
      question: Pregunta,
      answer: storedAnswer,
    });
    const embeddingResponse = await openai.embeddings.create({
      model: "text-embedding-3-small",
      input: embeddingInput,
    });
    const embedding = embeddingResponse.data[0].embedding;

    // Upsert en knowledge_flows
    const { error: flowError } = await supabase
      .from("knowledge_flows")
      .upsert({
        flow_id: ID,
        category: Categoria || null,
        subtopic: Subtema || null,
        question: Pregunta,
        answer: storedAnswer,
        flow_type: flowType,
        country_code: rowCountryCode,
        embedding,
        source_name: "google_sheets",
        updated_at: new Date().toISOString(),
      }, { onConflict: "flow_id,country_code" });

    if (flowError) throw new Error(flowError.message);

    console.log(`✅ Fila ingestada: ${ID} [${flowType}] [${rowCountryCode}]`);
    res.json({ success: true, flow_id: ID, flow_type: flowType, country_code: rowCountryCode });

    // Los pasos requieren una llamada a Claude por cada uno: se procesan en
    // background para que la respuesta a Make no dependa de ello (evita timeout).
    if (flowType === "paso a paso" || flowType === "paso_a_paso") {
      processStepsInBackground(ID, Respuesta, rowCountryCode).catch((err) =>
        console.error(`❌ Error procesando pasos en background [${ID}]:`, err.message)
      );
    }

  } catch (err) {
    console.error("❌ Error en /ingest-row:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Cargar una matriz COMPLETA (Excel) — para Make ─────────────
// POST /ingest-excel?country=BR&sync=1[&dry_run=1]
// Cuerpo: el archivo .xlsx (binario o multipart/form-data). Autorización igual
// que /ingest-row (Bearer INGEST_SECRET). sync=1 quita del agente las preguntas
// que ya no están en el Excel; dry_run=1 solo muestra qué cambiaría.
const { ingestMatrix, fileFromRequest, verifyUpload } = require("./matrix-ingest");
// Clave de carga tolerante a lo que suele pasar al copiarla (Make, Railway):
// acepta «Bearer <clave>» o solo «<clave>», e ignora espacios y saltos de línea.
function ingestKeyOk(header) {
  const secret = String(process.env.INGEST_SECRET || "").trim();
  if (!secret) return false;
  const got = String(header || "").trim().replace(/^bearer\s+/i, "").trim();
  const a = Buffer.from(got), b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
app.post("/ingest-excel", express.raw({ type: () => true, limit: "15mb" }), async (req, res) => {
  const flag = (v) => ["1", "true", "si", "sí", "yes"].includes(String(v || "").toLowerCase());
  const buffer = fileFromRequest(req);
  const permitido = ingestKeyOk(req.headers["authorization"]) || (buffer && verifyUpload({
    token: req.query.token, exp: req.query.exp, country: req.query.country,
    sync: flag(req.query.sync), dryRun: flag(req.query.dry_run), buffer,
  }));
  if (!permitido) {
    return res.status(401).json({ ok: false, error: "No autorizado" });
  }
  try {
    const result = await ingestMatrix(supabase, {
      buffer,
      countryCode: req.query.country,
      sync: flag(req.query.sync),
      dryRun: flag(req.query.dry_run),
    });
    res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    console.error("❌ Error en /ingest-excel:", err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Servidor en puerto ${PORT}`);
});
