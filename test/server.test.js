const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { io: createClient } = require("socket.io-client");

// Credenciales al azar para cada corrida; se definen antes de cargar el servidor.
process.env.ADMIN_USER = "prueba";
process.env.ADMIN_PASSWORD = crypto.randomBytes(12).toString("hex");
const { createTimerServer, normalizePin } = require("../server");

let server;
let baseUrl;
const clients = [];

function connectClient(url = baseUrl) {
  return new Promise((resolve, reject) => {
    const client = createClient(url, {
      forceNew: true,
      transports: ["websocket"],
    });
    clients.push(client);
    client.once("connect", () => resolve(client));
    client.once("connect_error", reject);
  });
}

function createRoom(client) {
  return new Promise((resolve) => client.emit("room:create", resolve));
}

function joinRoom(client, payload) {
  return new Promise((resolve) => client.emit("room:join", payload, resolve));
}

function nextState(client, predicate = () => true, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      client.off("timer:state", listener);
      reject(new Error("No se recibió el estado esperado."));
    }, timeoutMs);

    function listener(state) {
      if (!predicate(state)) return;
      clearTimeout(timeout);
      client.off("timer:state", listener);
      resolve(state);
    }

    client.on("timer:state", listener);
  });
}

before(async () => {
  server = createTimerServer();
  await new Promise((resolve) => server.httpServer.listen(0, "127.0.0.1", resolve));
  const address = server.httpServer.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  for (const client of clients) {
    client.disconnect();
  }
  await new Promise((resolve) => server.io.close(resolve));
  server.httpServer.close();
});

test("normaliza y valida los PIN", () => {
  assert.equal(normalizePin(" sala7 "), "SALA7");
  assert.equal(normalizePin("ab"), null);
  assert.equal(normalizePin("sala-7"), null);
});

test("crea la sala con tema oscuro y lo sincroniza al display", async () => {
  const control = await connectClient();
  const display = await connectClient();

  const created = await new Promise((resolve) =>
    control.emit("room:create", { theme: "dark" }, resolve),
  );
  assert.equal(created.ok, true);
  assert.equal(created.state.theme, "dark");

  const displayJoin = await joinRoom(display, {
    pin: created.pin,
    role: "display",
  });
  assert.equal(displayJoin.ok, true);
  assert.equal(displayJoin.state.theme, "dark");

  const lightState = nextState(display, (state) => state.theme === "light");
  control.emit("theme:update", "light");
  assert.equal((await lightState).theme, "light");

  control.disconnect();
  display.disconnect();
});

