const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const os = require("node:os");
const express = require("express");
const { Server } = require("socket.io");

// En local toma las variables de .env; las que ya existan (Render) tienen prioridad.
if (require.main === module) {
  try {
    process.loadEnvFile(path.join(__dirname, ".env"));
  } catch {
    // sin archivo .env
  }
}

const IS_PRODUCTION = process.env.NODE_ENV === "production";
const ADMIN_USER = process.env.ADMIN_USER || "";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const ADMIN_ENABLED = Boolean(ADMIN_USER && ADMIN_PASSWORD);
// Firma las llaves de control. Debe ser fija para recuperar salas tras un reinicio;
// sin ella se usa una al azar y las salas se pierden, pero nadie puede robarlas.
const ROOM_SECRET = process.env.ROOM_SECRET || crypto.randomBytes(32).toString("hex");
const ADMIN_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// Salas permitidas al mismo tiempo. Al llenarse se libera la más vieja que esté vacía.
const MAX_ROOMS = Math.max(1, Number.parseInt(process.env.MAX_ROOMS, 10) || 100);
const MAX_ROOMS_PER_IP = 15;
const EMPTY_ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const SAVED_STATE_TTL_MS = 3 * 60 * 60 * 1000;

const DEFAULT_DURATION_MS = 8 * 60 * 1000;
const MIN_DURATION_MS = 1_000;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const PIN_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const PIN_LENGTH = 6;
// Invitación para un segundo control: más larga que un código de sala, de un solo uso.
const INVITE_LENGTH = 8;
const INVITE_TTL_MS = 10 * 60 * 1000;

const DISPLAY_MANIFEST = JSON.parse(
  fs.readFileSync(path.join(__dirname, "public", "display.webmanifest"), "utf8"),
);

const DEFAULT_BRANDING = {
  churchName: "La Iglesia de Jesucristo de los Santos de los Últimos Días",
  wardName: "",
  finishThanks: "Agradecemos su discurso.",
  finishDone: "Su tiempo ha terminado.",
};

function normalizePin(value) {
  const pin = String(value ?? "").trim().toUpperCase();
  return /^[A-Z0-9]{3,12}$/.test(pin) ? pin : null;
}

function cleanText(value, maxLength) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function generatePin(length = PIN_LENGTH) {
  const bytes = crypto.randomBytes(length);
  let pin = "";
  for (let index = 0; index < length; index += 1) {
    pin += PIN_ALPHABET[bytes[index] % PIN_ALPHABET.length];
  }
  return pin;
}

function signControlToken(pin, nonce) {
  const signature = crypto.createHmac("sha256", ROOM_SECRET).update(`${pin}:${nonce}`);
  return nonce + signature.digest("hex");
}

function isSignedControlToken(pin, token) {
  if (!/^[a-f0-9]{96}$/.test(token)) return false;
  const expected = signControlToken(pin, token.slice(0, 32));
  return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
}

function createRoom(controlToken, theme = "light") {
  return {
    controlToken,
    durationMs: DEFAULT_DURATION_MS,
    remainingMs: DEFAULT_DURATION_MS,
    isRunning: false,
    endsAt: null,
    message: "",
    isBlank: false,
    theme: theme === "dark" ? "dark" : "light",
    branding: { ...DEFAULT_BRANDING },
    revision: 0,
    updatedAt: 0,
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
  };
}

// Render pone la IP real en cf-connecting-ip; fuera de Render ese dato lo podría
// inventar cualquiera. x-forwarded-for nunca es de fiar: el visitante lo escribe.
function clientIp(request) {
  const proxied = process.env.RENDER ? request.headers["cf-connecting-ip"] : "";
  return String(proxied || request.socket?.remoteAddress || "unknown");
}

// Cuenta intentos por visitante en una ventana de tiempo. Los topes son holgados
// porque toda una capilla puede compartir la misma red.
function createLimiter(max, windowMs) {
  const entries = new Map();
  const current = (key) => {
    const entry = entries.get(key);
    return entry && entry.resetAt > Date.now() ? entry : null;
  };
  return {
    isBlocked: (key) => (current(key)?.count ?? 0) >= max,
    add(key) {
      const entry = current(key) || { count: 0, resetAt: Date.now() + windowMs };
      entry.count += 1;
      entries.set(key, entry);
    },
    cleanup() {
      for (const key of entries.keys()) if (!current(key)) entries.delete(key);
    },
  };
}

