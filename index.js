// Punto de entrada en Render: arma las dependencias reales y levanta el server.
// La lógica de los endpoints vive en app.js.

const twilio = require('twilio');
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');
const { crearApp } = require('./app');

const REQUERIDAS = ['FIREBASE_SERVICE_ACCOUNT', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'];
const faltantes = REQUERIDAS.filter((nombre) => !process.env[nombre]);
if (faltantes.length) {
  console.error(`Faltan variables de entorno: ${faltantes.join(', ')}`);
  process.exit(1);
}

initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });

const app = crearApp({
  db: getFirestore(),
  auth: getAuth(),
  twilioClient: twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN),
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN,
  twilioFrom: process.env.TWILIO_WHATSAPP_FROM,
  // URL pública del servicio (ej. https://medidia-bot.onrender.com). Opcional:
  // si falta, se deduce del request. Fijarla evita problemas con proxies.
  urlPublica: process.env.PUBLIC_URL,
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot corriendo en puerto ${PORT}`));