test("sincroniza configuración, inicio, pausa, reinicio y reconexión", async () => {
  const control = await connectClient();
  const display = await connectClient();

  const created = await createRoom(control);
  assert.equal(created.ok, true);
  assert.match(created.pin, /^[A-Z0-9]{6}$/);
  assert.ok(created.controlToken);

  const displayJoin = await joinRoom(display, {
    pin: created.pin,
    role: "display",
  });
  assert.equal(displayJoin.ok, true);
  assert.equal(displayJoin.state.durationMs, 480_000);

  const stranger = await connectClient();
  const strangerJoin = await joinRoom(stranger, {
    pin: created.pin,
    role: "control",
  });
  assert.equal(strangerJoin.ok, false);

  const messageOnDisplay = nextState(
    display,
    (state) => state.message === "Por favor, concluya su discurso.",
  );
  control.emit("timer:message", "  Por favor,   concluya su discurso.  ");
  const displayMessage = await messageOnDisplay;
  assert.equal(displayMessage.message, "Por favor, concluya su discurso.");

  const blankOnDisplay = nextState(display, (state) => state.isBlank);
  control.emit("display:blank", true);
  assert.equal((await blankOnDisplay).isBlank, true);

  const brandingOnDisplay = nextState(
    display,
    (state) => state.branding?.wardName === "Barrio Sabaneta Centro",
  );
  control.emit("branding:update", {
    wardName: "Barrio Sabaneta Centro",
    finishThanks: "Agradecemos su participación.",
    finishDone: "Su tiempo ha concluido.",
  });
  const branded = await brandingOnDisplay;
  assert.equal(branded.branding.wardName, "Barrio Sabaneta Centro");
  assert.match(branded.branding.churchName, /Santos de los Últimos Días/);

  const visibleOnDisplay = nextState(display, (state) => !state.isBlank);
  control.emit("display:blank", false);
  await visibleOnDisplay;

  const configuredOnControl = nextState(control, (state) => state.durationMs === 3_000);
  const configuredOnDisplay = nextState(display, (state) => state.durationMs === 3_000);
  control.emit("timer:set", 3_000);
  const [controlConfigured, displayConfigured] = await Promise.all([
    configuredOnControl,
    configuredOnDisplay,
  ]);
  assert.equal(controlConfigured.remainingMs, 3_000);
  assert.deepEqual(controlConfigured, displayConfigured);

  const startedOnControl = nextState(control, (state) => state.isRunning);
  const startedOnDisplay = nextState(display, (state) => state.isRunning);
  control.emit("timer:start");
  const [controlStarted, displayStarted] = await Promise.all([startedOnControl, startedOnDisplay]);
  assert.equal(controlStarted.isRunning, true);
  assert.ok(controlStarted.endsAt > controlStarted.serverNow);
  assert.equal(controlStarted.revision, displayStarted.revision);

  await new Promise((resolve) => setTimeout(resolve, 120));
  const pausedOnControl = nextState(control, (state) => !state.isRunning);
  const pausedOnDisplay = nextState(display, (state) => !state.isRunning);
  control.emit("timer:pause");
  const [controlPaused, displayPaused] = await Promise.all([pausedOnControl, pausedOnDisplay]);
  assert.ok(controlPaused.remainingMs < 3_000);
  assert.ok(controlPaused.remainingMs > 2_500);
  assert.equal(controlPaused.revision, displayPaused.revision);

  const resetOnDisplay = nextState(display, (state) => state.remainingMs === 3_000);
  control.emit("timer:reset");
  const displayReset = await resetOnDisplay;
  assert.equal(displayReset.isRunning, false);

  display.disconnect();
  const reconnectedDisplay = await connectClient();
  const rejoined = await joinRoom(reconnectedDisplay, {
    pin: created.pin,
    role: "display",
  });
  assert.equal(rejoined.state.remainingMs, 3_000);
  assert.equal(rejoined.state.isRunning, false);
  assert.equal(rejoined.state.message, "Por favor, concluya su discurso.");
});

test("rechaza display sin sala y control sin token", async () => {
  const display = await connectClient();
  const missing = await joinRoom(display, { pin: "ABCDEF", role: "display" });
  assert.equal(missing.ok, false);

  const control = await connectClient();
  const created = await createRoom(control);
  const hijack = await connectClient();
  const denied = await joinRoom(hijack, {
    pin: created.pin,
    role: "control",
    controlToken: "token-falso",
  });
  assert.equal(denied.ok, false);

  const displayOnly = await connectClient();
  const displayOk = await joinRoom(displayOnly, {
    pin: created.pin,
    role: "display",
  });
  assert.equal(displayOk.ok, true);
  const error = await new Promise((resolve) => {
    displayOnly.once("room:error", resolve);
    displayOnly.emit("timer:start");
  });
  assert.match(error, /control/i);
});

test("marca el temporizador como terminado al llegar a cero", async () => {
  const control = await connectClient();
  const created = await createRoom(control);
  assert.equal(created.ok, true);

  const configured = nextState(control, (state) => state.durationMs === 1_000);
  control.emit("timer:set", 1_000);
  await configured;

  const completed = nextState(
    control,
    (state) => !state.isRunning && state.remainingMs === 0,
    2_500,
  );
  control.emit("timer:start");
  const finalState = await completed;
  assert.equal(finalState.endsAt, null);
});

test("responde el endpoint de warmup", async () => {
  const response = await fetch(`${baseUrl}/api/warmup`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "pulpit-timer");
  assert.equal(typeof body.warmedAt, "string");
  assert.ok(body.uptimeSec >= 0);
  assert.ok(Array.isArray(body.lanOrigins));
  assert.ok(body.warmupTotal >= 1);
});