function restoreRoom(controlToken, saved) {
  const room = createRoom(controlToken, saved?.theme);
  room.branding = {
    churchName: DEFAULT_BRANDING.churchName,
    wardName: cleanText(saved?.branding?.wardName, 60),
    finishThanks: cleanText(saved?.branding?.finishThanks, 80) || DEFAULT_BRANDING.finishThanks,
    finishDone: cleanText(saved?.branding?.finishDone, 80) || DEFAULT_BRANDING.finishDone,
  };
  const updatedAt = Math.min(Date.now(), Number(saved?.updatedAt) || 0);
  // Un celular que despierta con el estado de otra reunión no debe revivirlo.
  if (Date.now() - updatedAt > SAVED_STATE_TTL_MS) return room;
  const durationMs = Number(saved?.durationMs);
  if (!(durationMs >= MIN_DURATION_MS && durationMs <= MAX_DURATION_MS)) return room;

  const now = Date.now();
  const clamp = (value) => Math.min(durationMs, Math.max(0, Number(value) || 0));
  room.updatedAt = updatedAt;
  room.durationMs = Math.round(durationMs);
  room.isRunning = saved.isRunning === true;
  room.remainingMs = clamp(room.isRunning ? saved.endsAt - now : saved.remainingMs);
  room.endsAt = room.isRunning ? now + room.remainingMs : null;
  room.message = cleanText(saved.message, 180);
  room.isBlank = saved.isBlank === true;
  return room;
}

function currentRemaining(room, now = Date.now()) {
  if (!room.isRunning || room.endsAt === null) {
    return room.remainingMs;
  }

  return Math.max(0, room.endsAt - now);
}

function serializeRoom(room, now = Date.now()) {
  return {
    durationMs: room.durationMs,
    remainingMs: currentRemaining(room, now),
    isRunning: room.isRunning,
    endsAt: room.endsAt,
    message: room.message,
    isBlank: room.isBlank,
    theme: room.theme === "dark" ? "dark" : "light",
    branding: room.branding,
    revision: room.revision,
    updatedAt: room.updatedAt,
    serverNow: now,
  };
}

