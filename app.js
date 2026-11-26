// Lógica HTTP del bot de MediDía.
//
// crearApp() recibe todas sus dependencias (Firestore, Auth, cliente de Twilio)
// en vez de crearlas adentro. index.js le pasa las reales; los tests le pasan
// dobles en memoria. Así el comportamiento de seguridad (firmas, tokens, rate
// limits) se puede probar sin tocar Firebase ni mandar WhatsApps de verdad.

const crypto = require('crypto');
const express = require('express');
const twilio = require('twilio');

const MINUTO = 60 * 1000;
const VIGENCIA_CODIGO_MS = 10 * MINUTO;
const MAX_INTENTOS_POR_CODIGO = 5;

// Decisión de producto: máximo 3 solicitudes de vinculación por día.
const LIMITE_CODIGOS_VINCULO_24H = 3;

const LIMITE_SOLICITUDES_RESET = 3;
const VENTANA_RESET_MS = 15 * MINUTO;
const LIMITE_CONFIRMACIONES_RESET = 10;
const LIMITE_BUSQUEDAS_DNI = 20;

// Twilio exige formato E.164 con "+" (y el prefijo "whatsapp:") tanto en el
// número de origen como en el de destino. Si a cualquiera de los dos le falta
// algo, Twilio rechaza el mensaje en silencio: no tira error, simplemente no
// llega nada (ya costó una sesión de debug, commit 7bfc58c).
function aDestinoWhatsApp(telefono) {
  if (telefono.startsWith('whatsapp:+')) return telefono;
  if (telefono.startsWith('whatsapp:')) return `whatsapp:+${telefono.slice('whatsapp:'.length)}`;
  return `whatsapp:+${telefono.replace(/\D/g, '')}`;
}

// Firestore devuelve Timestamp; los tests y algunos documentos viejos, Date.
function aFecha(valor) {
  if (!valor) return null;
  return typeof valor.toDate === 'function' ? valor.toDate() : new Date(valor);
}

// Código de 6 dígitos con un generador criptográfico (Math.random es predecible).
function generarCodigoSeguro() {
  return String(crypto.randomInt(100000, 1000000));
}

// Rate limit en memoria. Alcanza para una sola instancia de Render; si algún día
// se escala a más de una, reemplazarlo por un contador en Firestore.
function crearLimitador(limite, ventanaMs, reloj) {
  const registros = new Map();
  return function permitir(clave) {
    const ahora = reloj().getTime();
    for (const [k, r] of registros) if (ahora > r.expiraEn) registros.delete(k);
    const registro = registros.get(clave);
    if (!registro) {
      registros.set(clave, { conteo: 1, expiraEn: ahora + ventanaMs });
      return true;
    }
    if (registro.conteo >= limite) return false;
    registro.conteo += 1;
    return true;
  };
}

function esTextoNoVacio(valor, max = 200) {
  return typeof valor === 'string' && valor.trim().length > 0 && valor.length <= max;
}

