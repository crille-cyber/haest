// Topplistor för spelen på haest.se (Turbogalopp och Hästskojakten), som en Cloudflare Worker med en
// gemensam D1-databas. Varje spel har sin egen lista (kolumnen `game` i tabellen `scores`).
//
// Bindningar som Workern behöver (se README.md):
//   DB      D1-databasen med tabellen i schema.sql
//   SECRET  en lång slumpad hemlighet, används för att signera spelomgångar
//   ALLOWED_ORIGINS (valfri) kommaseparerade adresser som får anropa, standard haest.se
//
// Endpoints (spelet väljs med `game`, standard är 'turbogalopp' så att den gamla klienten fungerar oförändrad):
//   POST /start   { game? }  eller  /start?game=...   -> { token }     anropas när en spelomgång börjar
//   POST /submit  { token, name, ...spelets fält }    -> { ok, id, rank, top }
//                 Spelet läses ur biljetten, aldrig ur förfrågan.
//   GET  /top?game=...                                -> { top: [{ id, name, score, date }] }
//
// Fuskskydd: spelen körs i webbläsaren, så ingen topplista går att göra helt fuskfri. Den som
// är beredd att skriva ett eget skript mot /start och /submit kan alltid hitta på en poäng som
// ser rimlig ut. Den här gör det bara besvärligt: varje inskickning måste ha en signerad biljett
// från spelets start, biljetten kan bara användas en gång, poängen måste gå ihop med spelets egen
// formel och vara möjlig på den tid som faktiskt har gått, och samma IP kan bara skicka några
// gånger per spel. Fusk som ändå slinker igenom raderar ni i D1-konsolen (se README.md).

const GAMES = ['turbogalopp', 'hastskojakten'];
const DEFAULT_GAME = 'turbogalopp';

const MIN_PLAY_TIME = 3;                 // sekunder. Ingen riktig omgång är slut på kortare tid
const SUBMITS_PER_WINDOW = 10;           // per spel och IP
const WINDOW_MS = 10 * 60 * 1000;
const TOP_N = 10;

// ---- Turbogalopp ----
// Spelets konstanter (turbogalopp/index.html): poäng = floor(sträcka * 0.5) + bonus,
// toppfart 300, morot 250 och hjärta 100 i bonus.
const TG_MAX_SPEED = 300;
const TG_MAX_PLAY_TIME = 60 * 60;        // en timme
// Mest bonus per sekund: moroten kommer i mönster om fem (1250 poäng) på rad. Ett mönster tar 75 px
// plus luckan till nästa (minst 0,6 s * farten + 24 px, vid toppfart ca 280 px), så tak på ca 1340/s
// om VARJE mönster vore ett morotsmönster och man tog alla. De slumpas bland ~7 (tidigt) till ~29
// (sent) viktade mönster, där morötterna bara har vikt 4, så ett långt snitt ligger på 200-350/s. 800/s
// är alltså mer än dubbla snittet med marginal för en riktig tur, men 3-4 gånger mindre än
// det som gick igenom förut (1600/s + 2000 gratis).
const TG_MAX_BONUS_PER_SEC = 800;
const TG_BONUS_SLACK = 250;              // en enda morot, för avrundning av tiden
const TG_TOKEN_MAX_AGE = (TG_MAX_PLAY_TIME + 5 * 60) * 1000;