function createTimerServer({ maxRooms = MAX_ROOMS } = {}) {
  const app = express();
  const httpServer = http.createServer(app);
  const io = new Server(httpServer, { maxHttpBufferSize: 10_000 });
  const rooms = new Map();
  const adminSessions = new Map();
  const adminLoginLimiter = createLimiter(5, 15 * 60 * 1000);
  const createLimit = createLimiter(30, 10 * 60 * 1000);
  const failedJoinLimit = createLimiter(300, 60 * 1000);
  const failedInviteLimit = createLimiter(20, 10 * 60 * 1000);
  // Una invitación vigente por sala: pin -> { code, controlToken, expiresAt }
  const invites = new Map();
  const WARMUP_HISTORY_LIMIT = 40;
  const warmupRecent = [];
  let warmupTotal = 0;
  let warmupLastAt = null;

  app.use(express.json({ limit: "10kb" }));

  function recordWarmup(request) {
    const at = Date.now();
    warmupTotal += 1;
    warmupLastAt = at;
    warmupRecent.unshift({
      at: new Date(at).toISOString(),
      ip: clientIp(request),
      ua: String(request.headers["user-agent"] || "").slice(0, 140),
    });
    if (warmupRecent.length > WARMUP_HISTORY_LIMIT) {
      warmupRecent.length = WARMUP_HISTORY_LIMIT;
    }
  }

  function requireAdmin(request, response, next) {
    if (!ADMIN_ENABLED) {
      response.status(404).json({ ok: false, error: "Admin no disponible." });
      return;
    }

    const header = request.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : null;
    const session = token ? adminSessions.get(token) : null;

    if (!session) {
      response.status(401).json({ ok: false, error: "No autorizado." });
      return;
    }

    if (session.expiresAt < Date.now()) {
      adminSessions.delete(token);
      response.status(401).json({ ok: false, error: "Sesión expirada." });
      return;
    }

    request.adminToken = token;
    next();
  }

  function listConnections() {
    const connections = [];
    const now = Date.now();

    for (const socket of io.sockets.sockets.values()) {
      connections.push({
        id: socket.id,
        address: socket.data.ip ?? null,
        ua: String(socket.handshake.headers["user-agent"] || "").slice(0, 200),
        pin: socket.data.pin ?? null,
        role: socket.data.role ?? null,
        connectedAt: socket.data.connectedAt ?? null,
        connectedForMs: now - (socket.data.connectedAt ?? now),
        rooms: [...(socket.rooms ?? [])].filter((name) => name !== socket.id),
      });
    }

    connections.sort((a, b) => (a.connectedAt ?? 0) - (b.connectedAt ?? 0));
    return connections;
  }

  function buildTowerSnapshot() {
    const now = Date.now();
    const connections = listConnections();
    const roomSummaries = [];

    for (const [pin, room] of rooms) {
      const socketsInRoom = connections.filter((item) => item.pin === pin);
      const controls = socketsInRoom.filter((item) => item.role === "control").length;
      const displays = socketsInRoom.filter((item) => item.role === "display").length;
      const socketCount = socketsInRoom.length;
      roomSummaries.push({
        pin,
        sockets: socketCount,
        controls,
        displays,
        inactive: socketCount === 0,
        durationMs: room.durationMs,
        remainingMs: currentRemaining(room, now),
        isRunning: room.isRunning,
        isBlank: room.isBlank,
        theme: room.theme,
        revision: room.revision,
        wardName: room.branding?.wardName || "",
        churchName: room.branding?.churchName || "",
        finishThanks: room.branding?.finishThanks || "",
        finishDone: room.branding?.finishDone || "",
        message: room.message || "",
        createdAt: room.createdAt ?? null,
        ageMs: room.createdAt ? now - room.createdAt : null,
      });
    }

    roomSummaries.sort(
      (a, b) =>
        Number(a.inactive) - Number(b.inactive) ||
        (b.sockets || 0) - (a.sockets || 0) ||
        String(a.pin).localeCompare(String(b.pin)),
    );

    const memory = process.memoryUsage();
    return {
      ok: true,
      generatedAt: new Date(now).toISOString(),
      server: {
        service: "pulpit-timer",
        env: process.env.NODE_ENV || "development",
        uptimeSec: Math.round(process.uptime()),
        memory: {
          rssMb: Math.round(memory.rss / 1024 / 1024),
          heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
        },
      },
      socket: {
        engineClients: io.engine?.clientsCount ?? connections.length,
        sockets: connections.length,
        roomsTracked: rooms.size,
        maxRooms,
        roomsInactive: roomSummaries.filter((room) => room.inactive).length,
        controls: connections.filter((item) => item.role === "control").length,
        displays: connections.filter((item) => item.role === "display").length,
        idle: connections.filter((item) => !item.pin).length,
      },
      rooms: roomSummaries,
      connections,
      warmup: {
        total: warmupTotal,
        lastAt: warmupLastAt ? new Date(warmupLastAt).toISOString() : null,
        recent: warmupRecent,
      },
    };
  }

  function destroyRoom(pin, reason = "El administrador cerró esta sala.") {
    const room = rooms.get(pin);
    if (!room) return { ok: false, removed: false, kicked: 0 };

    let kicked = 0;
    for (const socket of io.sockets.sockets.values()) {
      if (socket.data.pin !== pin) continue;
      socket.emit("server:kick", { reason, roomClosed: true });
      socket.leave(pin);
      socket.data.pin = null;
      socket.data.role = null;
      socket.data.controlToken = null;
      socket.disconnect(true);
      kicked += 1;
    }

    rooms.delete(pin);
    return { ok: true, removed: true, kicked, pin };
  }

  function occupiedPins() {
    return new Set([...io.sockets.sockets.values()].map((socket) => socket.data.pin));
  }

  // Deja espacio para una sala más. Nunca saca una sala con alguien conectado.
  function makeSpaceForRoom() {
    if (rooms.size < maxRooms) return true;
    const occupied = occupiedPins();
    const [oldest] = [...rooms]
      .filter(([pin]) => !occupied.has(pin))
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt);
    return oldest ? rooms.delete(oldest[0]) : false;
  }

  // Con el servidor a media capacidad, una misma red no puede seguir acaparando
  // salas. Por debajo de eso no estorba a nadie.
  function isHoardingRooms(ip) {
    const sockets = [...io.sockets.sockets.values()].filter((socket) => socket.data.pin);
    const count = (list) => new Set(list.map((socket) => socket.data.pin)).size;
    if (count(sockets) < maxRooms / 2) return false;
    return count(sockets.filter((socket) => socket.data.ip === ip)) >= MAX_ROOMS_PER_IP;
  }

  function allocatePin() {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const pin = generatePin();
      if (!rooms.has(pin)) return pin;
    }
    throw new Error("No se pudo crear un código único.");
  }

  app.get("/api/warmup", (request, response) => {
    recordWarmup(request);
    const port = Number(process.env.PORT) || request.socket?.localPort || 3000;
    const protocol = request.headers["x-forwarded-proto"] || request.protocol || "http";
    const hostHeader = request.headers.host || `localhost:${port}`;
    const lanOrigins = getLocalAddresses().map((ip) => `http://${ip}:${port}`);

    response.json({
      ok: true,
      service: "pulpit-timer",
      warmedAt: new Date().toISOString(),
      uptimeSec: Math.round(process.uptime()),
      origin: `${protocol}://${hostHeader}`,
      lanOrigins,
      warmupTotal,
    });
  });

  app.get("/admin", (_request, response) => {
    if (!ADMIN_ENABLED) {
      response.status(404).type("text/plain").send("Admin no disponible.");
      return;
    }
    response.sendFile(path.join(__dirname, "public", "admin.html"));
  });

  app.post("/api/admin/login", (request, response) => {
    if (!ADMIN_ENABLED) {
      response.status(404).json({ ok: false, error: "Admin no disponible." });
      return;
    }

    const ip = clientIp(request);
    if (adminLoginLimiter.isBlocked(ip)) {
      response.status(429).json({
        ok: false,
        error: "Demasiados intentos. Espera 15 minutos.",
      });
      return;
    }

    const user = String(request.body?.user ?? "").trim();
    const password = String(request.body?.password ?? "");

    if (user !== ADMIN_USER || password !== ADMIN_PASSWORD) {
      adminLoginLimiter.add(ip);
      response.status(401).json({ ok: false, error: "Credenciales inválidas." });
      return;
    }

    const token = crypto.randomBytes(32).toString("hex");
    adminSessions.set(token, { user, expiresAt: Date.now() + ADMIN_SESSION_TTL_MS });
    response.json({ ok: true, token });
  });

  app.post("/api/admin/logout", requireAdmin, (request, response) => {
    adminSessions.delete(request.adminToken);
    response.json({ ok: true });
  });

  app.get("/api/admin/connections", requireAdmin, (_request, response) => {
    response.json({ ok: true, connections: listConnections() });
  });

  app.get("/api/admin/tower", requireAdmin, (_request, response) => {
    response.json(buildTowerSnapshot());
  });

  app.post("/api/admin/kick", requireAdmin, (request, response) => {
    const socketId = String(request.body?.socketId ?? "");
    const socket = io.sockets.sockets.get(socketId);

    if (!socket) {
      response.status(404).json({ ok: false, error: "Conexión no encontrada." });
      return;
    }

    socket.emit("server:kick", { reason: "El administrador desconectó este dispositivo." });
    socket.disconnect(true);
    response.json({ ok: true });
  });

  app.post("/api/admin/rooms/delete", requireAdmin, (request, response) => {
    const pin = normalizePin(request.body?.pin);
    if (!pin || !rooms.has(pin)) {
      response.status(404).json({ ok: false, error: "Sala no encontrada." });
      return;
    }

    const result = destroyRoom(pin);
    response.json(result);
  });

  app.post("/api/admin/rooms/purge-inactive", requireAdmin, (_request, response) => {
    const removed = [];
    for (const [pin] of [...rooms.entries()]) {
      const occupied = [...io.sockets.sockets.values()].some((socket) => socket.data.pin === pin);
      if (occupied) continue;
      destroyRoom(pin, "Sala inactiva eliminada por el administrador.");
      removed.push(pin);
    }
    response.json({ ok: true, removed, count: removed.length });
  });

  app.get("/control.html", (_request, response) => {
    response.redirect(301, "/control");
  });

  app.get("/display.html", (_request, response) => {
    response.redirect(301, "/display");
  });

  // El ícono instalado en el púlpito guarda su sala: en iPhone la app del ícono
  // no comparte datos con Safari y sin esto pediría el código.
  app.get("/display.webmanifest", (request, response, next) => {
    const pin = normalizePin(request.query.pin);
    if (!pin) return next();
    response.set("Cache-Control", "no-store");
    response.type("application/manifest+json").send(
      JSON.stringify({ ...DISPLAY_MANIFEST, start_url: `/display?sala=${pin}` }),
    );
  });

  if (!ADMIN_ENABLED) {
    app.get("/admin.html", (_request, response) => {
      response.status(404).type("text/plain").send("Admin no disponible.");
    });
  }

  app.use(
    express.static(path.join(__dirname, "public"), {
      setHeaders: (response, filePath) => {
        if (filePath.endsWith(".css") || filePath.endsWith(".js")) {
          response.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        }
        if (path.basename(filePath) === "sw.js") {
          response.setHeader("Service-Worker-Allowed", "/");
          response.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        }
        if (filePath.endsWith(".webmanifest")) {
          response.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
          response.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        }
      },
    }),
  );

  app.get("/", (_request, response) => {
    response.sendFile(path.join(__dirname, "public", "index.html"));
  });

  app.get("/control", (_request, response) => {
    response.sendFile(path.join(__dirname, "public", "control.html"));
  });

  app.get("/display", (_request, response) => {
    response.sendFile(path.join(__dirname, "public", "display.html"));
  });

  function broadcast(pin) {
    const room = rooms.get(pin);
    if (!room) return;
    io.to(pin).emit("timer:state", serializeRoom(room));
  }

  function requireControl(socket) {
    if (!socket.data.pin) {
      socket.emit("room:error", "Primero debes entrar a una sala.");
      return false;
    }
    if (socket.data.role !== "control") {
      socket.emit("room:error", "Solo el celular de control puede hacer esto.");
      return false;
    }
    if (!rooms.has(socket.data.pin)) {
      socket.emit("room:error", "La sala ya no existe. Crea una nueva.");
      return false;
    }
    return true;
  }

  function updateRoom(socket, updater) {
    if (!requireControl(socket)) return;

    const pin = socket.data.pin;
    const room = rooms.get(pin);
    updater(room);
    room.revision += 1;
    room.updatedAt = Date.now();
    broadcast(pin);
  }

  function leaveCurrentRoom(socket) {
    const pin = socket.data.pin;
    if (!pin) return;
    const room = rooms.get(pin);
    if (room) room.lastUsedAt = Date.now();
    socket.leave(pin);
    socket.data.pin = null;
    socket.data.role = null;
    socket.data.controlToken = null;
  }

  io.on("connection", (socket) => {
    socket.data.connectedAt = Date.now();
    socket.data.ip = clientIp(socket.request);

    // Todo lo que llega del cliente pasa por aquí: un mensaje mal formado
    // se registra y se ignora, en vez de tumbar el proceso para todas las salas.
    function on(event, handler) {
      socket.on(event, (...args) => {
        const acknowledge = typeof args.at(-1) === "function" ? args.pop() : () => {};
        try {
          handler(args[0], acknowledge);
        } catch (error) {
          console.error(`Mensaje "${event}" ignorado:`, error.message);
        }
      });
    }

    on("room:create", (payload, acknowledge) => {
      const theme = payload?.theme === "dark" ? "dark" : "light";

      if (createLimit.isBlocked(socket.data.ip)) {
        acknowledge({ ok: false, error: "Se crearon muchas salas seguidas. Espera unos minutos." });
        return;
      }

      try {
        leaveCurrentRoom(socket);
        if (isHoardingRooms(socket.data.ip) || !makeSpaceForRoom()) {
          acknowledge({ ok: false, error: "Todas las salas están ocupadas. Intenta más tarde." });
          return;
        }
        createLimit.add(socket.data.ip);
        const pin = allocatePin();
        const controlToken = signControlToken(pin, crypto.randomBytes(16).toString("hex"));
        rooms.set(pin, createRoom(controlToken, theme));
        socket.data.pin = pin;
        socket.data.role = "control";
        socket.data.controlToken = controlToken;
        socket.join(pin);
        acknowledge({
          ok: true,
          pin,
          controlToken,
          role: "control",
          state: serializeRoom(rooms.get(pin)),
        });
      } catch {
        acknowledge({ ok: false, error: "No se pudo crear la sala. Intenta de nuevo." });
      }
    });

    on("room:join", (payload, acknowledge) => {
      const raw =
        typeof payload === "string" || typeof payload === "number"
          ? { pin: payload, role: "display" }
          : payload || {};
      const pin = normalizePin(raw.pin);
      const role = raw.role === "control" ? "control" : "display";
      const controlToken = String(raw.controlToken ?? "");

      if (!pin) {
        acknowledge({
          ok: false,
          error: "Usa un código de 3 a 12 letras o números.",
        });
        return;
      }

      // El servidor guarda las salas en memoria. Si se reinició, el control
      // la recrea con su llave firmada y el último estado que recibió.
      const ownsPin = role === "control" && isSignedControlToken(pin, controlToken);

      // Frena a quien prueba códigos al azar, nunca al dueño de la sala.
      // La primera sala que pide cada conexión siempre se atiende: un púlpito
      // legítimo pide una sola, aunque otro en su red esté probando códigos.
      const isFirstPin = (socket.data.firstPin ??= pin) === pin;
      if (!ownsPin && !isFirstPin && failedJoinLimit.isBlocked(socket.data.ip)) {
        acknowledge({ ok: false, error: "Demasiados intentos. Espera un minuto." });
        return;
      }

      if (!rooms.has(pin) && ownsPin) {
        if (isHoardingRooms(socket.data.ip) || !makeSpaceForRoom()) {
          acknowledge({ ok: false, error: "Todas las salas están ocupadas. Intenta más tarde." });
          return;
        }
        rooms.set(pin, restoreRoom(controlToken, raw.state));
      }

      // Con dos controles, tras un reinicio pudo entrar primero el que no tenía el
      // discurso en curso: vale el estado con el cambio más reciente.
      const known = rooms.get(pin);
      if (ownsPin && known?.controlToken === controlToken) {
        const saved = restoreRoom(controlToken, raw.state);
        if (saved.updatedAt > known.updatedAt) {
          const { createdAt, lastUsedAt, revision } = known;
          Object.assign(known, saved, { createdAt, lastUsedAt, revision: revision + 1 });
          broadcast(pin);
        }
      }

      if (!rooms.has(pin)) {
        // Un púlpito que espera repite el mismo código: cuenta una sola vez.
        if (!isFirstPin || !socket.data.firstPinFailed) failedJoinLimit.add(socket.data.ip);
        if (isFirstPin) socket.data.firstPinFailed = true;
        acknowledge({
          ok: false,
          notFound: true,
          error:
            role === "display"
              ? "No hay sala con ese código. Revisa el mensaje o pide el código otra vez."
              : "Sala no encontrada. Crea una sala nueva desde el inicio.",
        });
        return;
      }

      const room = rooms.get(pin);

      if (role === "control") {
        if (!controlToken || controlToken !== room.controlToken) {
          acknowledge({
            ok: false,
            error:
              "Este código solo abre la pantalla. Para controlar, pide una invitación desde el otro control.",
          });
          return;
        }
      }

      leaveCurrentRoom(socket);
      socket.data.pin = pin;
      socket.data.role = role;
      socket.data.controlToken = role === "control" ? controlToken : null;
      socket.join(pin);
      acknowledge({
        ok: true,
        pin,
        role,
        controlToken: role === "control" ? controlToken : undefined,
        state: serializeRoom(room),
      });
    });

    on("control:invite", (_payload, acknowledge) => {
      if (!requireControl(socket)) {
        acknowledge({ ok: false, error: "Vuelve a entrar a la sala para invitar." });
        return;
      }
      const { pin, controlToken } = socket.data;
      let invite = invites.get(pin);
      if (invite?.controlToken !== controlToken || invite.expiresAt <= Date.now()) {
        invite = {
          code: generatePin(INVITE_LENGTH),
          controlToken,
          expiresAt: Date.now() + INVITE_TTL_MS,
        };
        invites.set(pin, invite);
      }
      acknowledge({ ok: true, code: invite.code, expiresInMs: invite.expiresAt - Date.now() });
    });

    // Entrega la llave de control a cambio de la invitación, una sola vez.
    on("control:accept", (payload, acknowledge) => {
      // Con la red bloqueada, cada conexión conserva unos pocos intentos: así
      // quien prueba códigos no deja por fuera al invitado del mismo wifi.
      const failures = socket.data.failedInvites || 0;
      if (failures >= 5 && failedInviteLimit.isBlocked(socket.data.ip)) {
        acknowledge({ ok: false, error: "Demasiados intentos. Espera 10 minutos." });
        return;
      }
      const code = normalizePin(payload?.code);
      const [pin, invite] = [...invites].find(([, item]) => item.code === code) || [];
      if (
        !invite ||
        invite.expiresAt <= Date.now() ||
        rooms.get(pin)?.controlToken !== invite.controlToken
      ) {
        socket.data.failedInvites = failures + 1;
        failedInviteLimit.add(socket.data.ip);
        acknowledge({
          ok: false,
          error: "Esa invitación no sirve o ya venció. Pide una nueva desde el otro control.",
        });
        return;
      }
      invites.delete(pin);
      io.to(pin).emit("control:invite-used");
      acknowledge({ ok: true, pin, controlToken: invite.controlToken });
    });

    on("room:leave", (_payload, acknowledge) => {
      leaveCurrentRoom(socket);
      acknowledge({ ok: true });
    });

    on("timer:set", (durationMs) => {
      const parsedDuration = Number(durationMs);
      if (
        !Number.isFinite(parsedDuration) ||
        parsedDuration < MIN_DURATION_MS ||
        parsedDuration > MAX_DURATION_MS
      ) {
        socket.emit("room:error", "El tiempo debe estar entre 1 segundo y 24 horas.");
        return;
      }

      updateRoom(socket, (room) => {
        room.durationMs = Math.round(parsedDuration);
        room.remainingMs = room.durationMs;
        room.isRunning = false;
        room.endsAt = null;
      });
    });

    on("timer:adjust", (deltaMs) => {
      const delta = Number(deltaMs);
      if (!Number.isFinite(delta)) return;
      if (!requireControl(socket)) return;

      const room = rooms.get(socket.data.pin);
      const remaining = currentRemaining(room);
      const durationMs = Math.round(room.durationMs + delta);
      // Si ya terminó, se ajusta la duración para el siguiente discurso.
      const remainingMs = remaining > 0 ? Math.round(remaining + delta) : durationMs;

      if (
        durationMs < MIN_DURATION_MS ||
        durationMs > MAX_DURATION_MS ||
        remainingMs < MIN_DURATION_MS
      ) {
        socket.emit("room:error", "No queda suficiente tiempo para quitar un minuto.");
        socket.emit("timer:state", serializeRoom(room));
        return;
      }

      updateRoom(socket, () => {
        room.durationMs = durationMs;
        room.remainingMs = remainingMs;
        if (room.isRunning) room.endsAt = Date.now() + remainingMs;
      });
    });

    on("timer:start", () => {
      updateRoom(socket, (room) => {
        const remaining = currentRemaining(room);
        if (remaining <= 0) {
          room.remainingMs = room.durationMs;
        } else {
          room.remainingMs = remaining;
        }
        room.endsAt = Date.now() + room.remainingMs;
        room.isRunning = true;
      });
    });

    on("timer:pause", () => {
      updateRoom(socket, (room) => {
        room.remainingMs = currentRemaining(room);
        room.isRunning = false;
        room.endsAt = null;
      });
    });

    on("timer:reset", () => {
      updateRoom(socket, (room) => {
        room.remainingMs = room.durationMs;
        room.isRunning = false;
        room.endsAt = null;
      });
    });

    on("timer:message", (value) => {
      const message = String(value ?? "")
        .replace(/\s+/g, " ")
        .trim();

      if (message.length > 180) {
        socket.emit("room:error", "El mensaje no puede superar 180 caracteres.");
        return;
      }

      updateRoom(socket, (room) => {
        room.message = message;
      });
    });

    on("display:blank", (value) => {
      updateRoom(socket, (room) => {
        room.isBlank = Boolean(value);
      });
    });

    on("branding:update", (payload) => {
      const wardName = cleanText(payload?.wardName, 60);
      const finishThanks = cleanText(payload?.finishThanks, 80);
      const finishDone = cleanText(payload?.finishDone, 80);

      if (!wardName || !finishThanks || !finishDone) {
        socket.emit("room:error", "Completa el nombre de la unidad y los mensajes finales.");
        return;
      }

      updateRoom(socket, (room) => {
        room.branding = {
          churchName: DEFAULT_BRANDING.churchName,
          wardName,
          finishThanks,
          finishDone,
        };
      });
    });

    on("theme:update", (value) => {
      const theme = value === "dark" ? "dark" : "light";
      updateRoom(socket, (room) => {
        room.theme = theme;
      });
    });

    socket.on("disconnect", () => {
      leaveCurrentRoom(socket);
    });
  });

  const completionInterval = setInterval(() => {
    const now = Date.now();
    for (const [pin, room] of rooms) {
      if (room.isRunning && currentRemaining(room, now) === 0) {
        room.remainingMs = 0;
        room.isRunning = false;
        room.endsAt = null;
        room.revision += 1;
        io.to(pin).emit("timer:state", serializeRoom(room, now));
      }
    }
  }, 250);
  completionInterval.unref();

  const sessionCleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [token, session] of adminSessions) {
      if (session.expiresAt < now) adminSessions.delete(token);
    }
    for (const limiter of [
      adminLoginLimiter,
      createLimit,
      failedJoinLimit,
      failedInviteLimit,
    ]) {
      limiter.cleanup();
    }
    for (const [pin, invite] of invites) if (invite.expiresAt <= now) invites.delete(pin);

    const occupied = occupiedPins();
    for (const [pin, room] of rooms) {
      if (!occupied.has(pin) && now - room.lastUsedAt > EMPTY_ROOM_TTL_MS) rooms.delete(pin);
    }
  }, 60_000);
  sessionCleanupInterval.unref();

  httpServer.on("close", () => {
    clearInterval(completionInterval);
    clearInterval(sessionCleanupInterval);
  });

  return { app, httpServer, io, rooms, adminEnabled: ADMIN_ENABLED };
}

