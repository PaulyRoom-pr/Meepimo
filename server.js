const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const QUESTION_SECONDS = 15;

const QUESTIONS = [
  { q: "Which planet is known as the Red Planet?", choices: ["Venus", "Mars", "Jupiter", "Mercury"], answer: 1 },
  { q: "What is 8 × 7?", choices: ["54", "56", "64", "48"], answer: 1 },
  { q: "Which animal is the largest mammal?", choices: ["Elephant", "Blue whale", "Giraffe", "Hippo"], answer: 1 },
  { q: "How many sides does a hexagon have?", choices: ["5", "6", "7", "8"], answer: 1 },
  { q: "What is the capital of Japan?", choices: ["Seoul", "Beijing", "Tokyo", "Bangkok"], answer: 2 },
  { q: "Which gas do plants absorb from the air?", choices: ["Oxygen", "Carbon dioxide", "Helium", "Hydrogen"], answer: 1 },
  { q: "How many minutes are in two hours?", choices: ["100", "110", "120", "140"], answer: 2 },
  { q: "Which ocean is the largest?", choices: ["Atlantic", "Indian", "Arctic", "Pacific"], answer: 3 }
];

app.use(express.static(__dirname));
app.get("/", (_req, res) => res.sendFile(path.join(__dirname, "index.html")));
app.get("/health", (_req, res) => res.json({ status: "online", rooms: rooms.size }));

function makeCode() {
  let code;
  do { code = String(Math.floor(100000 + Math.random() * 900000)); }
  while (rooms.has(code));
  return code;
}

function publicPlayers(room) {
  return [...room.players.values()].map(p => ({
    id: p.id, name: p.name, character: p.character, score: p.score
  }));
}

function leaderboard(room) {
  return publicPlayers(room).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}

function emitPlayers(room) {
  io.to(room.code).emit("room:players", { players: publicPlayers(room) });
}

function clearQuestionTimer(room) {
  if (room.timer) clearInterval(room.timer);
  room.timer = null;
}

function finishQuestion(room) {
  if (!room || room.phase !== "question") return;
  clearQuestionTimer(room);
  room.phase = "between";
  const question = QUESTIONS[room.questionIndex];
  io.to(room.code).emit("game:question-ended", {
    correctIndex: question.answer,
    scores: leaderboard(room)
  });
}

function sendQuestion(room) {
  clearQuestionTimer(room);
  if (room.questionIndex >= QUESTIONS.length) {
    room.phase = "finished";
    io.to(room.code).emit("game:finished", { scores: leaderboard(room) });
    return;
  }

  room.phase = "question";
  room.secondsLeft = QUESTION_SECONDS;
  room.answered = new Set();

  const q = QUESTIONS[room.questionIndex];
  io.to(room.code).emit("game:question", {
    index: room.questionIndex,
    total: QUESTIONS.length,
    question: q.q,
    choices: q.choices,
    seconds: room.secondsLeft
  });

  room.timer = setInterval(() => {
    room.secondsLeft -= 1;
    io.to(room.code).emit("game:timer", { seconds: room.secondsLeft });
    if (room.secondsLeft <= 0) finishQuestion(room);
  }, 1000);
}

io.on("connection", socket => {
  socket.on("host:create", ({ name } = {}) => {
    const code = makeCode();
    const room = {
      code,
      hostId: socket.id,
      hostName: typeof name === "string" ? name.trim().slice(0, 20) : "Host",
      players: new Map(),
      phase: "lobby",
      questionIndex: 0,
      answered: new Set(),
      timer: null,
      secondsLeft: QUESTION_SECONDS
    };
    rooms.set(code, room);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.role = "host";
    socket.emit("room:created", { code, players: [] });
  });

  socket.on("player:join", ({ code, name, character } = {}) => {
    code = String(code || "").trim();
    name = typeof name === "string" ? name.trim().slice(0, 20) : "";
    character = typeof character === "string" ? character.slice(0, 8) : "🐱";
    const room = rooms.get(code);

    if (!/^\d{6}$/.test(code) || !room) {
      socket.emit("room:error", { message: "That Game ID was not found. Check the code and try again." });
      return;
    }
    if (room.phase !== "lobby") {
      socket.emit("room:error", { message: "This game has already started." });
      return;
    }
    if (!name) {
      socket.emit("room:error", { message: "Please enter a nickname." });
      return;
    }
    const duplicate = [...room.players.values()].some(p => p.name.toLowerCase() === name.toLowerCase());
    if (duplicate) {
      socket.emit("room:error", { message: "That nickname is already being used in this room." });
      return;
    }

    const player = { id: socket.id, name, character, score: 0 };
    room.players.set(socket.id, player);
    socket.join(code);
    socket.data.roomCode = code;
    socket.data.role = "player";
    socket.emit("room:joined", { code, name, character, players: publicPlayers(room) });
    emitPlayers(room);
  });

  socket.on("player:leave", ({ code } = {}) => {
    const room = rooms.get(String(code || ""));
    if (!room || !room.players.has(socket.id)) return;
    room.players.delete(socket.id);
    socket.leave(room.code);
    socket.data.roomCode = null;
    emitPlayers(room);
  });

  socket.on("host:start", ({ code } = {}) => {
    const room = rooms.get(String(code || ""));
    if (!room || room.hostId !== socket.id || room.phase !== "lobby") {
      socket.emit("room:error", { message: "You cannot start this room." });
      return;
    }
    if (room.players.size === 0) {
      socket.emit("room:error", { message: "Wait for at least one player to join." });
      return;
    }
    room.questionIndex = 0;
    for (const player of room.players.values()) player.score = 0;
    sendQuestion(room);
  });

  socket.on("player:answer", ({ code, choice } = {}) => {
    const room = rooms.get(String(code || ""));
    if (!room || room.phase !== "question" || !room.players.has(socket.id)) return;
    if (room.answered.has(socket.id)) return;
    if (!Number.isInteger(choice) || choice < 0 || choice > 3) return;

    room.answered.add(socket.id);
    const player = room.players.get(socket.id);
    const question = QUESTIONS[room.questionIndex];
    if (choice === question.answer) {
      const speedBonus = Math.max(0, room.secondsLeft) * 10;
      player.score += 500 + speedBonus;
    }
    io.to(room.code).emit("game:answer-count", { count: room.answered.size });
    if (room.answered.size >= room.players.size) finishQuestion(room);
  });

  socket.on("host:next", ({ code } = {}) => {
    const room = rooms.get(String(code || ""));
    if (!room || room.hostId !== socket.id || room.phase !== "between") return;
    room.questionIndex += 1;
    sendQuestion(room);
  });

  socket.on("host:end", ({ code } = {}) => {
    const room = rooms.get(String(code || ""));
    if (!room || room.hostId !== socket.id) return;
    clearQuestionTimer(room);
    io.to(room.code).emit("room:ended", { message: "The host ended this game." });
    rooms.delete(room.code);
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    if (!code) return;
    const room = rooms.get(code);
    if (!room) return;

    if (room.hostId === socket.id) {
      clearQuestionTimer(room);
      io.to(code).emit("room:ended", { message: "The host disconnected. This game has ended." });
      rooms.delete(code);
      return;
    }

    if (room.players.delete(socket.id)) {
      emitPlayers(room);
      if (room.phase === "question" && room.answered.size >= room.players.size) {
        finishQuestion(room);
      }
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`QuizPop server listening on port ${PORT}`);
});