test("torre de control admin requiere autenticación y reporta sockets", async () => {
  const denied = await fetch(`${baseUrl}/api/admin/tower`);
  assert.equal(denied.status, 401);

  const login = await fetch(`${baseUrl}/api/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user: process.env.ADMIN_USER, password: process.env.ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  assert.ok(token);

  const control = await connectClient();
  const created = await createRoom(control);
  assert.equal(created.ok, true);

  await fetch(`${baseUrl}/api/warmup`);

  const tower = await fetch(`${baseUrl}/api/admin/tower`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(tower.status, 200);
  const body = await tower.json();
  assert.equal(body.ok, true);
  assert.ok(body.socket.sockets >= 1);
  assert.ok(body.rooms.some((room) => room.pin === created.pin));
  assert.ok(body.warmup);
  assert.ok(body.warmup.total >= 1);
  assert.ok(Array.isArray(body.warmup.recent));
  assert.ok(body.warmup.recent.length >= 1);
  assert.ok(body.warmup.lastAt);

  control.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 50));

  const towerAfterLeave = await fetch(`${baseUrl}/api/admin/tower`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const afterLeave = await towerAfterLeave.json();
  const idleRoom = afterLeave.rooms.find((room) => room.pin === created.pin);
  assert.ok(idleRoom);
  assert.equal(idleRoom.inactive, true);

  const purge = await fetch(`${baseUrl}/api/admin/rooms/purge-inactive`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(purge.status, 200);
  const purged = await purge.json();
  assert.ok(purged.removed.includes(created.pin));

  const towerClean = await fetch(`${baseUrl}/api/admin/tower`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const clean = await towerClean.json();
  assert.equal(
    clean.rooms.some((room) => room.pin === created.pin),
    false,
  );
});

test("sumar o quitar un minuto no detiene ni reinicia el discurso en curso", async () => {
  const control = await connectClient();
  await createRoom(control);
  control.emit("timer:start");
  await nextState(control, (state) => state.isRunning);

  control.emit("timer:adjust", 60_000);
  const added = await nextState(control, (state) => state.durationMs === 540_000);
  assert.equal(added.isRunning, true);
  assert.ok(added.remainingMs > 535_000 && added.remainingMs <= 540_000);

  control.emit("timer:adjust", -60_000);
  const removed = await nextState(control, (state) => state.durationMs === 480_000);
  assert.equal(removed.isRunning, true);
  assert.ok(removed.remainingMs > 475_000 && removed.remainingMs <= 480_000);

  control.emit("timer:set", 30_000);
  await nextState(control, (state) => state.durationMs === 30_000);
  const rejected = new Promise((resolve) => control.once("room:error", resolve));
  control.emit("timer:adjust", -60_000);
  assert.match(await rejected, /suficiente tiempo/);
});

test("un mensaje mal formado no tumba el servidor", async () => {
  const client = await connectClient();
  await createRoom(client);
  client.emit("room:join", { pin: "ABC" }, "no-es-funcion");
  client.emit("room:join", null);
  client.emit("branding:update", null);
  client.emit("timer:message", { toString: 1 });
  client.emit("room:create", null, null);
  assert.equal((await createRoom(client)).ok, true);
});

test("el control recrea su sala con el estado previo si el servidor se reinició", async () => {
  const control = await connectClient();
  const created = await createRoom(control);
  control.emit("branding:update", { wardName: "Barrio", finishThanks: "a", finishDone: "b" });
  control.emit("timer:start");
  const state = await nextState(control, (next) => next.isRunning);

  server.rooms.delete(created.pin);
  const display = await connectClient();
  assert.equal((await joinRoom(display, { pin: created.pin, role: "display" })).ok, false);

  const payload = { pin: created.pin, role: "control", controlToken: created.controlToken, state };
  // Ni una llave inventada ni la llave válida de otra sala pueden quedarse con esta.
  const other = await createRoom(await connectClient());
  for (const forged of ["f".repeat(32), "f".repeat(96), other.controlToken]) {
    assert.equal((await joinRoom(display, { ...payload, controlToken: forged })).ok, false);
    assert.equal(server.rooms.has(created.pin), false);
  }
  const restored = await joinRoom(control, payload);
  assert.equal(restored.ok, true);
  assert.equal(restored.state.isRunning, true);
  assert.equal(restored.state.branding.wardName, "Barrio");
  assert.ok(Math.abs(restored.state.endsAt - state.endsAt) < 50);
  assert.equal((await joinRoom(display, { pin: created.pin, role: "display" })).ok, true);
  assert.equal((await joinRoom(display, { ...payload, controlToken: "f".repeat(32) })).ok, false);
});

test("respeta el máximo de salas sin cerrar las que están en uso", async (t) => {
  const small = createTimerServer({ maxRooms: 2 });
  await new Promise((resolve) => small.httpServer.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${small.httpServer.address().port}`;
  t.after(() => small.io.close());
  const [first, second, third, fourth] = await Promise.all(
    Array.from({ length: 4 }, () => connectClient(url)),
  );

  const inUse = await createRoom(first);
  const empty = await createRoom(second);
  await new Promise((resolve) => second.emit("room:leave", null, resolve));

  const replacement = await createRoom(third);
  assert.equal(replacement.ok, true);
  assert.deepEqual([...small.rooms.keys()], [inUse.pin, replacement.pin]);
  assert.equal(small.rooms.has(empty.pin), false);
  assert.equal((await createRoom(fourth)).ok, false);
});

test("frena los intentos de clave aunque se falsee la IP, y la creación masiva de salas", async (t) => {
  const guarded = createTimerServer();
  await new Promise((resolve) => guarded.httpServer.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${guarded.httpServer.address().port}`;
  t.after(() => guarded.io.close());

  const statuses = [];
  for (let index = 0; index < 7; index += 1) {
    const response = await fetch(`${url}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": `9.9.9.${index}` },
      body: JSON.stringify({ user: process.env.ADMIN_USER, password: "no-es" }),
    });
    statuses.push(response.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429, 429]);

  const client = await connectClient(url);
  let created = 0;
  for (let index = 0; index < 40; index += 1) {
    if ((await createRoom(client)).ok) created += 1;
  }
  assert.equal(created, 30);
});