function crearApp({
  db,
  auth,
  twilioClient,
  twilioAuthToken,
  twilioFrom,
  urlPublica,
  reloj = () => new Date(),
  generarCodigo = generarCodigoSeguro,
  log = console,
}) {
  const app = express();
  // Render termina el TLS en su proxy: sin esto req.protocol sería "http" y la
  // firma de Twilio (que se calcula sobre la URL https) nunca coincidiría.
  app.set('trust proxy', true);
  app.use(express.urlencoded({ extended: false, limit: '20kb' }));
  app.use(express.json({ limit: '10kb' }));

  const TWILIO_FROM = aDestinoWhatsApp(twilioFrom || '14155238886');
  const permitirSolicitudReset = crearLimitador(LIMITE_SOLICITUDES_RESET, VENTANA_RESET_MS, reloj);
  const permitirConfirmacionReset = crearLimitador(LIMITE_CONFIRMACIONES_RESET, VENTANA_RESET_MS, reloj);
  const permitirBusquedaDni = crearLimitador(LIMITE_BUSQUEDAS_DNI, VENTANA_RESET_MS, reloj);

  // ---------------------------------------------------------------------------
  // Middlewares de seguridad
  // ---------------------------------------------------------------------------

  // Solo Twilio puede llamar al webhook: el bot identifica al usuario por el
  // número "From", así que la firma garantiza que ese número es real.
  function soloTwilio(req, res, next) {
    const firma = req.get('X-Twilio-Signature');
    if (!twilioAuthToken || !firma) return res.status(403).send('Forbidden');
    const base = urlPublica ? urlPublica.replace(/\/$/, '') : `${req.protocol}://${req.get('host')}`;
    const valida = twilio.validateRequest(twilioAuthToken, firma, base + req.originalUrl, req.body || {});
    if (!valida) return res.status(403).send('Forbidden');
    next();
  }

  // Exige un ID token de Firebase (Authorization: Bearer <token>) y deja el uid
  // verificado en req.uid. El uid nunca se toma del body: ahí lo puede poner
  // cualquiera.
  async function requiereUsuario(req, res, next) {
    const encabezado = req.get('Authorization') || '';
    const [tipo, token] = encabezado.split(' ');
    if (tipo !== 'Bearer' || !token) {
      return res.status(401).json({ ok: false, error: 'No autenticado' });
    }
    try {
      const decodificado = await auth.verifyIdToken(token);
      req.uid = decodificado.uid;
      next();
    } catch {
      res.status(401).json({ ok: false, error: 'Sesión inválida o vencida' });
    }
  }

  // ---------------------------------------------------------------------------
  // Helpers de datos
  // ---------------------------------------------------------------------------

  // La app guarda el teléfono solo con dígitos; Twilio lo manda como "+549...".
  // Se buscan las dos variantes para que el webhook encuentre la cuenta.
  async function obtenerUidPorTelefono(telefono) {
    if (!telefono) return null;
    const digitos = String(telefono).replace(/\D/g, '');
    if (!digitos) return null;
    const snapshot = await db.collection('usuarios')
      .where('telefono', 'in', [digitos, `+${digitos}`])
      .get();
    if (snapshot.empty) return null;
    return snapshot.docs[0].id;
  }

  async function obtenerUsuario(uid) {
    const snap = await db.collection('usuarios').doc(uid).get();
    return snap.exists ? snap.data() : null;
  }

  async function consumirCodigo(snapshot, codigoIngresado, campoExpira) {
    const ahora = reloj();
    for (const docSnap of snapshot.docs) {
      const data = docSnap.data();
      const expira = aFecha(data[campoExpira]);
      if (!expira || expira < ahora) continue;
      if ((data.intentos || 0) >= MAX_INTENTOS_POR_CODIGO) continue;
      if (data.codigo === codigoIngresado) {
        await docSnap.ref.update({ usado: true });
        return true;
      }
      await docSnap.ref.update({ intentos: (data.intentos || 0) + 1 });
    }
    return false;
  }

  async function invalidarCodigos(docs) {
    await Promise.all(docs.map((d) => d.ref.update({ usado: true })));
  }

  // ---------------------------------------------------------------------------
  // Webhook de WhatsApp
  // ---------------------------------------------------------------------------

  app.post('/bot', soloTwilio, async (req, res) => {
    const twiml = new twilio.twiml.MessagingResponse();
    const mensaje = (req.body.Body || '').trim().toLowerCase();
    const telefono = (req.body.From || '').replace('whatsapp:', '');

    try {
      const uid = await obtenerUidPorTelefono(telefono);
      let respuesta;
      if (!uid) {
        respuesta = '⚠️ No encontré tu cuenta MediDía. Asegurate de estar registrado con este número.';
      } else if (mensaje.includes('turno')) {
        respuesta = await obtenerTurnos(db, uid, reloj());
      } else if (mensaje.includes('medicamento') || mensaje.includes('pastilla') || mensaje.includes('remedio')) {
        respuesta = await obtenerMedicamentos(db, uid, reloj());
      } else if (mensaje.includes('stock')) {
        respuesta = await obtenerStockBajo(db, uid);
      } else {
        respuesta = '👋 Hola! Soy el asistente de MediDía.\n\nPodés consultarme:\n• *turnos* → próximos turnos médicos\n• *medicamentos* → medicamentos del día\n• *stock* → medicamentos con stock bajo';
      }
      twiml.message(respuesta);
    } catch (error) {
      log.error('Error en /bot:', error);
      twiml.message('Hubo un error al consultar la información. Intentá de nuevo.');
    }

    res.type('text/xml').send(twiml.toString());
  });

  // ---------------------------------------------------------------------------
  // Vinculación familiar
  // ---------------------------------------------------------------------------
  // El bot genera el código, busca él mismo el teléfono del destinatario y arma
  // el texto del mensaje; la app solo indica a quién quiere vincularse. Así el
  // código nunca pasa por el cliente y el bot solo escribe a usuarios reales.

  app.post('/enviar-codigo', requiereUsuario, async (req, res) => {
    const { destinatarioUid } = req.body || {};
    if (!esTextoNoVacio(destinatarioUid, 128)) {
      return res.status(400).json({ ok: false, error: 'Parámetros faltantes' });
    }
    if (destinatarioUid === req.uid) {
      return res.status(400).json({ ok: false, error: 'No podés vincularte con vos mismo' });
    }

    try {
      const ahora = reloj();
      const previos = await db.collection('codigos_verificacion')
        .where('solicitanteUid', '==', req.uid)
        .get();
      const hace24h = ahora.getTime() - 24 * 60 * MINUTO;
      const enUltimas24h = previos.docs.filter((d) => {
        const creado = aFecha(d.data().creadoEn);
        return creado && creado.getTime() >= hace24h;
      });
      if (enUltimas24h.length >= LIMITE_CODIGOS_VINCULO_24H) {
        return res.status(429).json({ ok: false, error: 'Límite de 3 solicitudes diarias alcanzado.' });
      }

      const destinatario = await obtenerUsuario(destinatarioUid);
      if (!destinatario || !destinatario.telefono) {
        return res.status(404).json({ ok: false, error: 'La persona no tiene un teléfono registrado.' });
      }
      const solicitante = await obtenerUsuario(req.uid);
      const nombreSolicitante = (solicitante && solicitante.nombre) || 'Un usuario de MediDía';

      // Un solo código vigente por par solicitante → destinatario.
      await invalidarCodigos(previos.docs.filter((d) => {
        const data = d.data();
        return data.uid === destinatarioUid && data.usado === false;
      }));

      const codigo = generarCodigo();
      await db.collection('codigos_verificacion').add({
        uid: destinatarioUid,
        solicitanteUid: req.uid,
        codigo,
        creadoEn: ahora,
        expiresAt: new Date(ahora.getTime() + VIGENCIA_CODIGO_MS),
        usado: false,
        intentos: 0,
      });

      await twilioClient.messages.create({
        from: TWILIO_FROM,
        to: aDestinoWhatsApp(destinatario.telefono),
        body:
          `🔐 Tu código de verificación MediDía es: ${codigo}\n` +
          `${nombreSolicitante} quiere vincularse con vos.\n` +
          'Este código expira en 10 minutos.',
      });
      res.json({ ok: true });
    } catch (error) {
      log.error('Error en /enviar-codigo:', error);
      res.status(500).json({ ok: false, error: 'No se pudo enviar el código' });
    }
  });

  // El código nunca se devuelve al cliente ni se compara del lado de la app: la
  // comparación vive acá, con Admin SDK, y la app solo recibe true/false.
  app.post('/verificar-codigo-vinculo', requiereUsuario, async (req, res) => {
    const { destinatarioUid, codigo } = req.body || {};
    if (!esTextoNoVacio(destinatarioUid, 128) || !/^\d{6}$/.test(String(codigo || ''))) {
      return res.status(400).json({ ok: false, error: 'Parámetros faltantes' });
    }
    try {
      const snapshot = await db.collection('codigos_verificacion')
        .where('uid', '==', destinatarioUid)
        .where('usado', '==', false)
        .get();
      // Solo cuentan los códigos que pidió quien está verificando.
      const propios = { docs: snapshot.docs.filter((d) => d.data().solicitanteUid === req.uid) };
      const valido = await consumirCodigo(propios, String(codigo), 'expiresAt');
      res.json({ ok: valido });
    } catch (error) {
      log.error('Error en /verificar-codigo-vinculo:', error);
      res.status(500).json({ ok: false, error: 'No se pudo verificar el código' });
    }
  });

  // Búsqueda de una persona por DNI para vincularse. Devuelve solo uid y nombre:
  // el resto del perfil (teléfono, DNI, vínculos) no sale del servidor, y la
  // colección usuarios no necesita ser listable desde la app.
  app.post('/buscar-usuario', requiereUsuario, async (req, res) => {
    const { dni, tipo } = req.body || {};
    if (!/^\d{7,8}$/.test(String(dni || ''))) {
      return res.status(400).json({ ok: false, error: 'El DNI debe tener 7 u 8 dígitos.' });
    }
    if (!permitirBusquedaDni(req.uid)) {
      return res.status(429).json({ ok: false, error: 'Demasiadas búsquedas. Esperá unos minutos.' });
    }
    try {
      let consulta = db.collection('usuarios').where('dni', '==', String(dni));
      if (tipo === 'paciente') consulta = consulta.where('tipo', '==', 'paciente');
      const snapshot = await consulta.get();
      const encontrado = snapshot.docs.find((d) => d.id !== req.uid);
      if (!encontrado) return res.json({ ok: true, usuario: null });
      res.json({ ok: true, usuario: { uid: encontrado.id, nombre: encontrado.data().nombre || '' } });
    } catch (error) {
      log.error('Error en /buscar-usuario:', error);
      res.status(500).json({ ok: false, error: 'No se pudo realizar la búsqueda' });
    }
  });

  // ---------------------------------------------------------------------------
  // Reset de contraseña por WhatsApp (sin sesión: la persona no puede entrar)
  // ---------------------------------------------------------------------------

  app.post('/solicitar-reset', async (req, res) => {
    const { telefono } = req.body || {};
    if (!esTextoNoVacio(telefono, 30)) {
      return res.status(400).json({ ok: false, error: 'Falta el teléfono' });
    }
    // Responde ok siempre, exista o no la cuenta, para no filtrar qué números
    // están registrados.
    try {
      if (permitirSolicitudReset(telefono.replace(/\D/g, ''))) {
        const uid = await obtenerUidPorTelefono(telefono);
        if (uid) {
          const ahora = reloj();
          const anteriores = await db.collection('codigos_reset_password')
            .where('uid', '==', uid)
            .where('usado', '==', false)
            .get();
          await invalidarCodigos(anteriores.docs);

          const codigo = generarCodigo();
          await db.collection('codigos_reset_password').add({
            uid,
            codigo,
            creadoEn: ahora,
            expiraEn: new Date(ahora.getTime() + VIGENCIA_CODIGO_MS),
            usado: false,
            intentos: 0,
          });
          await twilioClient.messages.create({
            from: TWILIO_FROM,
            to: aDestinoWhatsApp(telefono),
            body:
              `🔐 Tu código para restablecer tu contraseña de MediDía es: ${codigo}\n` +
              'Expira en 10 minutos. Si no lo pediste vos, ignorá este mensaje.',
          });
        }
      }
    } catch (error) {
      log.error('Error en /solicitar-reset:', error);
    }
    res.json({ ok: true });
  });

  app.post('/confirmar-reset', async (req, res) => {
    const { telefono, codigo, nuevaContrasena } = req.body || {};
    if (!esTextoNoVacio(telefono, 30) || !/^\d{6}$/.test(String(codigo || '')) || typeof nuevaContrasena !== 'string') {
      return res.status(400).json({ ok: false, error: 'Parámetros faltantes' });
    }
    if (nuevaContrasena.length < 6 || nuevaContrasena.length > 128) {
      return res.status(400).json({ ok: false, error: 'La contraseña debe tener al menos 6 caracteres' });
    }
    if (!permitirConfirmacionReset(telefono.replace(/\D/g, ''))) {
      return res.status(429).json({ ok: false, error: 'Demasiados intentos. Esperá 15 minutos.' });
    }
    try {
      const uid = await obtenerUidPorTelefono(telefono);
      if (!uid) {
        return res.status(400).json({ ok: false, error: 'Código incorrecto o expirado' });
      }
      const snapshot = await db.collection('codigos_reset_password')
        .where('uid', '==', uid)
        .where('usado', '==', false)
        .get();
      const valido = await consumirCodigo(snapshot, String(codigo), 'expiraEn');
      if (!valido) {
        return res.status(400).json({ ok: false, error: 'Código incorrecto o expirado' });
      }
      await auth.updateUser(uid, { password: nuevaContrasena });
      res.json({ ok: true });
    } catch (error) {
      log.error('Error en /confirmar-reset:', error);
      res.status(500).json({ ok: false, error: 'No se pudo restablecer la contraseña' });
    }
  });

  app.get('/', (req, res) => res.send('MediDía Bot corriendo ✅'));

  return app;
}

