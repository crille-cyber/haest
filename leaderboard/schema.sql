-- Topplistorna för spelen på haest.se (Turbogalopp och Hästskojakten). Kör en gång i D1-konsolen
-- (se leaderboard/README.md) på en NY, tom databas. Har ni redan en databas utan kolumnen `game`:
-- kör i stället leaderboard/migrations/0002_game_column.sql.
CREATE TABLE IF NOT EXISTS scores (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT    NOT NULL UNIQUE,  -- en inskickning per spelomgång
  game       TEXT    NOT NULL DEFAULT 'turbogalopp',  -- 'turbogalopp' eller 'hastskojakten'
  name       TEXT    NOT NULL,         -- namnet som det visas
  name_key   TEXT    NOT NULL,         -- namnet i gemener
  score      INTEGER NOT NULL,
  play_time  REAL    NOT NULL,         -- sekunder
  created_at INTEGER NOT NULL,         -- millisekunder sedan 1970
  ip_hash    TEXT    NOT NULL          -- hashad IP, bara för att begränsa spam
);
CREATE INDEX IF NOT EXISTS idx_scores_game_rank ON scores (game, score DESC);
CREATE INDEX IF NOT EXISTS idx_scores_ip   ON scores (ip_hash, created_at);