// ---- Hästskojakten ----
// Poäng i en omgång (hastskojakten/index.html, calcScore/recordScore):
//   score = 100 * shoes + 50 * kills + bonus + 500 * wins + 200 * lifeSum
//   shoes    hästskor man tagit, kills = stampade fiender, bonus = guldsko/livsklunk/flaggstång/boss/extrapoäng,
//   wins     avklarade banor, lifeSum = summan av antal liv kvar vid varje avklarad bana.
//   shoeRun  alla hästskor man tagit under omgången, även på banor man gav upp och spelade om (>= shoes).
//            Var hundrade hästsko ger extraliv eller, vid max liv, 1000 i bonus, och spelet räknar dem över hela omgången.
// En omgång går genom upp till åtta banor. Klienten skickar delarna och vilka banor det gäller;
// Workern kontrollerar att de går ihop med formeln och att varje del är möjlig på de banorna.
// Taken nedan är räknade genom att bygga varje bana i spelet (antal hästskor/fiender/bonusföremål).
// Ändrar ni banorna eller poängen behöver tabellerna följa med (se README.md).
const HK_LEVELS = [
  //        hästskor, fiender (med gott om marginal), bonus (guldsko 500 + livsklunk 200 st + alla hästskor 1000 + ev. flagga/boss),
  //        minSecs = fysiskt omöjligt snabbare: 0,8 * kortaste väg till målet / 300 px/s (högre än all fart i spelet: cykel 3,4 px/bild
  //        = 204 px/s, gång 102 px/s), men högst 40 % av en ärlig tid. Vägen = (banbredd i rutor - 30) * 16 px - startpunkt:
  //        7277 / 10893 / 7042 / 6402 / (AKTA: bossfajt, 10 s fast) / 8448 / 7360 / 7552 px. Ärliga tider: gång ~71 s, cykel ~53 s.
  { name: 'SVART BECK',        shoes: 146, kills: 70,  bonus: 1900, minSecs: 19 },
  { name: 'TA MIG TILL HAVET', shoes: 254, kills: 100, bonus: 7300, minSecs: 21 },   // inkl. 5000 för flaggstången
  { name: 'VULKANVINTER',      shoes: 186, kills: 75,  bonus: 1700, minSecs: 15 },
  { name: 'STORMENS ÖGA',      shoes: 228, kills: 45,  bonus: 1700, minSecs: 17 },
  { name: 'AKTA',              shoes: 188, kills: 40,  bonus: 3700, minSecs: 10 },   // inkl. 2000 för revisorn
  { name: 'REKVIEM',           shoes: 361, kills: 50,  bonus: 1900, minSecs: 22 },
  { name: 'SKJUT MIG NU',      shoes: 250, kills: 50,  bonus: 1900, minSecs: 19 },
  { name: 'SKOG OCH BETONG',   shoes: 376, kills: 65,  bonus: 2100, minSecs: 20 }
];
const HK_MAX_LIVES = 5;                  // LIFE_CAP i spelet
const HK_MAX_PLAY_TIME = 2 * 60 * 60;
const HK_TOKEN_MAX_AGE = (HK_MAX_PLAY_TIME + 15 * 60) * 1000;   // inkl. tid i replokalen mellan banorna
// Tätast: 40 hästskor inom 300 px (en sekund i 300 px/s), uppmätt över alla banor, så det är ett fysiskt tak.
const HK_MAX_SHOES_PER_SEC = 40;
const HK_MAX_KILLS_PER_SEC = 15;         // fiender är ~10 px; fler än så hinner man inte stampa

const GAME_RULES = {
  turbogalopp: { maxTokenAge: TG_TOKEN_MAX_AGE, plausible: plausibleTurbogalopp },
  hastskojakten: { maxTokenAge: HK_TOKEN_MAX_AGE, plausible: plausibleHastskojakten }
};

const DEFAULT_ORIGINS = ['https://haest.se', 'https://www.haest.se'];

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(',').map(s => s.trim()) : DEFAULT_ORIGINS);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0],
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    const json = (body, status = 200, extra = {}) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors, ...extra } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!env.DB || !env.SECRET) return json({ error: 'Topplistan är inte konfigurerad.' }, 500);

    const url = new URL(request.url);
    const { pathname } = url;
    try {
      if (pathname === '/top' && request.method === 'GET') {
        const game = url.searchParams.has('game') ? url.searchParams.get('game') : DEFAULT_GAME;
        if (!GAMES.includes(game)) return json({ error: 'Okänt spel.' }, 400);
        return json({ top: await topList(env.DB, game) }, 200, { 'Cache-Control': 'public, max-age=15' });
      }
      if (pathname === '/start' && request.method === 'POST') {
        const text = await request.text();
        if (text.length > 500) return json({ error: 'För stor förfrågan.' }, 413);
        let game = url.searchParams.get('game');
        if (text.trim()) {
          let body;
          try { body = JSON.parse(text); } catch { return json({ error: 'Ogiltig förfrågan.' }, 400); }
          if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Ogiltig förfrågan.' }, 400);
          if (body.game !== undefined) game = body.game;
        }
        if (game === null || game === undefined || game === '') game = DEFAULT_GAME;
        if (typeof game !== 'string' || !GAMES.includes(game)) return json({ error: 'Okänt spel.' }, 400);
        return json({ token: await makeToken(env.SECRET, game) }, 200, { 'Cache-Control': 'no-store' });
      }
      if (pathname === '/submit' && request.method === 'POST') {
        return await submit(request, env, json);
      }
      return json({ error: 'Finns inte.' }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: 'Något gick fel, försök igen.' }, 500);
    }
  }
};