// -----------------------------------------------------------------------------
// Respuestas del webhook
// -----------------------------------------------------------------------------

function parsearFecha(fechaStr) {
  if (!fechaStr || !/^\d{2}\/\d{2}\/\d{4}$/.test(fechaStr)) return null;
  const [dia, mes, anio] = fechaStr.split('/').map(Number);
  return new Date(anio, mes - 1, dia);
}

async function obtenerTurnos(db, userId, ahora) {
  const snapshot = await db.collection('turnos').where('userId', '==', userId).get();
  const hoy = new Date(ahora);
  hoy.setHours(0, 0, 0, 0);

  const proximos = snapshot.docs
    .map((d) => d.data())
    .filter((t) => {
      const fecha = parsearFecha(t.fecha);
      return fecha && fecha >= hoy;
    })
    .sort((a, b) => parsearFecha(a.fecha) - parsearFecha(b.fecha))
    .slice(0, 3);

  if (proximos.length === 0) return '📅 No hay turnos próximos agendados.';

  const lista = proximos.map((t) =>
    `📅 ${t.especialidad} - ${t.fecha} a las ${t.hora}hs${t.medico ? `\n   👨‍⚕️ ${t.medico}` : ''}${t.lugar ? `\n   📍 ${t.lugar}` : ''}`
  ).join('\n\n');

  return `🏥 *Próximos turnos:*\n\n${lista}`;
}