test("el ícono del púlpito guarda su sala y la pantalla distingue una sala sin abrir", async () => {
  const start = async (query) =>
    (await (await fetch(`${baseUrl}/display.webmanifest${query}`)).json()).start_url;
  assert.equal(await start("?pin=abc234"), "/display?sala=ABC234");
  assert.equal(await start("?pin=<x>"), "/display");
  assert.equal(await start(""), "/display");

  const display = await connectClient();
  const result = await new Promise((resolve) =>
    display.emit("room:join", { pin: "ZZZ999", role: "display" }, resolve),
  );
  assert.equal(result.notFound, true);
});

test("una invitación une un segundo control una sola vez y no la usa el púlpito", async () => {
  const [owner, second, display] = await Promise.all([connectClient(), connectClient(), connectClient()]);
  const ask = (client, event, payload = null) =>
    new Promise((resolve) => client.emit(event, payload, resolve));

  const room = await createRoom(owner);
  await ask(display, "room:join", { pin: room.pin, role: "display" });
  assert.equal((await ask(display, "control:invite")).ok, false);
  assert.equal((await ask(second, "control:invite")).ok, false);

  const invite = await ask(owner, "control:invite");
  assert.equal((await ask(owner, "control:invite")).code, invite.code);
  assert.match(invite.code, /^[A-Z0-9]{8}$/);

  const accepted = await ask(second, "control:accept", { code: invite.code.toLowerCase() });
  assert.equal(accepted.pin, room.pin);
  assert.equal((await ask(second, "control:accept", { code: invite.code })).ok, false);

  const joined = await ask(second, "room:join", { ...accepted, role: "control" });
  assert.equal(joined.ok, true);
  second.emit("timer:start");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(server.rooms.get(room.pin).isRunning, true);

  for (const code of [undefined, null, {}, "", "ZZZZZZZZ"]) {
    assert.equal((await ask(second, "control:accept", { code })).ok, false);
  }
});

