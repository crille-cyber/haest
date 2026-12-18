# Topplistorna för spelen på haest.se

Topplistorna körs som en gratis Cloudflare Worker med en D1-databas. Spelen på haest.se pratar med den;
till adressen är ifylld i ett spel är topplistan helt dold och spelet fungerar som vanligt.
Turbogalopp och Hästskojakten delar databas och Worker, men har var sin lista (kolumnen `game`).

Filer här:

- `worker.js` – koden som körs hos Cloudflare
- `schema.sql` – tabellen i databasen (för en ny, tom databas)
- `migrations/0002_game_column.sql` – lägger till kolumnen `game` i en databas som redan finns (se nedan)

## Sätta upp den (ca 10 minuter, allt i webbläsaren)

1. **Konto.** Skapa ett gratis konto på [dash.cloudflare.com](https://dash.cloudflare.com/sign-up).
2. **Databasen.** Gå till **Storage & Databases → D1 SQL Database → Create**. Döp den till
   `haest-topplista` och skapa. Öppna den, gå till fliken **Console**, klistra in hela innehållet i
   `schema.sql` och tryck **Execute**.
3. **Workern.** Gå till **Workers & Pages → Create → Create Worker** (Hello World-mallen). Döp den till
   `haest-topplista` och tryck **Deploy**.
4. **Koden.** Tryck **Edit code**, markera allt och ersätt med innehållet i `worker.js`. Tryck **Deploy**.
5. **Koppla databasen.** I Workern: **Settings → Bindings → Add binding → D1 database**.
   Variabelnamn: `DB`. Databas: `haest-topplista`. Spara.
6. **Hemlighet.** **Settings → Variables and Secrets → Add**. Typ: **Secret**. Namn: `SECRET`.
   Värde: en lång slumpad sträng, minst 40 tecken (t.ex. från en lösenordshanterare). Spara och deploya.
7. **Testa.** Öppna Workerns adress med `/top` på slutet, t.ex.
   `https://haest-topplista.DITTNAMN.workers.dev/top`. Du ska se `{"top":[]}`.
8. **Koppla spelet.** Skriv in adressen (utan `/top`) i `turbogalopp/index.html`:
   `const LB_URL = 'https://haest-topplista.DITTNAMN.workers.dev';`

Igång sedan 20 november 2026 på `https://shiny-brook-ae3a.crillelampa.workers.dev`.

Menyernas namn i Cloudflare kan skilja sig lite, men stegen är desamma.

## Uppdatera en databas som redan används (Hästskojakten läggs till)

Databasen som körts sedan 20 november saknar kolumnen `game`. Gör så här, **i den här ordningen**:

1. **Migrera först.** Kontrollera i D1-konsolen om kolumnen redan finns:
   `SELECT COUNT(*) AS finns FROM pragma_table_info('scores') WHERE name = 'game';`
   Ger den 0: kör hela `migrations/0002_game_column.sql`. Ger den 1: hoppa över `ALTER TABLE`-raden (SQLite har
   inget `ADD COLUMN IF NOT EXISTS`) och kör bara `CREATE INDEX IF NOT EXISTS ...`.
   Alla gamla resultat får automatiskt `game = 'turbogalopp'`, inget försvinner. Den gamla Workern fortsätter fungera
   efter migreringen, så det finns ingen nedtid.
2. **Deploya sedan** den nya `worker.js` (samma bindningar `DB` och `SECRET` som förut, inget nytt behövs).
3. Turbogalopp behöver ingen ändring: utan `game` räknas allt som Turbogalopp.

Den nya Workern deployad **före** migreringen ger fel (500) på alla anrop, eftersom den frågar efter kolumnen `game`.

Tabellerna i `worker.js` (`HK_LEVELS`) beskriver banorna i Hästskojakten: antal hästskor, fiender, bonusar och snabbaste
tid per bana. Ändras banorna eller poängen i spelet behöver de följa med, annars nekas riktiga resultat.

## Ta bort fusk eller olämpliga namn

Öppna databasen i Cloudflare → **Console** och kör:

```sql
-- De 50 bästa i ett spel, med id (byt till 'hastskojakten' för det andra spelet)
SELECT id, name, score, play_time, datetime(created_at / 1000, 'unixepoch') AS tid
FROM scores WHERE game = 'turbogalopp' ORDER BY score DESC LIMIT 50;

-- Ta bort en rad
DELETE FROM scores WHERE id = 123;

-- Ta bort alla resultat för ett namn (skriv namnet exakt som det visas)
DELETE FROM scores WHERE name = 'Namnet';

-- Nollställ ett spels lista
DELETE FROM scores WHERE game = 'hastskojakten';
```

## Fuskskydd

Spelen körs i webbläsaren, så ingen topplista kan göras helt fuskfri: den som skriver ett eget skript mot Workern kan
alltid hitta på en poäng som ser rimlig ut. Den här gör det besvärligt:

- Varje runda blir en egen rad, så samma namn kan ligga på flera platser i listan.
- Varje inskickning kräver en signerad biljett som spelet får när en omgång börjar. Biljetten gäller ett enda spel
  (spelet ligger i biljetten, inte i förfrågan) och kan bara användas en gång.
- Poängen måste gå ihop med spelets egen formel och vara möjlig på den tid som faktiskt gått. Turbogalopp: minst 3 s,
  ingen gratis sträcka eller bonus, högst 800 bonus per sekund. Hästskojakten: poängen delas upp i hästskor, fiender,
  bonus, avklarade banor och liv kvar, och varje del måste rymmas i de banor man spelat och i tiden (`HK_LEVELS`).
- Samma IP kan skicka högst 10 resultat per 10 minuter och spel. Gränsen och inskrivningen är ett enda SQL-uttryck,
  så många samtidiga inskickningar kan inte ta sig förbi den.
- Namn: 2–16 tecken, bara latinska bokstäver (inkl. åäö, é, ü ...), siffror och `- _ . ! ? '`, inga länkar. Namnet
  normaliseras (NFKC) och kollas mot en lista med fula ord, även med mellanrum, dubbla bokstäver och siffror som bokstäver.
- Bara haest.se får anropa den från en webbläsare.

Ändrar ni ett spels poäng (morötter, toppfart, banor) behöver konstanterna högst upp i `worker.js` följa med.
