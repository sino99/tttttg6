const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const db = require('./db');
const fs = require('fs');
const path = require('path');
const os = require('os');
const multer = require('multer');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: '*', // для разработки, в проде ограничьте
    methods: ['GET', 'POST']
  }
});

const PORT = process.env.PORT || 3000;
const JWT_SECRET = 'your-secret-key-change-in-production';

// Папка для сохранения видео
const UPLOAD_DIR = path.join(__dirname, 'uploads/videos');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

app.use(cors());
app.use(express.json());
app.use(express.static('public')); // раздаёт index.html, game.html, admin.html и статику

// Настройка multer для временного хранения загружаемых видео
const upload = multer({ dest: os.tmpdir() });

// Множество для хранения онлайн-пользователей
const onlineUsers = new Set();

// ---------- Middleware JWT для сокетов ----------
io.use((socket, next) => {
  const token = socket.handshake.query.token;
  if (!token) return next(new Error('Authentication error'));

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return next(new Error('Authentication error'));
    socket.user = user; // { username }
    next();
  });
});

// ---------- Вспомогательные функции БД ----------
function getUserByUsername(username) {
  return new Promise((resolve, reject) => {
    db.get('SELECT * FROM users WHERE username = ?', [username], (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function updateUser(username, fields) {
  const { friends, incoming_requests } = fields;
  return new Promise((resolve, reject) => {
    db.run(
      'UPDATE users SET friends = ?, incoming_requests = ? WHERE username = ?',
      [JSON.stringify(friends), JSON.stringify(incoming_requests), username],
      function (err) {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

// ---------- Middleware проверки JWT для HTTP ----------
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.sendStatus(401);

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.sendStatus(403);
    req.user = user;
    next();
  });
}

// ---------- Middleware для админки (Basic Auth) ----------
const adminAuth = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  if (!authHeader) return res.status(401).setHeader('WWW-Authenticate', 'Basic realm="Admin"').end();

  const base64 = authHeader.split(' ')[1];
  const [user, pwd] = Buffer.from(base64, 'base64').toString().split(':');
  if (user === 'sino' && pwd === 'sino99') {
    return next();
  }
  res.status(403).json({ error: 'Доступ запрещён' });
};

// ---------- REST API ----------

// Регистрация
app.post('/api/register', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Имя пользователя и пароль обязательны' });
  }

  try {
    const existing = await getUserByUsername(username);
    if (existing) {
      return res.status(400).json({ error: 'Пользователь уже существует' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    db.run(
      'INSERT INTO users (username, password, friends, incoming_requests) VALUES (?, ?, ?, ?)',
      [username, hashedPassword, '[]', '[]'],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        const token = jwt.sign({ username }, JWT_SECRET);
        res.json({ token, username });
      }
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Вход
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Имя пользователя и пароль обязательны' });
  }

  try {
    const user = await getUserByUsername(username);
    if (!user) {
      return res.status(401).json({ error: 'Неверное имя пользователя или пароль' });
    }

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) {
      return res.status(401).json({ error: 'Неверное имя пользователя или пароль' });
    }

    const token = jwt.sign({ username }, JWT_SECRET);
    res.json({ token, username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Получение данных текущего пользователя (друзья, заявки, статусы друзей)
app.get('/api/user/data', authenticateToken, async (req, res) => {
  try {
    const user = await getUserByUsername(req.user.username);
    if (!user) return res.sendStatus(404);

    const friends = JSON.parse(user.friends);
    const incomingRequests = JSON.parse(user.incoming_requests);
    const friendsStatus = {};

    if (friends.length > 0) {
      const placeholders = friends.map(() => '?').join(',');
      const rows = await new Promise((resolve, reject) => {
        db.all(`SELECT username, last_seen FROM users WHERE username IN (${placeholders})`, friends, (err, rows) => {
          if (err) reject(err);
          else resolve(rows);
        });
      });
      rows.forEach(row => {
        friendsStatus[row.username] = {
          online: onlineUsers.has(row.username),
          lastSeen: row.last_seen
        };
      });
    }

    res.json({
      username: user.username,
      friends,
      incomingRequests,
      friendsStatus
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Отправить заявку в друзья
app.post('/api/friends/request', authenticateToken, async (req, res) => {
  const { friendUsername } = req.body;
  const currentUsername = req.user.username;

  if (!friendUsername) return res.status(400).json({ error: 'Имя друга обязательно' });
  if (friendUsername === currentUsername) return res.status(400).json({ error: 'Нельзя добавить самого себя' });

  try {
    const target = await getUserByUsername(friendUsername);
    if (!target) return res.status(404).json({ error: 'Пользователь не найден' });

    const current = await getUserByUsername(currentUsername);
    const currentFriends = JSON.parse(current.friends);
    const targetIncoming = JSON.parse(target.incoming_requests);

    if (currentFriends.includes(friendUsername)) {
      return res.status(400).json({ error: 'Уже друзья' });
    }
    if (targetIncoming.includes(currentUsername)) {
      return res.status(400).json({ error: 'Заявка уже отправлена' });
    }

    targetIncoming.push(currentUsername);
    await updateUser(friendUsername, {
      friends: JSON.parse(target.friends),
      incoming_requests: targetIncoming
    });

    res.json({ message: 'Заявка в друзья отправлена' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Принять заявку
app.post('/api/friends/accept', authenticateToken, async (req, res) => {
  const { senderUsername } = req.body;
  const currentUsername = req.user.username;

  try {
    const current = await getUserByUsername(currentUsername);
    const sender = await getUserByUsername(senderUsername);
    if (!current || !sender) return res.status(404).json({ error: 'Пользователь не найден' });

    let currentIncoming = JSON.parse(current.incoming_requests);
    if (!currentIncoming.includes(senderUsername)) {
      return res.status(400).json({ error: 'Нет заявки от этого пользователя' });
    }

    currentIncoming = currentIncoming.filter(u => u !== senderUsername);
    let currentFriends = JSON.parse(current.friends);
    let senderFriends = JSON.parse(sender.friends);
    if (!currentFriends.includes(senderUsername)) currentFriends.push(senderUsername);
    if (!senderFriends.includes(currentUsername)) senderFriends.push(currentUsername);

    await updateUser(currentUsername, { friends: currentFriends, incoming_requests: currentIncoming });
    await updateUser(senderUsername, { friends: senderFriends, incoming_requests: JSON.parse(sender.incoming_requests) });

    res.json({ message: 'Заявка принята' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Отклонить заявку
app.post('/api/friends/decline', authenticateToken, async (req, res) => {
  const { senderUsername } = req.body;
  const currentUsername = req.user.username;

  try {
    const current = await getUserByUsername(currentUsername);
    let currentIncoming = JSON.parse(current.incoming_requests);
    if (!currentIncoming.includes(senderUsername)) {
      return res.status(400).json({ error: 'Нет заявки от этого пользователя' });
    }

    currentIncoming = currentIncoming.filter(u => u !== senderUsername);
    await updateUser(currentUsername, {
      friends: JSON.parse(current.friends),
      incoming_requests: currentIncoming
    });

    res.json({ message: 'Заявка отклонена' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Удалить из друзей
app.delete('/api/friends/:friendUsername', authenticateToken, async (req, res) => {
  const friendUsername = req.params.friendUsername;
  const currentUsername = req.user.username;

  try {
    const current = await getUserByUsername(currentUsername);
    const friend = await getUserByUsername(friendUsername);
    if (!current || !friend) return res.status(404).json({ error: 'Пользователь не найден' });

    let currentFriends = JSON.parse(current.friends);
    let friendFriends = JSON.parse(friend.friends);

    if (!currentFriends.includes(friendUsername)) {
      return res.status(400).json({ error: 'Не друзья' });
    }

    currentFriends = currentFriends.filter(u => u !== friendUsername);
    friendFriends = friendFriends.filter(u => u !== currentUsername);

    await updateUser(currentUsername, { friends: currentFriends, incoming_requests: JSON.parse(current.incoming_requests) });
    await updateUser(friendUsername, { friends: friendFriends, incoming_requests: JSON.parse(friend.incoming_requests) });

    res.json({ message: 'Друг удалён' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----- Игровые приглашения (храним в памяти) -----
const gameInvites = new Map(); // key: inviteId, value: { from, to, status }

// Создать приглашение
app.post('/api/game/invite', authenticateToken, async (req, res) => {
  const { friendUsername } = req.body;
  const from = req.user.username;

  if (!friendUsername) return res.status(400).json({ error: 'Имя друга обязательно' });
  if (from === friendUsername) return res.status(400).json({ error: 'Нельзя пригласить самого себя' });

  try {
    const friend = await getUserByUsername(friendUsername);
    if (!friend) return res.status(404).json({ error: 'Пользователь не найден' });

    // Проверяем, что они друзья
    const current = await getUserByUsername(from);
    const currentFriends = JSON.parse(current.friends);
    if (!currentFriends.includes(friendUsername)) {
      return res.status(400).json({ error: 'Вы не друзья с этим пользователем' });
    }

    const inviteId = Date.now() + '-' + Math.random().toString(36).substr(2, 9);
    gameInvites.set(inviteId, {
      from,
      to: friendUsername,
      status: 'pending',
      createdAt: Date.now()
    });

    res.json({ inviteId, message: 'Приглашение отправлено' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Получить входящие приглашения
app.get('/api/game/invites', authenticateToken, (req, res) => {
  const username = req.user.username;
  const invites = [];
  for (const [id, invite] of gameInvites.entries()) {
    if (invite.to === username && invite.status === 'pending') {
      invites.push({ id, from: invite.from });
    }
  }
  res.json(invites);
});

// Принять приглашение
app.post('/api/game/invite/:inviteId/accept', authenticateToken, (req, res) => {
  const inviteId = req.params.inviteId;
  const username = req.user.username;
  const invite = gameInvites.get(inviteId);
  if (!invite) return res.status(404).json({ error: 'Приглашение не найдено' });
  if (invite.to !== username) return res.status(403).json({ error: 'Это не ваше приглашение' });
  if (invite.status !== 'pending') return res.status(400).json({ error: 'Приглашение уже обработано' });

  invite.status = 'accepted';
  gameInvites.set(inviteId, invite);
  res.json({ message: 'Приглашение принято', from: invite.from });
});

// Отклонить приглашение
app.post('/api/game/invite/:inviteId/decline', authenticateToken, (req, res) => {
  const inviteId = req.params.inviteId;
  const username = req.user.username;
  const invite = gameInvites.get(inviteId);
  if (!invite) return res.status(404).json({ error: 'Приглашение не найдено' });
  if (invite.to !== username) return res.status(403).json({ error: 'Это не ваше приглашение' });
  if (invite.status !== 'pending') return res.status(400).json({ error: 'Приглашение уже обработано' });

  invite.status = 'declined';
  gameInvites.set(inviteId, invite);
  res.json({ message: 'Приглашение отклонено' });
});

// Проверить статус приглашения
app.get('/api/game/invite/status', authenticateToken, (req, res) => {
  const { inviteId } = req.query;
  if (!inviteId) return res.status(400).json({ error: 'inviteId обязателен' });

  const invite = gameInvites.get(inviteId);
  if (!invite) return res.status(404).json({ error: 'Приглашение не найдено' });

  if (invite.from !== req.user.username && invite.to !== req.user.username) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }

  res.json({ status: invite.status, from: invite.from, to: invite.to });
});

// ----- Эндпоинт для загрузки видео (локальное сохранение) -----
app.post('/api/record', authenticateToken, upload.single('video'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Нет видеофайла' });
    }

    const username = req.user.username;
    const { gameId, segmentIndex } = req.body;

    // Генерируем уникальное имя файла
    const ext = path.extname(req.file.originalname) || '.webm';
    const filename = `${Date.now()}_${username}_${segmentIndex}${ext}`;
    const destPath = path.join(UPLOAD_DIR, filename);

    // Перемещаем файл из временной папки в постоянную
    await fs.promises.rename(req.file.path, destPath);

    // Сохраняем запись в БД
    await new Promise((resolve, reject) => {
      db.run(
        `INSERT INTO videos (username, gameId, segmentIndex, filename, path) VALUES (?, ?, ?, ?, ?)`,
        [username, gameId || null, segmentIndex || 0, filename, destPath],
        function (err) {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    console.log(`Video saved: ${filename} for user ${username}`);
    res.json({ ok: true, message: 'Видео сохранено локально' });
  } catch (err) {
    console.error('Error saving video:', err);
    // Пытаемся удалить временный файл даже при ошибке
    if (req.file) {
      fs.unlink(req.file.path, () => {});
    }
    res.status(500).json({ error: 'Не удалось сохранить видео' });
  }
});

// ---------- Админ-панель: управление видео ----------

// Получить список всех видео
app.get('/admin/videos', adminAuth, (req, res) => {
  db.all('SELECT * FROM videos ORDER BY createdAt DESC', [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows);
  });
});

// Удалить видео по ID
app.delete('/admin/videos/:id', adminAuth, async (req, res) => {
  const id = req.params.id;
  try {
    // Получаем информацию о файле
    const video = await new Promise((resolve, reject) => {
      db.get('SELECT * FROM videos WHERE id = ?', [id], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
    if (!video) return res.status(404).json({ error: 'Видео не найдено' });

    // Удаляем файл с диска
    if (fs.existsSync(video.path)) {
      fs.unlinkSync(video.path);
    }

    // Удаляем запись из БД
    await new Promise((resolve, reject) => {
      db.run('DELETE FROM videos WHERE id = ?', [id], function (err) {
        if (err) reject(err);
        else resolve();
      });
    });

    res.json({ message: 'Видео удалено' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Эндпоинт для просмотра видео (только для админа)
app.get('/api/video/:filename', adminAuth, (req, res) => {
  const filename = req.params.filename;
  // Защита от path traversal
  const safePath = path.normalize(filename).replace(/^(\.\.[\/\\])+/, '');
  const filePath = path.join(UPLOAD_DIR, safePath);

  // Проверяем, что файл находится внутри UPLOAD_DIR
  if (!filePath.startsWith(UPLOAD_DIR)) {
    return res.status(403).json({ error: 'Доступ запрещён' });
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Файл не найден' });
  }

  res.sendFile(filePath);
});

// ---------- Игровые данные (в памяти) ----------
const games = new Map(); // gameId -> { players: [{username, socketId, score}], moves: {} }

// ---------- Socket.IO обработчики ----------
io.on('connection', (socket) => {
  console.log('User connected:', socket.user.username);
  const username = socket.user.username;
  
  // Добавляем в онлайн и обновляем last_seen
  onlineUsers.add(username);
  db.run('UPDATE users SET last_seen = strftime("%s", "now") WHERE username = ?', [username]);

  socket.on('join-game', ({ opponent }) => {
    const username = socket.user.username;
    if (!opponent || opponent === username) {
      socket.emit('error', 'Некорректный соперник');
      return;
    }

    const players = [username, opponent].sort();
    const gameId = players.join(':');

    let game = games.get(gameId);
    if (!game) {
      game = {
        gameId,
        players: [],
        moves: {}
      };
      games.set(gameId, game);
    }

    let player = game.players.find(p => p.username === username);
    if (player) {
      player.socketId = socket.id;
    } else {
      if (game.players.length >= 2) {
        socket.emit('error', 'Игра уже заполнена');
        return;
      }
      game.players.push({ username, socketId: socket.id, score: 0 });
    }

    socket.gameId = gameId;

    if (game.players.length === 2) {
      game.players.forEach(p => {
        const opponentPlayer = game.players.find(o => o.username !== p.username);
        io.to(p.socketId).emit('game-started', {
          opponent: opponentPlayer.username,
          scores: {
            [p.username]: p.score,
            [opponentPlayer.username]: opponentPlayer.score
          }
        });
      });
    } else {
      socket.emit('waiting-for-opponent');
    }
  });

  socket.on('player-move', ({ choice }) => {
    const gameId = socket.gameId;
    if (!gameId) return;

    const game = games.get(gameId);
    if (!game || game.players.length !== 2) return;

    const player = game.players.find(p => p.socketId === socket.id);
    if (!player) return;

    // Сохраняем ход
    game.moves[player.username] = choice;

    // Определяем, сколько уже ходов сделано
    const movesCount = Object.keys(game.moves).length;

    if (movesCount === 1) {
      // Первый ход – уведомляем второго игрока, что соперник уже сходил
      const opponent = game.players.find(p => p.username !== player.username);
      if (opponent) {
        io.to(opponent.socketId).emit('opponent-moved');
      }
    } else if (movesCount === 2) {
      // Оба хода получены – обрабатываем раунд
      const [p1, p2] = game.players;
      const move1 = game.moves[p1.username];
      const move2 = game.moves[p2.username];

      const outcomes = {
        RR: 'draw', RP: 'p2', RS: 'p1',
        PP: 'draw', PR: 'p1', PS: 'p2',
        SS: 'draw', SR: 'p2', SP: 'p1'
      };
      const key = move1 + move2;
      const result = outcomes[key];
      let winnerUsername = null;
      if (result === 'p1') winnerUsername = p1.username;
      else if (result === 'p2') winnerUsername = p2.username;

      if (winnerUsername) {
        const winner = game.players.find(p => p.username === winnerUsername);
        winner.score += 1;
      }

      // Подготавливаем данные для каждого игрока (с его ходом и ходом противника)
      game.players.forEach(p => {
        const opponent = game.players.find(o => o.username !== p.username);
        const data = {
          yourMove: game.moves[p.username],
          opponentMove: game.moves[opponent.username],
          winner: winnerUsername,
          scores: {
            [p.username]: p.score,
            [opponent.username]: opponent.score
          }
        };
        io.to(p.socketId).emit('round-result', data);
      });

      // Очищаем ходы для следующего раунда
      game.moves = {};
    }
  });

  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.user.username);
    const username = socket.user.username;
    
    // Удаляем из онлайна и обновляем last_seen
    onlineUsers.delete(username);
    db.run('UPDATE users SET last_seen = strftime("%s", "now") WHERE username = ?', [username]);

    const gameId = socket.gameId;
    if (!gameId) return;

    const game = games.get(gameId);
    if (!game) return;

    const playerIndex = game.players.findIndex(p => p.socketId === socket.id);
    if (playerIndex !== -1) {
      const [disconnectedPlayer] = game.players.splice(playerIndex, 1);

      if (game.players.length > 0) {
        const remainingPlayer = game.players[0];
        io.to(remainingPlayer.socketId).emit('opponent-disconnected');
      }

      if (game.players.length === 0) {
        games.delete(gameId);
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});