test("al reabrir una sala borrada recupera el tema y los textos guardados en el control", async () => {
  const owner = await connectClient();
  const room = await createRoom(owner);
  await new Promise((resolve) => owner.emit("room:leave", null, resolve));
  server.rooms.delete(room.pin);
  const result = await new Promise((resolve) =>
    owner.emit(
      "room:join",
      {
        pin: room.pin,
        role: "control",
        controlToken: room.controlToken,
        state: { theme: "dark", branding: { wardName: "Barrio Uno", finishThanks: "Gracias." } },
      },
      resolve,
    ),
  );
  assert.equal(result.state.theme, "dark");
  assert.equal(result.state.branding.wardName, "Barrio Uno");
  assert.equal(result.state.branding.finishThanks, "Gracias.");
  assert.equal(result.state.durationMs, 480_000);
});

test("tras un reinicio gana el discurso en curso aunque otro control entre primero", async () => {
  const [first, second] = await Promise.all([connectClient(), connectClient()]);
  const { pin, controlToken } = await createRoom(first);
  const join = (client, state) =>
    new Promise((resolve) =>
      client.emit("room:join", { pin, role: "control", controlToken, state }, resolve),
    );
  first.emit("timer:set", 600_000);
  first.emit("timer:start");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const live = (await join(first)).state;
  assert.equal(live.isRunning, true);

  server.rooms.delete(pin);
  assert.equal((await join(second, { theme: "light" })).state.isRunning, false);
  const recovered = (await join(first, live)).state;
  assert.equal(recovered.isRunning, true);
  assert.equal(recovered.durationMs, 600_000);

  // Un estado más viejo que el de la sala, o de otra reunión, no la pisa.
  second.emit("timer:pause");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await join(first, live)).state.isRunning, false);
  server.rooms.delete(pin);
  const lastWeek = { ...live, updatedAt: live.updatedAt - 7 * 24 * 60 * 60 * 1000 };
  const reopened = (await join(first, lastWeek)).state;
  assert.equal(reopened.isRunning, false);
  assert.equal(reopened.durationMs, 480_000);
});

test("quien prueba códigos no bloquea al púlpito ni al invitado de su misma red", async (t) => {
  const guarded = createTimerServer();
  await new Promise((resolve) => guarded.httpServer.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${guarded.httpServer.address().port}`;
  t.after(() => guarded.io.close());
  const [owner, attacker, waiting] = await Promise.all([1, 2, 3].map(() => connectClient(url)));
  const ask = (client, event, payload = null) =>
    new Promise((resolve) => client.emit(event, payload, resolve));

  const room = await createRoom(owner);
  const { code } = await ask(owner, "control:invite");
  await ask(waiting, "room:join", { pin: "ZZZ888" });
  for (let index = 0; index < 320; index += 1) {
    await ask(attacker, "room:join", { pin: `ZZZ${index}` });
    if (index < 30) await ask(attacker, "control:accept", { code: "ZZZZZZZZ" });
  }
  // El atacante queda frenado aunque acierte.
  assert.equal((await ask(attacker, "room:join", { pin: room.pin })).ok, false);
  assert.equal((await ask(attacker, "control:accept", { code })).ok, false);

  const guest = await connectClient(url);
  assert.equal((await ask(guest, "room:join", { pin: room.pin })).ok, true);
  assert.equal((await ask(guest, "control:accept", { code })).ok, true);
  assert.equal((await ask(waiting, "room:join", { pin: "ZZZ888" })).notFound, true);
});

test("una sola red no puede acaparar todas las salas", async (t) => {
  const small = createTimerServer({ maxRooms: 20 });
  await new Promise((resolve) => small.httpServer.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${small.httpServer.address().port}`;
  t.after(() => small.io.close());
  const clients = await Promise.all(Array.from({ length: 18 }, () => connectClient(url)));
  const results = [];
  for (const client of clients) results.push((await createRoom(client)).ok);
  assert.equal(results.filter(Boolean).length, 15);

  // Otra red todavía puede crear la suya.
  const other = await connectClient(url);
  for (const socket of small.io.sockets.sockets.values()) {
    if (socket.id === other.id) socket.data.ip = "10.0.0.9";
  }
  assert.equal((await createRoom(other)).ok, true);
});