function getLocalAddresses() {
  const addresses = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const network of interfaces ?? []) {
      if (network.family === "IPv4" && !network.internal) {
        addresses.push(network.address);
      }
    }
  }
  return addresses;
}

function printStartupBanner(port, addresses) {
  const cyan = "\x1b[36m";
  const dim = "\x1b[2m";
  const bold = "\x1b[1m";
  const green = "\x1b[32m";
  const yellow = "\x1b[33m";
  const red = "\x1b[31m";
  const reset = "\x1b[0m";

  console.log("");
  console.log(
    `${cyan}${bold}` +
      [
        "     ██╗ ██████╗ ██╗  ██╗███╗   ██╗ ██████╗",
        "     ██║██╔═══██╗██║  ██║████╗  ██║██╔═══██╗",
        "     ██║██║   ██║███████║██╔██╗ ██║██║   ██║",
        "██   ██║██║▄▄ ██║██╔══██║██║╚██╗██║██║▄▄ ██║",
        "╚█████╔╝╚██████╔╝██║  ██║██║ ╚████║╚██████╔╝",
        " ╚════╝  ╚══▀▀═╝ ╚═╝  ╚═╝╚═╝  ╚═══╝ ╚══▀▀═╝",
      ].join("\n") +
      reset
  );
  console.log(`${bold}  PULPIT TIMER${reset}${dim}  ·  Developer: JohnQ${reset}`);
  console.log(`${dim}  ────────────────────────────────────────${reset}`);
  if (IS_PRODUCTION && !process.env.ROOM_SECRET) {
    console.log(`${yellow}  Sin ROOM_SECRET: las salas se pierden si el servidor se reinicia.${reset}`);
  }
  if (!ADMIN_ENABLED) {
    console.log(`${yellow}  Admin deshabilitado (define ADMIN_USER y ADMIN_PASSWORD).${reset}`);
  }
  console.log("");

  console.log(`${green}${bold}Local${reset}`);
  console.log(`${dim}  Inicio:${reset}  http://localhost:${port}/`);
  console.log(`${dim}  Control:${reset} http://localhost:${port}/control`);
  console.log(`${dim}  Pantalla:${reset} http://localhost:${port}/display`);

  if (addresses.length === 0) {
    console.log(`${dim}${red}Red Wi-Fi: (sin IP local detectada)${reset}`);
    console.log("");
    return;
  }

  for (const address of addresses) {
    console.log("");
    console.log(`${cyan}${bold}Red Wi-Fi${reset} ${dim}(${address})${reset}`);
    console.log(`${dim}  Inicio:${reset}  http://${address}:${port}/`);
    console.log(`${dim}  Control:${reset} http://${address}:${port}/control`);
    console.log(`${dim}  Pantalla:${reset} http://${address}:${port}/display`);
  }

  console.log("");
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const { httpServer } = createTimerServer();

  httpServer.listen(port, "0.0.0.0", () => {
    printStartupBanner(port, getLocalAddresses());
  });
}

module.exports = {
  createTimerServer,
  currentRemaining,
  normalizePin,
  serializeRoom,
  generatePin,
};
