const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const twilio = require('twilio');
const { crearApp, aDestinoWhatsApp, calcularProximaToma, generarCodigoSeguro } = require('../app');
const { crearDb, crearAuth, crearTwilio, logSilencioso } = require('./dobles');

const AUTH_TOKEN_TWILIO = 'token-de-prueba';

async function levantar(deps) {
  const app = crearApp({
    twilioAuthToken: AUTH_TOKEN_TWILIO,
    twilioFrom: '+14155238886',
    log: logSilencioso,
    ...deps,
  });
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function post(base, ruta, body, headers = {}) {
  return fetch(base + ruta, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const conToken = (t) => ({ Authorization: `Bearer ${t}` });

describe('helpers', () => {
  test('aDestinoWhatsApp normaliza a whatsapp:+E.164', () => {
    assert.equal(aDestinoWhatsApp('5493421234567'), 'whatsapp:+5493421234567');
    assert.equal(aDestinoWhatsApp('+54 9 342 123-4567'), 'whatsapp:+5493421234567');
    assert.equal(aDestinoWhatsApp('whatsapp:5493421234567'), 'whatsapp:+5493421234567');
    assert.equal(aDestinoWhatsApp('whatsapp:+5493421234567'), 'whatsapp:+5493421234567');
  });

  test('generarCodigoSeguro devuelve 6 dígitos', () => {
    for (let i = 0; i < 50; i++) assert.match(generarCodigoSeguro(), /^\d{6}$/);
  });

  test('calcularProximaToma tolera datos inválidos', () => {
    const ahora = new Date(2026, 10, 26, 10, 0);
    assert.equal(calcularProximaToma('08:00', '0 horas', ahora), 'Sin datos');
    assert.equal(calcularProximaToma('xx', 'cada 8 horas', ahora), 'Sin datos');
    assert.equal(calcularProximaToma('08:00', 'cada 8 horas', ahora), 'Hoy 16:00');
    assert.equal(calcularProximaToma('08:00', 'cada 24 horas', ahora), 'Mañana 08:00');
  });
});

describe('webhook /bot', () => {
  let ctx;
  before(async () => {
    const db = crearDb({
      usuarios: { pac1: { telefono: '5493421111111', nombre: 'Ana' } },
      medicamentos: {
        m1: { userId: 'pac1', nombre: 'Enalapril', formato: 'comprimido', horarioInicio: '08:00', frecuencia: 'cada 12 horas' },
      },
    });
    ctx = await levantar({ db, auth: crearAuth(), twilioClient: crearTwilio() });
  });
  after(() => ctx.server.close());

  const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
  const params = { From: 'whatsapp:+5493421111111', Body: 'medicamentos' };

  test('rechaza pedidos sin firma de Twilio', async () => {
    const res = await fetch(`${ctx.base}/bot`, { method: 'POST', headers: form, body: new URLSearchParams(params) });
    assert.equal(res.status, 403);
  });

  test('rechaza firmas inválidas', async () => {
    const res = await fetch(`${ctx.base}/bot`, {
      method: 'POST',
      headers: { ...form, 'X-Twilio-Signature': 'falsa' },
      body: new URLSearchParams(params),
    });
    assert.equal(res.status, 403);
  });

  test('responde con firma válida y encuentra al usuario aunque Twilio mande el +', async () => {
    const firma = twilio.getExpectedTwilioSignature(AUTH_TOKEN_TWILIO, `${ctx.base}/bot`, params);
    const res = await fetch(`${ctx.base}/bot`, {
      method: 'POST',
      headers: { ...form, 'X-Twilio-Signature': firma },
      body: new URLSearchParams(params),
    });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Enalapril/);
  });
});

describe('vinculación familiar', () => {
  let ctx, tw;
  before(async () => {
    const db = crearDb({
      usuarios: {
        fam1: { nombre: 'Carlos', telefono: '5493422222222' },
        pac1: { nombre: 'Ana', telefono: '5493421111111' },
        pac2: { nombre: 'Sin Tel' },
      },
    });
    tw = crearTwilio();
    let n = 0;
    ctx = await levantar({
      db,
      auth: crearAuth({ 'tok-fam1': 'fam1', 'tok-otro': 'otro' }),
      twilioClient: tw,
      generarCodigo: () => String(111111 + n++),
    });
  });
  after(() => ctx.server.close());

  test('exige sesión', async () => {
    assert.equal((await post(ctx.base, '/enviar-codigo', { destinatarioUid: 'pac1' })).status, 401);
    assert.equal((await post(ctx.base, '/enviar-codigo', { destinatarioUid: 'pac1' }, conToken('invalido'))).status, 401);
    assert.equal((await post(ctx.base, '/verificar-codigo-vinculo', { destinatarioUid: 'pac1', codigo: '111111' })).status, 401);
  });

  test('escribe solo al teléfono registrado del destinatario', async () => {
    const res = await post(ctx.base, '/enviar-codigo',
      { destinatarioUid: 'pac1', telefono: '5491100000000', nombreSolicitante: 'texto libre' },
      conToken('tok-fam1'));
    assert.equal(res.status, 200);
    const ultimo = tw.enviados.at(-1);
    assert.equal(ultimo.to, 'whatsapp:+5493421111111');
    assert.match(ultimo.body, /Carlos quiere vincularse/);
    assert.doesNotMatch(ultimo.body, /texto libre/);
  });

  test('404 si el destinatario no tiene teléfono', async () => {
    const res = await post(ctx.base, '/enviar-codigo', { destinatarioUid: 'pac2' }, conToken('tok-fam1'));
    assert.equal(res.status, 404);
  });

  test('el código solo es válido para quien lo pidió, y una sola vez', async () => {
    const codigo = tw.enviados.at(-1).body.match(/\d{6}/)[0];
    const ajeno = await post(ctx.base, '/verificar-codigo-vinculo', { destinatarioUid: 'pac1', codigo }, conToken('tok-otro'));
    assert.deepEqual(await ajeno.json(), { ok: false });
    const propio = await post(ctx.base, '/verificar-codigo-vinculo', { destinatarioUid: 'pac1', codigo }, conToken('tok-fam1'));
    assert.deepEqual(await propio.json(), { ok: true });
    const reuso = await post(ctx.base, '/verificar-codigo-vinculo', { destinatarioUid: 'pac1', codigo }, conToken('tok-fam1'));
    assert.deepEqual(await reuso.json(), { ok: false });
  });

  test('pedir un código nuevo invalida el anterior', async () => {
    await post(ctx.base, '/enviar-codigo', { destinatarioUid: 'pac1' }, conToken('tok-fam1'));
    const viejo = tw.enviados.at(-1).body.match(/\d{6}/)[0];
    await post(ctx.base, '/enviar-codigo', { destinatarioUid: 'pac1' }, conToken('tok-fam1'));
    const res = await post(ctx.base, '/verificar-codigo-vinculo', { destinatarioUid: 'pac1', codigo: viejo }, conToken('tok-fam1'));
    assert.deepEqual(await res.json(), { ok: false });
  });

  test('límite de 3 solicitudes por día', async () => {
    // Los tests anteriores ya generaron 3 códigos.
    const res = await post(ctx.base, '/enviar-codigo', { destinatarioUid: 'pac1' }, conToken('tok-fam1'));
    assert.equal(res.status, 429);
  });
});

describe('búsqueda por DNI', () => {
  let ctx;
  before(async () => {
    const db = crearDb({
      usuarios: {
        yo: { nombre: 'Yo', dni: '30111222', tipo: 'familiar' },
        pac1: { nombre: 'Ana', dni: '20111222', tipo: 'paciente', telefono: '5493421111111' },
        fam9: { nombre: 'Luis', dni: '25111222', tipo: 'familiar' },
      },
    });
    ctx = await levantar({ db, auth: crearAuth({ 'tok-yo': 'yo' }), twilioClient: crearTwilio() });
  });
  after(() => ctx.server.close());

  test('exige sesión y DNI válido', async () => {
    assert.equal((await post(ctx.base, '/buscar-usuario', { dni: '20111222' })).status, 401);
    assert.equal((await post(ctx.base, '/buscar-usuario', { dni: '12' }, conToken('tok-yo'))).status, 400);
  });

  test('devuelve solo uid y nombre', async () => {
    const res = await post(ctx.base, '/buscar-usuario', { dni: '20111222' }, conToken('tok-yo'));
    assert.deepEqual(await res.json(), { ok: true, usuario: { uid: 'pac1', nombre: 'Ana' } });
  });

  test('filtra por tipo y no se encuentra a sí mismo', async () => {
    const tipo = await post(ctx.base, '/buscar-usuario', { dni: '25111222', tipo: 'paciente' }, conToken('tok-yo'));
    assert.deepEqual(await tipo.json(), { ok: true, usuario: null });
    const propio = await post(ctx.base, '/buscar-usuario', { dni: '30111222' }, conToken('tok-yo'));
    assert.deepEqual(await propio.json(), { ok: true, usuario: null });
  });
});

describe('reset de contraseña', () => {
  let ctx, auth, tw;
  before(async () => {
    const db = crearDb({ usuarios: { u1: { telefono: '5493423333333' } } });
    auth = crearAuth();
    tw = crearTwilio();
    ctx = await levantar({ db, auth, twilioClient: tw, generarCodigo: () => '654321' });
  });
  after(() => ctx.server.close());

  test('responde ok aunque el número no exista, sin mandar nada', async () => {
    const res = await post(ctx.base, '/solicitar-reset', { telefono: '5490000000000' });
    assert.equal(res.status, 200);
    assert.equal(tw.enviados.length, 0);
  });

  test('flujo completo cambia la contraseña', async () => {
    await post(ctx.base, '/solicitar-reset', { telefono: '5493423333333' });
    assert.equal(tw.enviados.length, 1);
    const malo = await post(ctx.base, '/confirmar-reset', { telefono: '5493423333333', codigo: '000000', nuevaContrasena: 'nueva123' });
    assert.equal(malo.status, 400);
    const bueno = await post(ctx.base, '/confirmar-reset', { telefono: '5493423333333', codigo: '654321', nuevaContrasena: 'nueva123' });
    assert.equal(bueno.status, 200);
    assert.equal(auth.contrasenas.u1, 'nueva123');
  });

  test('valida la contraseña nueva', async () => {
    const res = await post(ctx.base, '/confirmar-reset', { telefono: '5493423333333', codigo: '654321', nuevaContrasena: '123' });
    assert.equal(res.status, 400);
  });

  test('limita los intentos de confirmación', async () => {
    let ultimo;
    for (let i = 0; i < 12; i++) {
      ultimo = await post(ctx.base, '/confirmar-reset', { telefono: '5493424444444', codigo: '000000', nuevaContrasena: 'nueva123' });
    }
    assert.equal(ultimo.status, 429);
  });
});
