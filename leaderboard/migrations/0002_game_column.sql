-- Flera spel i samma topplista: lägger till kolumnen `game` i tabellen `scores`.
-- Alla befintliga rader (Turbogalopp) får game = 'turbogalopp' automatiskt via DEFAULT.
--
-- KÖR DEN HÄR FILEN FÖRE att den nya worker.js deployas. Den gamla Workern fungerar fint
-- med den nya kolumnen (den skriver bara inte något värde, så standardvärdet gäller).
--
-- SQLite saknar "ADD COLUMN IF NOT EXISTS", så kontrollera först om kolumnen redan finns:
--
--     SELECT COUNT(*) AS finns FROM pragma_table_info('scores') WHERE name = 'game';
--
-- Ger frågan 1 är migreringen redan körd: hoppa över ALTER TABLE-raden nedan (och kör bara
-- CREATE INDEX, som är säker att köra om). Ger den 0: kör hela filen.
--
-- Med Wrangler: npx wrangler d1 execute haest-topplista --remote --file=leaderboard/migrations/0002_game_column.sql

ALTER TABLE scores ADD COLUMN game TEXT NOT NULL DEFAULT 'turbogalopp';
CREATE INDEX IF NOT EXISTS idx_scores_game_rank ON scores (game, score DESC);