async function submit(request, env, json) {
  const text = await request.text();
  if (text.length > 2000) return json({ error: 'För stor förfrågan.' }, 413);
  let body;
  try { body = JSON.parse(text); } catch { return json({ error: 'Ogiltig förfrågan.' }, 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Ogiltig förfrågan.' }, 400);

  const run = await readToken(env.SECRET, body.token);
  if (!run) return json({ error: 'Ogiltig spelomgång.' }, 400);
  const game = run.g;                                   // spelet kommer från biljetten, aldrig från förfrågan
  const rules = GAME_RULES[game];
  const elapsed = (Date.now() - run.t) / 1000;
  if (elapsed * 1000 > rules.maxTokenAge) return json({ error: 'Spelomgången är för gammal.' }, 400);

  const name = cleanName(body.name);
  if (!name.ok) return json({ error: name.error, field: 'name' }, 400);   // field: så att spelet kan be om ett nytt namn

  const score = rules.plausible(body, elapsed);
  if (score === null) return json({ error: 'Poängen gick inte ihop.' }, 400);

  const ipHash = (await hmac(env.SECRET, 'ip:' + game + ':' + (request.headers.get('CF-Connecting-IP') || 'okänd'))).slice(0, 32);
  const now = Date.now();
  // Gränsen och inskrivningen är ett enda SQL-uttryck, så att många samtidiga inskickningar inte
  // alla hinner räkna "under gränsen" innan någon har skrivit sin rad.
  const res = await env.DB.prepare(
    'INSERT OR IGNORE INTO scores (run_id, game, name, name_key, score, play_time, created_at, ip_hash) ' +
    'SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM scores WHERE game = ? AND ip_hash = ? AND created_at > ?) < ?'
  ).bind(run.id, game, name.value, name.key, score.score, Math.round(score.playTime * 10) / 10, now, ipHash,
         game, ipHash, now - WINDOW_MS, SUBMITS_PER_WINDOW).run();
  if (!res.meta || res.meta.changes !== 1) {
    const dup = await env.DB.prepare('SELECT 1 AS x FROM scores WHERE run_id = ?').bind(run.id).first();
    if (dup) return json({ error: 'Den här omgången är redan inskickad.' }, 409);
    return json({ error: 'Lugna hästarna! Försök igen om en stund.' }, 429);
  }

  // Varje runda är en egen rad på listan, så samma namn kan ha flera placeringar.
  // Placering: antal resultat i samma spel som är högre, eller lika höga men inskickade tidigare, plus ett.
  const id = res.meta.last_row_id;
  const better = await env.DB.prepare('SELECT COUNT(*) AS n FROM scores WHERE game = ? AND (score > ? OR (score = ? AND id < ?))')
    .bind(game, score.score, score.score, id).first();
  return json({ ok: true, id, rank: (better ? better.n : 0) + 1, top: await topList(env.DB, game) });
}

async function topList(db, game) {
  const { results } = await db.prepare(
    'SELECT id, name, score, created_at FROM scores WHERE game = ? ORDER BY score DESC, id ASC LIMIT ?'
  ).bind(game, TOP_N).all();
  return (results || []).map(r => ({ id: r.id, name: r.name, score: r.score, date: new Date(r.created_at).toISOString().slice(0, 10) }));
}

// ---- Rimlighetskontroll per spel ----
// Returnerar { score, playTime } om inskickningen är rimlig, annars null.

const isNum = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const isInt = n => isNum(n) && Number.isInteger(n);

function plausibleTurbogalopp(b, elapsed) {
  const { score, playTime, dist, bonus } = b;
  if (![score, playTime, dist, bonus].every(isNum) || !isInt(score) || !isInt(bonus) || score < 1) return null;
  if (bonus % 50 !== 0) return null;
  if (playTime < MIN_PLAY_TIME || playTime > TG_MAX_PLAY_TIME) return null;
  if (playTime > elapsed + 3) return null;                          // kan inte ha spelat längre än det gått
  if (dist > TG_MAX_SPEED * playTime * 1.02) return null;           // inte snabbare än toppfarten (ingen gratis sträcka)
  if (bonus > TG_MAX_BONUS_PER_SEC * playTime + TG_BONUS_SLACK) return null;
  // Samma formel som spelet. Klienten skickar sträckan avrundad till tre decimaler, så ett avrundat
  // värde precis över ett heltal kan ge ett poäng för mycket: godta även det.
  const f = Math.floor(dist * 0.5) + bonus, f2 = Math.floor((dist - 0.001) * 0.5) + bonus;
  if (score !== f && score !== f2) return null;
  return { score, playTime };
}

function plausibleHastskojakten(b, elapsed) {
  const { score, playTime, shoes, kills, bonus, wins, lifeSum, shoeRun } = b;
  if (![score, playTime, shoes, kills, bonus, lifeSum, shoeRun].every(isNum) || ![score, shoes, kills, bonus, lifeSum, shoeRun].every(isInt) || score < 1) return null;
  if (shoeRun < shoes) return null;
  if (bonus % 50 !== 0) return null;                                // alla bonusar i spelet är jämna femtiotal
  if (playTime < MIN_PLAY_TIME || playTime > HK_MAX_PLAY_TIME || playTime > elapsed + 3) return null;

  // wins = banor som är avklarade (index i spelets banlista), partial = banan man var på när liven tog slut (-1 = ingen)
  if (!Array.isArray(wins) || wins.length > HK_LEVELS.length || !wins.every(i => Number.isInteger(i) && i >= 0 && i < HK_LEVELS.length)) return null;
  if (new Set(wins).size !== wins.length) return null;
  const partial = b.partial === undefined || b.partial === null ? -1 : b.partial;
  if (!Number.isInteger(partial) || partial < -1 || partial >= HK_LEVELS.length || wins.includes(partial)) return null;
  const played = partial >= 0 ? [...wins, partial] : wins;
  if (!played.length) return null;

  // Livsbonusen: 200 per liv kvar vid varje avklarad bana; man har minst ett liv kvar för att kunna vinna.
  if (lifeSum < wins.length || lifeSum > HK_MAX_LIVES * wins.length) return null;

  const sum = (list, key) => list.reduce((n, i) => n + HK_LEVELS[i][key], 0);
  if (shoes > sum(played, 'shoes')) return null;
  if (kills > sum(played, 'kills')) return null;
  // Bonus: banans egna bonusar + 1000 var hundrade hästsko (när man redan har max antal liv).
  if (bonus > sum(played, 'bonus') + 1000 * Math.floor(shoeRun / 100)) return null;

  // Tid: varje avklarad bana tar minst sin snabbaste tänkbara tid, och man kan inte samla fortare än man hinner springa.
  if (playTime < sum(wins, 'minSecs')) return null;
  if (shoeRun > HK_MAX_SHOES_PER_SEC * playTime + 5 || kills > HK_MAX_KILLS_PER_SEC * playTime + 5) return null;

  if (score !== 100 * shoes + 50 * kills + bonus + 500 * wins.length + 200 * lifeSum) return null;   // spelets formel
  return { score, playTime };
}

// ---- Namn ----
// Ord som inte får förekomma någonstans i namnet (även med siffror som bokstäver, t.ex. "n1gg3r").
const BLOCK_ANYWHERE = ['nigger', 'nigga', 'neger', 'faggot', 'hitler', 'nazi', 'siegheil', 'fitta', 'cunt', 'rapist', 'pedofil', 'pedophile', 'kukhuvud', 'horunge'];
// Korta ord som bara stoppas som hela ord, så att t.ex. "Stefan" och "Kukka" fungerar.
const BLOCK_WORD = ['kuk', 'hora', 'fag', 'fuck', 'shit', 'cock', 'dick', 'whore', 'slut', 'bög', 'mongo', 'jävla', 'javla', 'fan', 'skit'];
const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '!': 'i' };

// Dubbla bokstäver blir en ("fuuck" -> "fuck"). Samma sak görs med listorna, så "nigger" -> "niger".
const collapse = s => s.replace(/(.)\1+/gu, '$1');
// Från de långa orden tas bara de med minst fem bokstäver kvar efter hopslagningen: korta som "fita"
// (fitta) skulle annars stoppa vanliga namn.
const BLOCK_ANYWHERE_COLLAPSED = [...new Set(BLOCK_ANYWHERE.map(collapse))].filter(w => w.length >= 5);
const BLOCK_WORD_COLLAPSED = new Set(BLOCK_WORD.map(collapse));
const BLOCK_WORD_SET = new Set(BLOCK_WORD);
// Bara latinska bokstäver (A-Z samt Latin-1 och Latin Extended-A, utan × och ÷: åäö, é, ü, ñ, ø ...),
// siffror, mellanslag och _ . - ! ? '. Inga andra skriftsystem, så att kyrilliska "і" och liknande
// tecken inte kan smyga förbi ordlistan. (Fullbredds-tecken görs om till vanliga av NFKC innan.)
const NAME_OK = /^[A-Za-z0-9\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u017F _.\-!?']+$/;

function fold(s) { return s.normalize('NFD').replace(/\p{M}/gu, ''); }
function leet(s) { return [...s].map(c => LEET[c] || c).join(''); }

export function cleanName(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Skriv ett namn.' };
  const value = raw.normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .replace(/\s+/g, ' ').trim();
  if (value.length < 2) return { ok: false, error: 'Namnet måste vara minst 2 tecken.' };
  if (value.length > 16) return { ok: false, error: 'Namnet får vara högst 16 tecken.' };
  if (!NAME_OK.test(value)) return { ok: false, error: 'Använd bara bokstäver, siffror och - _ . ! ?' };
  if (/https?|www\.|\.(com|se|net|org)\b/i.test(value)) return { ok: false, error: 'Inga länkar i namnet.' };
  const lower = value.toLowerCase();
  const bad = () => ({ ok: false, error: 'Välj ett annat namn.' });

  // 1. Långa ord var som helst i namnet, utan mellanslag och skiljetecken ("n i g g e r"), med och utan accenter
  //    och med dubbla bokstäver hopslagna ("niiigger").
  for (const form of [lower, fold(lower)]) {
    const squashed = leet(form).replace(/[^a-zåäö]/g, '');
    const squashedC = collapse(squashed);
    if (BLOCK_ANYWHERE.some(w => squashed.includes(w)) || BLOCK_ANYWHERE_COLLAPSED.some(w => squashedC.includes(w))) return bad();
  }

  // 2. Korta ord stoppas bara som hela ord. Enstaka bokstäver i rad räknas som ett ord ("f u c k", "f.u.c.k"),
  //    och varje ord kollas både som det står och med dubbla bokstäver hopslagna ("fuuck").
  for (const form of [lower, fold(lower)]) {
    const words = [];
    let run = '';
    for (const tok of form.split(/[^a-z0-9åäöüéèàáâêëïíóôõúñçøæ]+/).filter(Boolean)) {
      if ([...tok].length === 1) { run += tok; continue; }
      if (run) { words.push(run); run = ''; }
      words.push(tok);
    }
    if (run) words.push(run);
    for (const w0 of words) {
      const w = leet(w0);
      if (BLOCK_WORD_SET.has(w) || BLOCK_WORD_COLLAPSED.has(collapse(w))) return bad();
    }
  }
  return { ok: true, value, key: lower };
}

// ---- Signerade biljetter för spelomgångar ----

const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function hmac(secret, data) {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
// Biljetten bär spelet (g), så att en biljett från ett spel inte går att använda i ett annat.
async function makeToken(secret, game) {
  const id = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const payload = b64url(enc.encode(JSON.stringify({ id, t: Date.now(), g: game })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(payload));
  return `${payload}.${b64url(new Uint8Array(sig))}`;
}
async function readToken(secret, token) {
  if (typeof token !== 'string' || token.length > 300) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(sig), enc.encode(payload));
    if (!ok) return null;
    const run = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
    if (!run || typeof run.id !== 'string' || typeof run.t !== 'number' || run.t > Date.now() + 5000) return null;
    if (run.g === undefined) run.g = DEFAULT_GAME;   // biljetter från före flerspelsstödet var alltid Turbogalopp
    return GAMES.includes(run.g) ? run : null;
  } catch {
    return null;
  }
}
