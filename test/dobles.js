// Dobles en memoria de Firestore, Auth y Twilio para los tests.

let secuencia = 0;

function crearDocSnap(coleccion, id) {
  return {
    id,
    exists: coleccion.has(id),
    data: () => ({ ...coleccion.get(id) }),
    ref: {
      update: async (cambios) => {
        coleccion.set(id, { ...coleccion.get(id), ...cambios });
      },
    },
  };
}

function crearConsulta(coleccion, filtros) {
  return {
    where(campo, op, valor) {
      return crearConsulta(coleccion, [...filtros, { campo, op, valor }]);
    },
    async get() {
      const docs = [...coleccion.keys()]
        .filter((id) => filtros.every(({ campo, op, valor }) => {
          const actual = coleccion.get(id)[campo];
          if (op === '==') return actual === valor;
          if (op === 'in') return valor.includes(actual);
          throw new Error(`Operador no soportado en el doble: ${op}`);
        }))
        .map((id) => crearDocSnap(coleccion, id));
      return { empty: docs.length === 0, docs };
    },
  };
}

function crearDb(datosIniciales = {}) {
  const colecciones = new Map();
  const obtener = (nombre) => {
    if (!colecciones.has(nombre)) colecciones.set(nombre, new Map());
    return colecciones.get(nombre);
  };
  for (const [nombre, docs] of Object.entries(datosIniciales)) {
    for (const [id, data] of Object.entries(docs)) obtener(nombre).set(id, data);
  }
  return {
    collection(nombre) {
      const coleccion = obtener(nombre);
      return {
        ...crearConsulta(coleccion, []),
        doc: (id) => ({ get: async () => crearDocSnap(coleccion, id) }),
        add: async (data) => {
          const id = `auto-${++secuencia}`;
          coleccion.set(id, data);
          return { id };
        },
      };
    },
  };
}

function crearAuth(tokens = {}) {
  const contrasenas = {};
  return {
    contrasenas,
    async verifyIdToken(token) {
      if (!tokens[token]) throw new Error('token inválido');
      return { uid: tokens[token] };
    },
    async updateUser(uid, { password }) {
      contrasenas[uid] = password;
    },
  };
}

function crearTwilio() {
  const enviados = [];
  return {
    enviados,
    messages: {
      create: async (m) => {
        enviados.push(m);
        return { sid: 'SM1' };
      },
    },
  };
}

const logSilencioso = { error: () => {}, log: () => {} };

module.exports = { crearDb, crearAuth, crearTwilio, logSilencioso };
