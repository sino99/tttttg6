const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.resolve(__dirname, 'lobby.db');
const db = new sqlite3.Database(dbPath);

db.serialize(() => {
  // Таблица пользователей с полем last_seen
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      friends TEXT DEFAULT '[]',
      incoming_requests TEXT DEFAULT '[]',
      last_seen INTEGER DEFAULT (strftime('%s', 'now'))
    )
  `);

  // Таблица для видео
  db.run(`
    CREATE TABLE IF NOT EXISTS videos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      gameId TEXT,
      segmentIndex INTEGER,
      filename TEXT NOT NULL,
      path TEXT NOT NULL,
      createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
});

module.exports = db;