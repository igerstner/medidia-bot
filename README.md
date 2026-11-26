# medidia-bot

Servicio Node.js + Express que acompaña a la app MediDía. Corre en Render.

## Qué hace

| Endpoint | Auth | Descripción |
|---|---|---|
| `POST /bot` | Firma de Twilio (`X-Twilio-Signature`) | Webhook de WhatsApp: el usuario consulta turnos, medicamentos y stock |
| `POST /enviar-codigo` | Firebase ID token | Genera y envía por WhatsApp el código de vinculación familiar al destinatario |
| `POST /verificar-codigo-vinculo` | Firebase ID token | Valida el código de vinculación (solo para quien lo pidió) |
| `POST /buscar-usuario` | Firebase ID token | Busca una persona por DNI; devuelve solo `uid` y `nombre` |
| `POST /solicitar-reset` | — | Envía un código de reset de contraseña por WhatsApp |
| `POST /confirmar-reset` | — | Confirma el reset con el código y cambia la contraseña |
| `GET /` | — | Health check |

Los endpoints autenticados esperan `Authorization: Bearer <idToken>` con el token de Firebase Auth del usuario logueado.

Límites: 3 códigos de vinculación por usuario cada 24 h; 3 solicitudes y 10 confirmaciones de reset por teléfono y 20 búsquedas por DNI por usuario cada 15 min; 5 intentos por código; códigos de 6 dígitos con vigencia de 10 minutos.

## Estructura

```
app.js      lógica HTTP (crearApp recibe Firestore, Auth y Twilio como dependencias)
index.js    arranque: crea las dependencias reales y levanta el servidor
scripts/    tareas de mantenimiento con Admin SDK
test/       tests con node:test y dobles en memoria (no tocan Firebase ni Twilio)
```

## Desarrollo

```bash
npm install
npm test
```

## Variables de entorno

Ver `.env.example`. En producción se cargan en el panel de Render; nunca se commitean.

En la consola de Twilio, el webhook del sandbox debe apuntar a `https://<servicio>.onrender.com/bot`, y `PUBLIC_URL` debe coincidir con ese dominio para que la validación de firma funcione.
