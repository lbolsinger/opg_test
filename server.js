// ===== server/10_api.js =====
// The web app's logic. Pure: takes a `store` (see 11_store_sheets.js / test/memstore.js) and a request object.
// The engine never leaves the server, and the seed is never sent to the player, so scores cannot be faked:
// a player can only send decisions, and the server computes everything else by replaying the game.
const ENGINE_VERSION = '2.1.0';
const N_GAME_ROUNDS = 6;
const SCENARIO_CHOICES = ['base', 'inflation', 'cat', 'both'];

function cleanName(s) { return String(s || '').replace(/[^\w .'-]/g, '').trim().slice(0, 30) || 'Anonymous'; }

// Rebuild a game from its seed and saved submissions. The game is a deterministic function of these.
function rebuildGame(game, subs) {
  const g = new Game({ seed: game.seed, scenario: game.scenario, n_rounds: N_GAME_ROUNDS });
  subs.slice().sort((a, b) => a.round - b.round).forEach((s) => {
    g.openRound();
    g.closeRound({ premium: Float64Array.from(s.premium), nb_discount: s.nb_discount, ultimates: s.ultimates });
  });
  return g;
}

function publicStatus(game, g) {
  return { game_id: game.game_id, name: game.name, scenario_label: game.scenario, rounds_total: N_GAME_ROUNDS,
    rounds_done: g.rounds.length, status: game.status, avg_grade: game.avg_grade };
}

function roundPayload(g) {
  const book = g.openRound();
  return { round: book.round, reserve_years: book.reserve_years.map((y) => BASE_YEAR + y), pack: makePack(g, book) };
}

function authenticate(store, req) {
  const game = store.getGame(req.game_id);
  if (!game || !req.token || store.hash(String(req.token)) !== game.token_hash) throw new Error('unknown game or wrong token');
  return game;
}

function validateSubmission(book, req) {
  const prem = req.premiums;
  if (!Array.isArray(prem) || prem.length !== book.uid.length) throw new Error('expected ' + book.uid.length + ' premiums, got ' + (Array.isArray(prem) ? prem.length : 'none'));
  if (!prem.every((v) => typeof v === 'number' && isFinite(v) && v > 0 && v < 1e6)) throw new Error('every premium must be a number between 0 and 1,000,000');
  const nb = req.nb_discount === undefined ? 0 : Number(req.nb_discount);
  if (!(nb >= -0.5 && nb <= 0.5)) throw new Error('nb_discount must be between -0.5 and 0.5');
  const ult = req.ultimates;
  if (!Array.isArray(ult) || ult.length !== 3 || !ult.every((v) => typeof v === 'number' && isFinite(v) && v > 0)) throw new Error('send 3 ultimate-loss estimates (oldest policy year first)');
  return { premium: prem.map((v) => Math.round(v * 100) / 100), nb_discount: nb, ultimates: ult };
}

function handleRequest(store, req) {
  try {
    if (!req || typeof req !== 'object') throw new Error('bad request');
    if (req.action === 'leaderboard') return { ok: true, leaderboard: store.leaderboard(Math.min(Number(req.limit) || 25, 100)) };

    if (req.action === 'new_game') {
      let scenario = req.scenario;
      if (!scenario || scenario === 'random') scenario = SCENARIO_CHOICES[Math.floor(Math.random() * SCENARIO_CHOICES.length)];
      if (SCENARIO_CHOICES.indexOf(scenario) < 0) throw new Error('unknown scenario');
      const token = store.randomToken();
      const game = { game_id: store.randomToken().slice(0, 10), token_hash: store.hash(token), name: cleanName(req.name),
        seed: Math.floor(Math.random() * 2147483647), scenario, engine_version: ENGINE_VERSION, created: store.now(),
        status: 'in_progress', rounds_done: 0, sum_grade: 0, avg_grade: 0 };
      store.putGame(game);
      const g = rebuildGame(game, []);
      return Object.assign({ ok: true, token }, publicStatus(game, g), roundPayload(g));
    }

    const game = authenticate(store, req);
    if (game.engine_version !== ENGINE_VERSION) throw new Error('this game was created with engine ' + game.engine_version);
    const subs = store.getSubs(game.game_id);
    const g = rebuildGame(game, subs);

    if (req.action === 'get_round') {
      if (game.status !== 'in_progress') return Object.assign({ ok: true, finished: true }, publicStatus(game, g), { review: g.rounds.length ? reviewRound(g).text : [] });
      return Object.assign({ ok: true }, publicStatus(game, g), roundPayload(g));
    }

    if (req.action === 'submit') {
      if (game.status !== 'in_progress') throw new Error('this game is finished');
      const book = g.openRound();
      const sub = validateSubmission(book, req);
      g.closeRound(sub);
      const rs = g.rounds[g.rounds.length - 1];
      store.addSub(game.game_id, { round: book.round, nb_discount: sub.nb_discount, ultimates: sub.ultimates, premium: sub.premium });
      game.rounds_done = g.rounds.length; game.sum_grade += rs.grade;
      game.avg_grade = Math.round(game.sum_grade / N_GAME_ROUNDS * 10) / 10;       // unplayed rounds count as zero
      if (rs.insolvent) game.status = 'insolvent'; else if (game.rounds_done >= N_GAME_ROUNDS) game.status = 'completed';
      store.putGame(game);
      if (game.status !== 'in_progress') store.refreshLeaderboard();
      const out = Object.assign({ ok: true, review: reviewRound(g).text, round_score: rs }, publicStatus(game, g));
      if (game.status === 'in_progress') Object.assign(out, roundPayload(g));
      else out.finished = true;
      return out;
    }
    throw new Error('unknown action');
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// ===== server/11_store_sheets.js =====
// Apps Script only: storage in the spreadsheet this script is bound to (keep it private; only you can open it).
// Sheets: Games (one row per game), Subs (one row per submitted round), Leaderboard (public copy you may publish).
const GAME_COLS = ['game_id', 'token_hash', 'name', 'seed', 'scenario', 'engine_version', 'created', 'status', 'rounds_done', 'sum_grade', 'avg_grade'];
const SUB_CHUNK = 40000;      // a cell holds at most 50,000 characters
const SUB_MAX_CHUNKS = 6;

function sheetsStore() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = (name, header) => {
    let s = ss.getSheetByName(name);
    if (!s) { s = ss.insertSheet(name); s.getRange(1, 1, 1, header.length).setValues([header]); }
    return s;
  };
  const games = sheet('Games', GAME_COLS);
  const subs = sheet('Subs', ['game_id', 'round', 'nb_discount', 'ultimates', 'n_chunks'].concat(Array.from({ length: SUB_MAX_CHUNKS }, (_, i) => 'chunk' + (i + 1))));
  const board = sheet('Leaderboard', ['rank', 'name', 'scenario', 'rounds_played', 'status', 'avg_grade', 'date']);
  const findRow = (sh, id) => {
    const n = sh.getLastRow(); if (n < 2) return -1;
    const ids = sh.getRange(2, 1, n - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) if (ids[i][0] === id) return i + 2;
    return -1;
  };
  const allGames = () => {
    const n = games.getLastRow(); if (n < 2) return [];
    return games.getRange(2, 1, n - 1, GAME_COLS.length).getValues().map((r) => { const o = {}; GAME_COLS.forEach((c, i) => (o[c] = r[i])); return o; });
  };
  return {
    now() { return new Date().toISOString(); },
    randomToken() { return Utilities.getUuid().replace(/-/g, ''); },
    hash(s) {
      return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s).map((b) => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
    },
    getGame(id) {
      const r = findRow(games, id); if (r < 0) return null;
      const v = games.getRange(r, 1, 1, GAME_COLS.length).getValues()[0], o = {};
      GAME_COLS.forEach((c, i) => (o[c] = v[i])); return o;
    },
    putGame(g) {
      const row = GAME_COLS.map((c) => g[c]);
      const r = findRow(games, g.game_id);
      if (r < 0) games.appendRow(row); else games.getRange(r, 1, 1, GAME_COLS.length).setValues([row]);
    },
    getSubs(id) {
      const n = subs.getLastRow(); if (n < 2) return [];
      const ids = subs.getRange(2, 1, n - 1, 1).getValues(), out = [];
      for (let i = 0; i < ids.length; i++) if (ids[i][0] === id) {
        const v = subs.getRange(i + 2, 1, 1, 5 + SUB_MAX_CHUNKS).getValues()[0];
        const text = v.slice(5, 5 + Number(v[4])).join('');
        out.push({ round: Number(v[1]), nb_discount: Number(v[2]), ultimates: JSON.parse(v[3]), premium: text.split(',').map(Number) });
      }
      return out;
    },
    addSub(id, s) {
      const text = s.premium.join(','), chunks = [];
      for (let i = 0; i < text.length; i += SUB_CHUNK) chunks.push(text.slice(i, i + SUB_CHUNK));
      if (chunks.length > SUB_MAX_CHUNKS) throw new Error('submission too large');
      while (chunks.length < SUB_MAX_CHUNKS) chunks.push('');
      subs.appendRow([id, s.round, s.nb_discount, JSON.stringify(s.ultimates), Math.max(1, Math.ceil(text.length / SUB_CHUNK))].concat(chunks));
    },
    leaderboard(limit) {
      return allGames().filter((g) => g.status !== 'in_progress').sort((a, b) => b.avg_grade - a.avg_grade).slice(0, limit)
        .map((g, i) => ({ rank: i + 1, name: g.name, scenario: g.scenario, rounds_played: g.rounds_done, status: g.status, avg_grade: g.avg_grade, date: String(g.created).slice(0, 10) }));
    },
    refreshLeaderboard() {
      const rows = this.leaderboard(100).map((r) => [r.rank, r.name, r.scenario, r.rounds_played, r.status, r.avg_grade, r.date]);
      if (board.getLastRow() > 1) board.getRange(2, 1, board.getLastRow() - 1, 7).clearContent();
      if (rows.length) board.getRange(2, 1, rows.length, 7).setValues(rows);
    },
  };
}

// ---- web app entry points ---------------------------------------------------------------------------------------
function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);                       // one request at a time keeps the sheets consistent
  try {
    const out = handleRequest(sheetsStore(), JSON.parse(e.postData.contents));
    return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
  } finally { lock.releaseLock(); }
}
function doGet() {
  const out = handleRequest(sheetsStore(), { action: 'leaderboard', limit: 50 });
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