async function obtenerMedicamentos(db, userId, ahora) {
  const snapshot = await db.collection('medicamentos').where('userId', '==', userId).get();
  const medicamentos = snapshot.docs.map((d) => d.data());

  if (medicamentos.length === 0) return '💊 No hay medicamentos cargados.';

  const lista = medicamentos.map((m) => {
    const proxima = calcularProximaToma(m.horarioInicio, m.frecuencia, ahora);
    return `💊 *${m.nombre}* (${m.formato})\n   ⏰ Próxima toma: ${proxima}`;
  }).join('\n\n');

  return `💊 *Medicamentos:*\n\n${lista}`;
}

async function obtenerStockBajo(db, userId) {
  const snapshot = await db.collection('medicamentos').where('userId', '==', userId).get();
  const bajos = snapshot.docs
    .map((d) => d.data())
    .filter((m) => typeof m.stockActual === 'number' && typeof m.stockEnvase === 'number'
      && m.stockActual <= m.stockEnvase * 0.2);

  if (bajos.length === 0) return '✅ Todos los medicamentos tienen stock suficiente.';

  const lista = bajos.map((m) => `⚠️ *${m.nombre}*: quedan ${m.stockActual} ${m.unidad}`).join('\n');
  return `📦 *Stock bajo:*\n\n${lista}`;
}

