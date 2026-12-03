// ===== client/20_client.js =====
// Runs inside the PLAYER'S copy of the template sheet. It holds no game logic: it sends decisions to the web app and
// writes back what comes in. Paste into the template's Apps Script editor, set the web app URL on the Settings sheet.
//
// Settings sheet (column B):  1 web app URL | 2 player name | 3 scenario (random/base/inflation/cat/both)
//   4 game id (auto) | 5 token (auto) | 6 round (auto) | 7 status (auto) | 8 new-business discount (player)
//   9 default premium formula, with {row} for the row number, e.g.  =VLOOKUP(B{row},Pricing!$A$5:$C$34,3,FALSE)
// Submission sheet: row 1 headers; rows 2..n: A uid | B segment | C previous premium | D NEW PREMIUM (player's formulas)
// Reserves sheet: B2:B4 = the player's estimates of ultimate losses for the three policy years named in A2:A4.
const CFG = { url: 1, name: 2, scenario: 3, gameId: 4, token: 5, round: 6, status: 7, nb: 8, formula: 9 };

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Actuary Game')
    .addItem('Start new game', 'startGame').addItem('Submit this round', 'submitRound')
    .addItem('Reload this round\'s data', 'reloadRound').addItem('Show leaderboard', 'showLeaderboard').addToUi();
}

function setting_(n) { return SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Settings').getRange(n, 2).getValue(); }
function setSetting_(n, v) { SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Settings').getRange(n, 2).setValue(v); }
function say_(msg) { SpreadsheetApp.getUi().alert(msg); }

function call_(payload) {
  const resp = UrlFetchApp.fetch(String(setting_(CFG.url)), { method: 'post', contentType: 'application/json',
    payload: JSON.stringify(payload), muteHttpExceptions: true });
  const out = JSON.parse(resp.getContentText());
  if (!out.ok) throw new Error(out.error);
  return out;
}

function writeTable_(name, table) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  sh.clear();
  sh.getRange(1, 1, 1, table.header.length).setValues([table.header]);
  const CH = 5000;
  for (let i = 0; i < table.rows.length; i += CH) {
    const part = table.rows.slice(i, i + CH);
    sh.getRange(i + 2, 1, part.length, table.header.length).setValues(part);
  }
}

function writePayload_(res) {
  const pk = res.pack, names = { policies: 'Policies', offers: 'Offers', claims: 'Claims', book: 'Book', news: 'News', meta: 'Meta' };
  Object.keys(names).forEach((k) => writeTable_(names[k], pk[k]));
  // Submission sheet: one row per renewing policy; column D gets the player's default premium formula
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sub = ss.getSheetByName('Submission') || ss.insertSheet('Submission');
  const n = pk.book.rows.length;
  sub.getRange(1, 1, 1, 4).setValues([['uid', 'segment', 'previous_premium', 'NEW PREMIUM']]);
  if (sub.getLastRow() > 1) sub.getRange(2, 1, sub.getLastRow() - 1, 4).clearContent();
  if (n > 0) {
    const f = String(setting_(CFG.formula) || '');
    const rows = pk.book.rows.map((r, i) => [r[0], r[6], r[8], f ? f.replace(/\{row\}/g, i + 2) : r[8]]);
    sub.getRange(2, 1, n, 4).setValues(rows);
  }
  const rs = ss.getSheetByName('Reserves') || ss.insertSheet('Reserves');
  rs.getRange(1, 1, 1, 2).setValues([['policy_year', 'your estimate of ultimate losses']]);
  rs.getRange(2, 1, 3, 1).setValues(res.reserve_years.map((y) => [y]));
  setSetting_(CFG.round, res.round);
  setSetting_(CFG.status, res.status);
}

function startGame() {
  const res = call_({ action: 'new_game', name: setting_(CFG.name), scenario: setting_(CFG.scenario) || 'random' });
  setSetting_(CFG.gameId, res.game_id); setSetting_(CFG.token, res.token);
  writePayload_(res);
  say_('Game started. Round 1 data is loaded. Fill in the Submission sheet, then choose Submit this round.');
}

function reloadRound() {
  const res = call_({ action: 'get_round', game_id: setting_(CFG.gameId), token: setting_(CFG.token) });
  if (res.finished) { say_('This game is finished.'); return; }
  writePayload_(res);
}

function submitRound() {
  const ss = SpreadsheetApp.getActiveSpreadsheet(), sub = ss.getSheetByName('Submission');
  const n = sub.getLastRow() - 1;
  const premiums = n > 0 ? sub.getRange(2, 4, n, 1).getValues().map((r) => Number(r[0])) : [];
  if (premiums.some((v) => !isFinite(v) || v <= 0)) { say_('Every row of NEW PREMIUM must be a positive number.'); return; }
  const ult = ss.getSheetByName('Reserves').getRange(2, 2, 3, 1).getValues().map((r) => Number(r[0]));
  const res = call_({ action: 'submit', game_id: setting_(CFG.gameId), token: setting_(CFG.token), premiums,
    nb_discount: Number(setting_(CFG.nb) || 0), ultimates: ult });
  const hist = ss.getSheetByName('History') || ss.insertSheet('History');
  if (hist.getLastRow() === 0) hist.getRange(1, 1, 1, 8).setValues([['round', 'grade', 'bottom_line', 'topline', 'profit_score', 'reserve_score', 'margin', 'market_share']]);
  const s = res.round_score;
  hist.getRange(hist.getLastRow() + 1, 1, 1, 8).setValues([[s.round, s.grade, s.bottom, s.top, s.profit, s.reserve_acc, s.margin_actual, s.share]]);
  const rv = ss.getSheetByName('Results') || ss.insertSheet('Results');
  rv.clear(); rv.getRange(1, 1, res.review.length, 1).setValues(res.review.map((l) => [l]));
  if (res.finished) { setSetting_(CFG.status, res.status); say_('Game over (' + res.status + '). Average grade ' + res.avg_grade + '. See the Results sheet.'); return; }
  writePayload_(res);
  say_('Round graded: ' + Math.round(s.grade) + '. See Results and History. Round ' + res.round + ' data is loaded.');
}

function showLeaderboard() {
  const res = call_({ action: 'leaderboard', limit: 25 });
  say_(res.leaderboard.map((r) => r.rank + '. ' + r.name + '  ' + r.avg_grade + '  (' + r.status + ')').join('\n') || 'No finished games yet.');
}
