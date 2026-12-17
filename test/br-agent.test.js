// Agente de Brasil (BR): "Alba", en portugués, con las mismas funciones que PE
// (Producto 3). Colombia (CO) no cambia.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "http://localhost";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "dummy";
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "dummy";
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "dummy";

const { test } = require("node:test");
const assert = require("node:assert");

const { langDirective, strings } = require("../lang");
const { isContactRequest, usesStrictContact, usesReexplain } = require("../rag-service");

test("BR se presenta como Alba y pide aceptar la política de privacidad con el botón Aceito", () => {
  const s = strings("BR");
  assert.match(s.consentText("Ana"), /^Olá, Ana, que bom ter você aqui! Sou a Alba, agente Brasil Multipaís da Aldeias Infantis SOS - Brasil. 🧸/);
  assert.match(s.consentText(), /^Olá, que bom ter você aqui!/);
  assert.match(s.consentText("Ana"), /Você aceita a Política de Privacidade da Aldeias Infantis SOS\?/);
  assert.match(s.consentText("Ana"), /https:\/\/www\.aldeiasinfantis\.org\.br\/privacidade-e-seguranca$/);
  assert.strictEqual(s.consentButtonTitle(), "Aceito");
});

test("BR: bienvenida con las 3 categorías y despedida de Alba", () => {
  const s = strings("BR");
  const welcome = s.welcome("Ana");
  assert.match(welcome, /^Obrigada! Posso te ajudar com estes temas:/);
  for (const cat of ["Regularização e Documentação", "Proteção Infantil e Familiar", "Acesso a Direitos e Serviços"]) {
    assert.ok(welcome.includes(`*${cat}:*`), cat);
  }
  assert.match(welcome, /Qual a sua pergunta\?$/);
  const adeus = "A Aldeias Infantis SOS e a Alba agradecem pelo contato. Quando precisar de algo, é só chamar! Até breve! 👋";
  assert.strictEqual(s.closing(), adeus);
  assert.strictEqual(s.inactivityFarewell(), adeus);
  assert.match(s.inactivityFarewellSteps(), /\*próximo\*/);
  assert.match(s.contactNotFound("Org"), /^Não tenho esse contato/);
});

test("BR: el idioma va al final del prompt, después del formato", () => {
  const d = langDirective("BR");
  assert.ok(d.indexOf("FORMATO DE RESPUESTA") < d.indexOf("SEMPRE em português"));
  assert.match(d, /"Passo 1 de 3:"/);
});

test("CO: igual que el agente de prueba, en español, sin textos de Brasil", () => {
  const s = strings("CO");
  assert.doesNotMatch(langDirective("CO"), /português/);
  assert.doesNotMatch(s.consentText("Ana"), /Aldeias|Obrigad/);
  assert.strictEqual(s.consentButtonTitle(), "Continuar");
  for (const cat of ["Regularización y documentación", "Protección infantil y familiar", "Acceso a derechos", "Empleabilidad y permanencia"]) {
    assert.ok(s.welcome("Ana").includes(`*${cat}:*`), cat);
  }
  assert.match(s.fallbackNoExcel(), /no tengo información por ahora/);
  assert.doesNotMatch(s.fallbackNoExcel("Aldeas Infantiles SOS Colombia"), /canales oficiales/);
  assert.match(s.inactivityFarewell(), /^Parece que ya no estás por aquí/);
});

test("pedidos de contacto en portugués solo cuentan en BR", () => {
  for (const t of ["Qual é o telefone do Conselho Tutelar?", "Me passa o contato da Defensoria", "Onde fica o CRAS?"]) {
    assert.strictEqual(isContactRequest(t, "BR"), true, t);
  }
  assert.strictEqual(isContactRequest("Qual o endereço?", "PE"), false);
  assert.strictEqual(isContactRequest("Meu filho pode estudar no Brasil?", "BR"), false);
});

test("BR: respuestas cortas como el agente de prueba (40 palabras; 65 por paso)", () => {
  assert.ok(langDirective("BR").includes('Máximo 40 palabras en total. Si presentas un paso ("Paso X de N"), hasta 65 palabras.'));
  assert.ok(langDirective("PE").includes("Máximo 50 palabras en total."));
});

test("BR: el saludo en medio de la conversación también dice Aldeias Infantis SOS - Brasil", () => {
  assert.match(strings("BR").smallTalk(), /^Olá! Sou a Alba, agente Brasil Multipaís da Aldeias Infantis SOS - Brasil\. 🧸/);
});

test("CO y BR no derivan a los canales de la organización; PE sí", () => {
  const org = "Aldeas Infantiles SOS";
  for (const cc of ["CO", "BR"]) {
    const s = strings(cc);
    for (const k of ["fallbackNoExcel", "contactFallback", "contactNotFound", "clarificationDefault"]) {
      assert.doesNotMatch(s[k](org), /canales oficiales|canais oficiais|servicios de|serviços da/, `${cc} ${k}`);
    }
    assert.match(langDirective(cc), /SIN DERIVAR A LA ORGANIZACIÓN/);
    assert.ok(langDirective(cc).trimEnd().endsWith("sí puedes darlos."), cc);
  }
  assert.match(strings("PE").contactNotFound(org), /canales oficiales/);
  assert.doesNotMatch(langDirective("PE"), /SIN DERIVAR/);
});

test("respuestas cortas («Sim», «Não», «Manaus») no usan el cache; preguntas completas sí", () => {
  const { isCacheableQuestion } = require("../rag-service");
  for (const q of ["Sim", "Não", "sim, obrigada", "Manaus", "Escola", "ok"]) assert.strictEqual(isCacheableQuestion(q), false, q);
  for (const q of ["O que preciso de documentos para viver no Brasil", "Onde posso buscar ajuda"]) assert.strictEqual(isCacheableQuestion(q), true, q);
});

test("BR y CO: sin el contacto no ofrecen contactos que no tienen; orientan dónde buscar", () => {
  for (const [cc, lugar] of [["BR", /\*CRAS\*/], ["CO", /\*Personería\*/]]) {
    for (const k of ["contactFallback", "contactNotFound"]) {
      const t = strings(cc)[k]("Org");
      assert.doesNotMatch(t, /Se quiser, posso|Si quieres, puedo/, cc + " " + k);
      assert.match(t, lugar, cc + " " + k);
    }
  }
});