function calcularProximaToma(horarioInicio, frecuencia, ahora = new Date()) {
  if (!horarioInicio || !frecuencia) return 'Sin datos';
  const match = String(frecuencia).match(/\d+/);
  const intervaloHoras = match ? parseInt(match[0], 10) : 0;
  const [horas, minutos] = String(horarioInicio).split(':').map(Number);
  // Un intervalo de 0 o un horario mal cargado dejaría el while de abajo en un
  // loop infinito.
  if (!intervaloHoras || intervaloHoras > 168 || Number.isNaN(horas) || Number.isNaN(minutos)) {
    return 'Sin datos';
  }
  const inicio = new Date(ahora);
  inicio.setHours(horas, minutos, 0, 0);
  let proxima = new Date(inicio);
  while (proxima <= ahora) {
    proxima = new Date(proxima.getTime() + intervaloHoras * 60 * MINUTO);
  }
  const horaStr = proxima.getHours().toString().padStart(2, '0');
  const minStr = proxima.getMinutes().toString().padStart(2, '0');
  const esHoy = proxima.toDateString() === ahora.toDateString();
  return esHoy ? `Hoy ${horaStr}:${minStr}` : `Mañana ${horaStr}:${minStr}`;
}

module.exports = {
  crearApp,
  aDestinoWhatsApp,
  calcularProximaToma,
  generarCodigoSeguro,
};
