// ===== src/01_rng.js =====
// Seedable random numbers (sfc32). A stream is identified by a list of integers, like numpy's default_rng([seed, k]).
function mix32(a) {
  a = (a + 0x9e3779b9) | 0;
  let t = a ^ (a >>> 16);
  t = Math.imul(t, 0x21f0aaad); t ^= t >>> 15;
  t = Math.imul(t, 0x735a2d97); t ^= t >>> 15;
  return t >>> 0;
}

function makeRng(keys) {
  let h = 0x12345678;
  for (let i = 0; i < keys.length; i++) h = mix32((h ^ mix32(keys[i] | 0)) | 0);
  let a = mix32(h), b = mix32(h + 1), c = mix32(h + 2), d = mix32(h + 3);
  function random() {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  }
  for (let i = 0; i < 20; i++) random();
  const rng = {
    random,
    int(n) { return Math.floor(random() * n); },
    normal() { return Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random()); },
    // gamma with the given shape and mean 1 (shape >= 1), Marsaglia-Tsang
    gammaMean1(shape) {
      const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
      for (;;) {
        let x, v;
        do { x = rng.normal(); v = 1 + c * x; } while (v <= 0);
        v = v * v * v;
        const u = random();
        if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v / shape;
      }
    },
    // index drawn with the given (unnormalised) weights
    choice(weights) {
      let tot = 0;
      for (let i = 0; i < weights.length; i++) tot += weights[i];
      let u = random() * tot;
      for (let i = 0; i < weights.length; i++) { u -= weights[i]; if (u < 0) return i; }
      return weights.length - 1;
    },
    poisson(lam) { return poissonFromUniform(random(), lam); },
  };
  return rng;
}

// Poisson draw by inverting the cdf with a given uniform number (same u -> counts only rise when lam rises).
function poissonFromUniform(u, lam, kmax) {
  kmax = kmax || 10;
  let p = Math.exp(-lam), cdf = p, k = 0;
  for (let j = 1; j <= kmax; j++) {
    if (u > cdf) k++;
    p = p * lam / j;
    cdf += p;
  }
  return k;
}

// ===== src/02_config.js =====
// Tunable numbers and lookup tables (mirror of actuary/config.py).
const N_COMPANIES = 6;   // company 0 is the player's slot; companies 1-5 are bots
const N_CELLS = 30;      // 5 age bands x 2 genders x 3 accident bins; cell = band*6 + gender*3 + acc
const AGE_LO = [16, 25, 35, 50, 65];      // rating bands used by the bot companies (cells); the true risk is smoother than this
const MIN_AGE = 16, MAX_AGE = 110;      // nobody gets near the cap: the table kills them first
const GENDER_REL = [1.12, 0.90];

// True claim frequency by single year of age, relative to the average (straight lines between these points).
const AGE_CURVE = [[16, 1.95], [18, 1.75], [21, 1.45], [25, 1.15], [30, 1.05], [40, 0.92], [50, 0.85], [60, 0.85], [70, 0.95], [80, 1.15], [90, 1.40], [100, 1.60]];
function ageRel(age) {
  if (age <= AGE_CURVE[0][0]) return AGE_CURVE[0][1];
  for (let k = 1; k < AGE_CURVE.length; k++) {
    if (age <= AGE_CURVE[k][0]) {
      const [x0, y0] = AGE_CURVE[k - 1], [x1, y1] = AGE_CURVE[k];
      return y0 + (y1 - y0) * (age - x0) / (x1 - x0);
    }
  }
  return AGE_CURVE[AGE_CURVE.length - 1][1];
}

// Deaths: the SOA's Standard Ultimate Life Table (Makeham: force of mortality A + B c^x, the same for everyone).
const SULT = { A: 0.00022, B: 0.0000027, c: 1.124 };
function deathProb(age) {         // probability of dying within a year, q_x = 1 - exp(-integral of the force over the year)
  return 1 - Math.exp(-(SULT.A + SULT.B * Math.pow(SULT.c, age) * (SULT.c - 1) / Math.log(SULT.c)));
}

// New drivers: mostly 16, some licensed later in life. Weights by age at the start of their first policy year.
const ENTRY_AGES = (() => {
  const w = new Array(MAX_AGE + 1).fill(0);
  w[16] = 0.60; w[17] = 0.10; w[18] = 0.07; w[19] = 0.03;
  for (let a = 20; a <= 24; a++) w[a] = 0.02;
  for (let a = 25; a <= 34; a++) w[a] = 0.006;
  for (let a = 35; a <= 50; a++) w[a] = 0.04 / 16;
  return w;
})();

// Drivers who leave for reasons other than death: some move away or stop early, and older drivers give up their licences.
// (This is the one thing here that is not the life table.) Together with deaths this is what the new drivers replace.
const QUIT = { base: 0.005, per_year_over_70: 0.012, cap: 0.35 };
function quitProb(age) { return 1 - (1 - QUIT.base) * (1 - Math.min(QUIT.cap, QUIT.per_year_over_70 * Math.max(0, age - 70))); }

// The age mix of a market that has been fed by those new drivers and thinned by deaths and quitting for a long time.
// The game starts there, so the mix stays steady: new drivers replace the people who leave, year after year.
const STATIONARY_AGES = (() => {
  const pmf = new Array(MAX_AGE + 1).fill(0);
  for (let a = MIN_AGE; a <= MAX_AGE; a++) {
    let s = ENTRY_AGES[a];
    for (let x = a; x <= MAX_AGE && s > 0; x++) { pmf[x] += s; s *= (1 - deathProb(x)) * (1 - quitProb(x)); }
  }
  const tot = pmf.reduce((u, v) => u + v, 0);
  return pmf.map((v) => v / tot);
})();
const cdfOf = (pmf) => { let a = 0; return pmf.map((v) => (a += v)); };
const STATIONARY_CDF = cdfOf(STATIONARY_AGES), ENTRY_CDF = cdfOf(ENTRY_AGES);
function ageFromCdf(cdf, u) { let k = 0; while (k < cdf.length - 1 && u >= cdf[k]) k++; return k; }
const STATIONARY_BAND_SHARE = (() => {
  const s = [0, 0, 0, 0, 0];
  STATIONARY_AGES.forEach((v, a) => { s[ageBand(a)] += v; });
  return s;
})();

function ageBand(age) {      // (hoisted)
  let b = 0;
  for (let i = 1; i < 5; i++) if (age >= AGE_LO[i]) b = i;
  return b;
}

function defaultParams() {
  return {
    n_people: 36000,
    base_freq: 0.07, frailty_shape: 4.0, sev_mean: 6500.0, sev_sigma: 1.0,
    sales_season: [0.80, 0.85, 0.95, 1.00, 1.05, 1.15, 1.20, 1.15, 1.05, 0.95, 0.90, 0.95],
    claim_season: [1.25, 1.20, 1.00, 0.90, 0.85, 0.85, 0.90, 0.90, 0.95, 1.00, 1.05, 1.15],
    report_lag: [[0, 1, 2, 3, 6, 12], [0.40, 0.25, 0.15, 0.10, 0.06, 0.04]],
    pay_lag: [[1, 3, 6, 9, 12, 18, 24], [0.25, 0.25, 0.20, 0.12, 0.10, 0.05, 0.03]],
    n_dev: 6,
    infl_mean: 0.03, infl_ar: 0.5, infl_sd: 0.012,
    expense: 0.25, capital_pct: 0.25,
     shop_base: 0.15, shop_x: 2.5, n_quotes: 3,
    lapse_alpha: -3.0, lapse_loyal: 1.0, lapse_x: 1.0, lapse_y: 1.5,
    beta0: 8.0, rating_gamma: 1.5, rating_mode: 'monotonic',
    profit_lo: -0.15, profit_band_lo: 0.05, profit_band_hi: 0.10, profit_cap: 0.25,
    share_lo: 0.05, share_hi: 0.25, res_tol: 0.20,
  };
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// ===== src/03_events.js =====
// Scenario events as DATA (mirror of actuary/events.py).
function eventSpec(o) {
  return Object.assign({ name: '', freq_mult: [1, 1], sev_mult: [1, 1], infl_shock: [0, 0], round: null,
    earliest_round: 2, announced: false, prob: 1.0, score_excludes_excess: false }, o);
}
const INFLATION_SHOCK = eventSpec({ name: 'Severity inflation shock', infl_shock: [0.05, 0.20], round: 3, announced: true });
const CATASTROPHE = eventSpec({ name: 'Catastrophe', freq_mult: [1.10, 1.25], sev_mult: [1.05, 1.12], score_excludes_excess: true });
const SCENARIOS = { base: [], inflation: [INFLATION_SHOCK], cat: [CATASTROPHE], both: [INFLATION_SHOCK, CATASTROPHE] };

function eventAnnouncement(e) {
  if (!e.announced) return null;
  const pc = (x) => Math.round(x * 100) + '%';
  return 'Experts expect ' + e.name.toLowerCase() + ' in round ' + e.round + ': claim costs up ' +
    pc(e.forecast_range[0]) + ' to ' + pc(e.forecast_range[1]) + '.';
}

function drawEvents(specs, rng, nHist, nRounds) {
  const draws = specs.map(() => [0, 1, 2, 3, 4].map(() => rng.random()));
  const chosen = [];
  specs.forEach((s, i) => { if (draws[i][0] < s.prob) chosen.push([s, draws[i]]); });
  const used = new Set(), rounds = {};
  chosen.forEach(([s], i) => { if (s.round !== null && s.round <= nRounds) { rounds[i] = s.round; used.add(s.round); } });
  chosen.forEach(([s, d], i) => {
    if (s.round === null) {
      const free = [];
      for (let r = s.earliest_round; r <= nRounds; r++) if (!used.has(r)) free.push(r);
      if (free.length) { rounds[i] = free[Math.floor(d[1] * free.length)]; used.add(rounds[i]); }
    }
  });
  const pick = (rg, u) => rg[0] + u * (rg[1] - rg[0]);
  const events = [];
  chosen.forEach(([s, d], i) => {
    if (!(i in rounds)) return;
    events.push({ name: s.name, round: rounds[i], t: nHist + rounds[i] - 1,
      freq_mult: pick(s.freq_mult, d[2]), sev_mult: pick(s.sev_mult, d[3]), infl_shock: pick(s.infl_shock, d[4]),
      announced: s.announced, forecast_range: s.infl_shock, score_excludes_excess: s.score_excludes_excess });
  });
  return events.sort((a, b) => a.t - b.t);
}

function yearEffects(events, T) {
  const ones = () => new Array(T).fill(1), zeros = () => new Array(T).fill(0);
  const fx = { freq_mult: ones(), sev_mult: ones(), infl_shock: zeros(), excess_divisor: ones(), announced_forecast: zeros() };
  events.forEach((e) => {
    fx.freq_mult[e.t] *= e.freq_mult; fx.sev_mult[e.t] *= e.sev_mult; fx.infl_shock[e.t] += e.infl_shock;
    if (e.score_excludes_excess) fx.excess_divisor[e.t] *= e.freq_mult * e.sev_mult;
    if (e.announced) fx.announced_forecast[e.t] += 0.5 * (e.forecast_range[0] + e.forecast_range[1]);
  });
  return fx;
}

// ===== src/04_scoring.js =====
// Grading a round (mirror of actuary/scoring.py).
function profitScore(m, p) {
  if (m < p.profit_band_lo) return 100 * clamp((m - p.profit_lo) / (p.profit_band_lo - p.profit_lo), 0, 1);
  if (m <= p.profit_band_hi) return 100;
  return 100 - 50 * clamp((m - p.profit_band_hi) / (p.profit_cap - p.profit_band_hi), 0, 1);
}
function toplineScore(share, margin, p) {
  const s = 100 * clamp((share - p.share_lo) / (p.share_hi - p.share_lo), 0, 1);
  return margin < -0.10 ? s * 0.5 : s;
}
function reserveScore(err, p) { return 100 * Math.max(0, 1 - err / p.res_tol); }

function scoreRound(roundNo, t, margin, marginActual, events, share, reserveError, insolvent, p) {
  const profit = profitScore(margin, p), reserve = reserveScore(reserveError, p);
  let bottom = 0.7 * profit + 0.3 * reserve, top = toplineScore(share, margin, p);
  if (insolvent) { bottom = 0; top = 0; }
  return { round: roundNo, t, margin, margin_actual: marginActual, events, share, profit, reserve_acc: reserve,
    bottom, top, grade: (2 / 3) * bottom + (1 / 3) * top, insolvent: !!insolvent };
}

// ===== src/05_strategies.js =====
// How each company sets its rates (mirror of actuary/strategies.py).
function strategy(o) {
  return Object.assign({ name: '', kind: 'flat', margin: 0.05, noise_sd: 0.03, uses_forecast: false,
    reacts_to_results: false, reserve_bias: 0, reserve_noise: 0, nb_discount: 0 }, o);
}
const BOTS = [
  strategy({ name: 'Flat Fred', kind: 'flat', margin: 0.05, noise_sd: 0.03, reacts_to_results: true }),
  strategy({ name: 'Clean Record', kind: 'clean', margin: 0.07, noise_sd: 0.03, reacts_to_results: true }),
  strategy({ name: 'Full Cost', kind: 'full', margin: 0.07, noise_sd: 0.05 }),
  strategy({ name: 'Optimizer', kind: 'optimizer', margin: 0.07, noise_sd: 0.05 }),
  strategy({ name: 'Wildcard', kind: 'wild', margin: 0.06, noise_sd: 0.10 }),
];
const LEGACY_IN_HISTORY = strategy({ name: 'You (legacy)', kind: 'flat', margin: 0.06, noise_sd: 0.03, reacts_to_results: true });
const PLAYERS = {
  legacy: strategy({ name: 'legacy', kind: 'flat', margin: 0.06, reserve_bias: -0.08, reserve_noise: 0.03 }),
  skilled: strategy({ name: 'skilled', kind: 'full', margin: 0.07, uses_forecast: true, reserve_bias: 0.01, reserve_noise: 0.02 }),
  skilled_noforecast: strategy({ name: 'skilled_noforecast', kind: 'full', margin: 0.07, reserve_bias: 0.01, reserve_noise: 0.02 }),
  chaser: strategy({ name: 'chaser', kind: 'full', margin: 0.07, uses_forecast: true, reacts_to_results: true, reserve_bias: 0.01, reserve_noise: 0.02 }),
  aggressive: strategy({ name: 'aggressive', kind: 'full', margin: -0.04, uses_forecast: true, reserve_bias: 0.01, reserve_noise: 0.02 }),
  greedy: strategy({ name: 'greedy', kind: 'full', margin: 0.25, uses_forecast: true, reserve_bias: 0.01, reserve_noise: 0.02 }),
};

function createCompany(strat, rngNoise, seed, companyNo) {
  const noise = new Float64Array(N_CELLS);
  for (let i = 0; i < N_CELLS; i++) noise[i] = Math.exp(strat.noise_sd * rngNoise.normal());
  return { strategy: strat, noise, scalar_noise: Math.exp(strat.noise_sd * rngNoise.normal()),
    rng: makeRng([seed, 5, companyNo]), prev_table: null, rating: 0.5, insolvent: false, cum_result: 0, capital: 0,
    last_ulr: null };
}

// The 30 premiums a company files for this year.
function priceTable(st, ctx, p) {
  const s = st.strategy;
  const denom = 1 - p.expense - s.margin;
  const infl = ctx.forecast_infl + (s.uses_forecast ? ctx.announced_forecast : 0);
  const sev = ctx.sev_base * (1 + infl);
  let catchUp = 1;
  if (s.reacts_to_results && st.last_ulr !== null) catchUp = 1 + clamp(Math.sqrt(st.last_ulr / denom) - 1, -0.03, 0.08);
  const out = new Float64Array(N_CELLS);
  const cost = (c) => ctx.freq[c] * sev;
  for (let c = 0; c < N_CELLS; c++) {
    let v;
    if (s.kind === 'flat') {
      v = st.prev_table === null ? ctx.avg_freq * sev / denom * st.scalar_noise : st.prev_table[c] * (1 + ctx.last_obs_infl) * catchUp;
    } else if (s.kind === 'clean') {
      v = st.prev_table === null ? ctx.acc_freq[c % 3] * sev / denom * st.scalar_noise : st.prev_table[c] * (1 + ctx.last_obs_infl) * catchUp;
    } else if (s.kind === 'full') {
      v = cost(c) * st.noise[c] / denom * catchUp;
    } else if (s.kind === 'optimizer') {
      const rel = ctx.beta_cell[c] * st.noise[c] / ctx.beta_avg;
      const markup = clamp(1 + 0.15 * (1 - rel), 0.93, 1.15);
      v = cost(c) * st.noise[c] / denom * markup;
    } else if (s.kind === 'wild') {
      const costRate = cost(c) * st.noise[c] / denom;
      if (st.prev_table === null) v = costRate;
      else {
        const step = st.prev_table[c] * (1 + (st.rng.random() * 0.2 - 0.1));
        v = clamp(0.7 * step + 0.3 * costRate, 0.75 * costRate, 1.5 * costRate);
      }
    } else throw new Error('unknown strategy kind ' + s.kind);
    out[c] = Math.max(v, 100);
  }
  return out;
}

// ===== src/06_population.js =====
// The policyholders (mirror of actuary/population.py).
function createPopulation(n, p) {
  let meanRel = 0;
  STATIONARY_AGES.forEach((v, a) => { meanRel += v * ageRel(a); });
  const pop = {
    n, p,
    base_freq: p.base_freq / (meanRel * ((GENDER_REL[0] + GENDER_REL[1]) / 2)),
    gender: new Int32Array(n), frailty: new Float64Array(n).fill(1), inc_noise: new Float64Array(n),
    loy_noise: new Float64Array(n), beta_eps: new Float64Array(n),
    age: new Int32Array(n), h0: new Int32Array(n), h1: new Int32Array(n), h2: new Int32Array(n),
    tenure: new Int32Array(n), comp: new Int32Array(n), prev_prem: new Float64Array(n),
    entrant: new Uint8Array(n), uid: new Int32Array(n), eff_month: new Int32Array(n), next_uid: 0,
    band: new Int32Array(n), acc: new Int32Array(n), lam: new Float64Array(n), income: new Int32Array(n),
    loyal: new Float64Array(n), beta: new Float64Array(n), cell: new Int32Array(n),
    deaths: [], new_drivers: [],
  };
  return pop;
}

// initial = the starting market (ages from the steady-state mix, some years with a company, some claim history);
// otherwise new drivers (entry ages, no history, no tenure). Each person gets a fresh uid.
function addPeople(pop, idx, rng, initial) {
  const p = pop.p;
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k];
    pop.age[i] = ageFromCdf(initial ? STATIONARY_CDF : ENTRY_CDF, rng.random());
    pop.gender[i] = rng.int(2);
    pop.frailty[i] = rng.gammaMean1(p.frailty_shape);
    pop.inc_noise[i] = rng.normal();
    pop.loy_noise[i] = 0.8 * rng.normal() - 0.3;
    pop.beta_eps[i] = 0.25 * rng.normal();
    const lam = pop.base_freq * ageRel(pop.age[i]) * GENDER_REL[pop.gender[i]] * pop.frailty[i];
    const yearsDriving = Math.max(0, pop.age[i] - MIN_AGE);          // the starting market: nobody has more history than years since 16
    pop.tenure[i] = initial ? Math.min(rng.int(8), yearsDriving) : 0;
    const draw = (yr) => (initial && yearsDriving >= yr ? rng.poisson(lam) : 0);
    pop.h0[i] = draw(1); pop.h1[i] = draw(2); pop.h2[i] = draw(3);
    pop.eff_month[i] = rng.choice(p.sales_season);
    pop.uid[i] = pop.next_uid++;
  }
}

// Everyone gets a year older. Some die (SULT, by age), some quit (move away / give up the licence); new drivers take each vacated place.
function ageOneYear(pop, rngLeave, rngNew) {
  const n = pop.n, leaving = [], isLeaving = new Uint8Array(n);
  let died = 0;
  for (let i = 0; i < n; i++) {
    const dies = rngLeave.random() < deathProb(pop.age[i]);
    const quits = rngLeave.random() < quitProb(pop.age[i]);
    if (dies) died++;
    if (dies || quits || pop.age[i] + 1 > MAX_AGE) { isLeaving[i] = 1; leaving.push(i); } else pop.age[i] += 1;
  }
  addPeople(pop, leaving, rngNew, false);
  pop.entrant = isLeaving;
  pop.deaths.push(died); pop.new_drivers.push(leaving.length);
}

// Recompute everything that depends on age, claim history and tenure.
function derivePopulation(pop) {
  const p = pop.p;
  for (let i = 0; i < pop.n; i++) {
    const band = ageBand(pop.age[i]);
    pop.band[i] = band;
    const acc = Math.min(2, pop.h0[i] + pop.h1[i] + pop.h2[i]);
    pop.acc[i] = acc;
    pop.lam[i] = pop.base_freq * ageRel(pop.age[i]) * GENDER_REL[pop.gender[i]] * pop.frailty[i];
    const score = -Math.pow((pop.age[i] - 50) / 30, 2) * 1.5 + (pop.gender[i] === 0 ? 0.1 : 0) + pop.inc_noise[i];
    pop.income[i] = (score >= -1.2) + (score >= -0.5) + (score >= 0.2) + (score >= 0.8);
    pop.loyal[i] = 0.08 * Math.min(pop.tenure[i], 10) + (band >= 3 ? 0.3 : 0) - 0.2 * acc + pop.loy_noise[i];
    pop.beta[i] = p.beta0 * Math.exp(-0.25 * pop.loyal[i] - 0.12 * (pop.income[i] - 2) + pop.beta_eps[i]);
    pop.cell[i] = band * 6 + pop.gender[i] * 3 + acc;
  }
}

// ===== src/07_market.js =====
// Renewal time (mirror of actuary/market.py): who stays, shops, lapses, and where they go.
// Returns {lapse, joined} (Uint8Arrays). ownPrice: per-person renewal premium of company 0 (or null).
function renewMarket(pop, tables, rating, active, betaMult, rng, p, stats, ownPrice, yearChg) {
  const n = pop.n, activeIds = [];
  for (let c = 0; c < N_COMPANIES; c++) if (active[c]) activeIds.push(c);
  const nActive = activeIds.length;
  const lapse = new Uint8Array(n), joined = new Uint8Array(n);
  const util = new Float64Array(N_COMPANIES), ok = new Uint8Array(N_COMPANIES);
  for (let i = 0; i < n; i++) {
    const comp = pop.comp[i], cell = pop.cell[i], existing = !pop.entrant[i];
    const inDead = !active[comp];
    let priceNow = inDead ? pop.prev_prem[i] : tables[comp][cell];
    if (ownPrice !== null && comp === 0 && !inDead) priceNow = ownPrice[i];
    const x = clamp(Math.log(priceNow / pop.prev_prem[i]), -0.3, 0.5);
    const shopProb = clamp(p.shop_base + p.shop_x * Math.max(x, 0) - 0.05 * pop.loyal[i], 0.05, 0.9);
    const shops = rng.random() < shopProb;
    let best = Infinity;
    for (let q = 0; q < p.n_quotes; q++) {
      const qc = activeIds[rng.int(nActive)];
      if (qc !== comp) best = Math.min(best, tables[qc][cell]);
    }
    const y = shops && isFinite(best) ? clamp(Math.log(priceNow / best), -0.3, 0.5) : 0;
    const loyalty = pop.loyal[i] + (rating[comp] - 0.5);
    const z = p.lapse_alpha - p.lapse_loyal * loyalty + pop.beta[i] * betaMult * (p.lapse_x * x + p.lapse_y * y);
    let lap = rng.random() < 1 / (1 + Math.exp(-z));
    const canMove = inDead ? nActive >= 1 : nActive > 1;
    lap = (lap || inDead) && canMove && existing;
    if (existing && !inDead) {
      yearChg.new[comp] += priceNow; yearChg.old[comp] += pop.prev_prem[i];     // public: each company's average rate change
      const b = x < -0.05 ? 0 : x < 0 ? 1 : x < 0.05 ? 2 : x < 0.10 ? 3 : x < 0.20 ? 4 : 5;
      stats.n[b]++; if (lap) stats.lapse[b]++;
    }
    lapse[i] = lap ? 1 : 0;
    if (lap || !existing) {            // choose a company (lapsers must leave their current one)
      const kappa = pop.beta[i] * betaMult;
      let umax = -Infinity;
      for (let c = 0; c < N_COMPANIES; c++) {
        const pr = tables[c][cell];
        ok[c] = isFinite(pr) && !(c === comp && lap) ? 1 : 0;
        util[c] = ok[c] ? -kappa * Math.log(pr) + p.rating_gamma * rating[c] : -Infinity;
        if (util[c] > umax) umax = util[c];
      }
      let tot = 0;
      for (let c = 0; c < N_COMPANIES; c++) { util[c] = ok[c] ? Math.exp(util[c] - umax) : 0; tot += util[c]; }
      let u = rng.random() * tot, pick = N_COMPANIES - 1;
      for (let c = 0; c < N_COMPANIES; c++) { u -= util[c]; if (u < 0) { pick = c; break; } }
      while (!ok[pick] && pick > 0) pick--;
      pop.comp[i] = pick; joined[i] = 1;
    }
    if (existing && !lap) pop.tenure[i] += 1;
    if (lap) pop.tenure[i] = 0;
  }
  for (let i = 0; i < n; i++) {
    let pr = tables[pop.comp[i]][pop.cell[i]];
    if (ownPrice !== null && pop.comp[i] === 0 && !pop.entrant[i] && !lapse[i]) pr = ownPrice[i];
    pop.prev_prem[i] = pr;
  }
  return { lapse, joined };
}

// ===== src/08_engine.js =====
// The simulation (mirror of actuary/engine.py). Read top to bottom; it follows the game one year at a time.
// Real-player flow:   const g = new Game({seed, scenario}); const book = g.openRound();
//                     g.closeRound({premium: Float64Array, nb_discount: 0.03, reserve_error: 0.05});
// Stand-in flow:      g.playRound()   or   simulate({seed, player, scenario})
function drawFrom(values, probs, u) {
  let tot = 0;
  for (let i = 0; i < probs.length; i++) tot += probs[i];
  let x = u * tot;
  for (let i = 0; i < probs.length; i++) { x -= probs[i]; if (x < 0) return values[i]; }
  return values[values.length - 1];
}
const zeros2 = (a, b) => Array.from({ length: a }, () => new Float64Array(b));

class Game {
  constructor(o) {
    o = o || {};
    const p = this.p = Object.assign(defaultParams(), o.params || {});
    this.seed = o.seed === undefined ? 1 : o.seed;
    this.nHist = o.n_hist || 5; this.nRounds = o.n_rounds || 6;
    this.N = o.n_people || p.n_people; this.T = this.nHist + this.nRounds;
    this.strat = o.player ? PLAYERS[o.player] : PLAYERS.skilled;
    this.realPlayer = !o.player;
    const seed = this.seed, T = this.T, NC = N_COMPANIES;
    this.rngPop = makeRng([seed, 1]); this.rngMkt = makeRng([seed, 2]);
    const rngEco = makeRng([seed, 3]);
    this.rngBot = makeRng([seed, 4]); this.rngRes = makeRng([seed, 6]);
    const rngEvt = makeRng([seed, 7]);

    this.stInfl = new Float64Array(T);
    let s = p.infl_mean;
    for (let t = 0; t < T; t++) { s = p.infl_mean + p.infl_ar * (s - p.infl_mean) + p.infl_sd * rngEco.normal(); this.stInfl[t] = s; }
    this.events = o.events || drawEvents(SCENARIOS[o.scenario || 'base'], rngEvt, this.nHist, this.nRounds);
    this.fx = yearEffects(this.events, T);
    this.infl = new Float64Array(T); this.sevIdx = new Float64Array(T);
    let idx = 1;
    for (let t = 0; t < T; t++) { this.infl[t] = this.stInfl[t] + this.fx.infl_shock[t]; idx *= 1 + this.infl[t]; this.sevIdx[t] = idx; }

    this.pop = createPopulation(this.N, p);
    const all = []; for (let i = 0; i < this.N; i++) all.push(i);
    addPeople(this.pop, all, this.rngPop, true);
    this.cos = [LEGACY_IN_HISTORY].concat(BOTS).map((sx, c) => createCompany(sx, this.rngBot, seed, c));

    this.prem = zeros2(NC, T); this.ult = zeros2(NC, T); this.pol = zeros2(NC, T); this.nClaimsCo = zeros2(NC, T);
    this.paid = Array.from({ length: NC }, () => zeros2(T, p.n_dev));
    this.cntRep = Array.from({ length: NC }, () => zeros2(T, 2));
    this.insolventAt = new Array(NC).fill(-1);
    this.elas = { n: new Array(6).fill(0), lapse: new Array(6).fill(0) };
    this.accN = [0, 0, 0]; this.accClaims = [0, 0, 0];
    this.bandShare = zeros2(T, 5); this.accShare = zeros2(T, 3);
    this.rounds = [];
    this.rcNew = zeros2(NC, T); this.rcOld = zeros2(NC, T);       // per company and year: renewal premiums charged / premiums paid before
    this.recPolicy = {}; this.recOffer = {}; this.recClaim = {};

    const w = p.claim_season;
    this.claimCdf = [];
    for (let e = 0; e < 12; e++) {
      const row = []; let acc = 0;
      for (let k = 0; k < 12; k++) { acc += w[(e + k) % 12]; row.push(acc); }
      this.claimCdf.push(row.map((x) => x / acc));
    }
    this.t = 0; this._open = false;
    for (let h = 0; h < this.nHist; h++) { this._begin(this.t); this._finish(this.t, null); this.t++; }
  }

  get roundNo() { return this.t - this.nHist + 1; }
  get done() { return this.t >= this.T; }

  _begin(t) {
    const p = this.p, pop = this.pop, N = this.N;
    if (t === this.nHist) {                       // the player takes over company 0
      const co0 = this.cos[0];
      co0.strategy = this.strat;
      for (let c = 0; c < N_CELLS; c++) co0.noise[c] = Math.exp(this.strat.noise_sd * this.rngBot.normal());
      co0.scalar_noise = 1.0;
    }
    pop.entrant.fill(0);
    if (t > 0) ageOneYear(pop, this.rngMkt, this.rngPop);
    derivePopulation(pop);
    const cellN = new Float64Array(N_CELLS), cellLam = new Float64Array(N_CELLS), cellBeta = new Float64Array(N_CELLS);
    let sumLam = 0, sumBeta = 0;
    for (let i = 0; i < N; i++) {
      cellN[pop.cell[i]]++; cellLam[pop.cell[i]] += pop.lam[i]; cellBeta[pop.cell[i]] += pop.beta[i];
      sumLam += pop.lam[i]; sumBeta += pop.beta[i];
      this.bandShare[t][pop.band[i]] += 1 / N; this.accShare[t][pop.acc[i]] += 1 / N;
    }
    const avgFreq = sumLam / N, betaAvg = sumBeta / N;
    const accFreq = [0, 1, 2].map((a) => {
      let l = 0, k = 0;
      for (let c = a; c < N_CELLS; c += 3) { l += cellLam[c]; k += cellN[c]; }
      return l / Math.max(k, 1);
    });
    this.ctx = {
      t, avg_freq: avgFreq, beta_avg: betaAvg, acc_freq: accFreq,
      freq: Array.from(cellLam, (l, c) => (cellN[c] > 0 ? l / cellN[c] : avgFreq)),
      beta_cell: Array.from(cellBeta, (b, c) => (cellN[c] > 0 ? b / cellN[c] : betaAvg)),
      sev_base: p.sev_mean * (t === 0 ? 1 : this.sevIdx[t - 1]),
      forecast_infl: p.infl_mean + p.infl_ar * ((t > 0 ? this.stInfl[t - 1] : p.infl_mean) - p.infl_mean),
      announced_forecast: this.fx.announced_forecast[t],
      last_obs_infl: t === 0 ? p.infl_mean : this.infl[t - 1],
    };
    this.tables = Array.from({ length: N_COMPANIES }, () => new Float64Array(N_CELLS).fill(Infinity));
    this.cos.forEach((co, c) => {
      if (c > 0 && !co.insolvent) { this.tables[c] = priceTable(co, this.ctx, p); co.prev_table = this.tables[c]; }
    });
  }

  openRound() {
    if (this.done || this._open) throw new Error('no round to open');
    this._begin(this.t); this._open = true;
    const pop = this.pop, slot = [];
    if (!this.cos[0].insolvent) for (let i = 0; i < this.N; i++) if (pop.comp[i] === 0 && !pop.entrant[i]) slot.push(i);
    const pick = (arr) => Array.from(slot, (i) => arr[i]);
    return { t: this.t, round: this.roundNo, slot, uid: pick(pop.uid), eff_month: pick(pop.eff_month), age: pick(pop.age),
      gender: pick(pop.gender), acc: pick(pop.acc), acc_raw: Array.from(slot, (i) => pop.h0[i] + pop.h1[i] + pop.h2[i]), band: pick(pop.band), cell: pick(pop.cell), tenure: pick(pop.tenure),
      prev_premium: pick(pop.prev_prem), reserve_years: [this.t - 3, this.t - 2, this.t - 1] };
  }
  closeRound(sub) {
    if (!this._open) throw new Error('call openRound() first');
    this._finish(this.t, sub); this._open = false; this.t++;
  }
  playRound() {
    if (this.realPlayer) throw new Error('a real player must use openRound / closeRound');
    if (!this._open) this.openRound();
    this._finish(this.t, null); this._open = false; this.t++;
  }

  _finish(t, sub) {
    const p = this.p, pop = this.pop, N = this.N, NC = N_COMPANIES, cos = this.cos, tables = this.tables, fx = this.fx;
    const inGame = t >= this.nHist;
    if (inGame && sub === null && this.realPlayer) throw new Error('a real player must submit');

    // ---- 3. filing for company 0
    let ownPrice = null;
    if (!cos[0].insolvent) {
      const table0 = priceTable(cos[0], this.ctx, p);
      cos[0].prev_table = table0;
      if (sub === null) {
        tables[0] = table0.map((v) => v * (1 - cos[0].strategy.nb_discount));
        ownPrice = new Float64Array(N);
        for (let i = 0; i < N; i++) ownPrice[i] = table0[pop.cell[i]];
      } else {
        const slots = [];
        for (let i = 0; i < N; i++) if (pop.comp[i] === 0 && !pop.entrant[i]) slots.push(i);
        if (sub.premium.length !== slots.length) throw new Error('submission has ' + sub.premium.length + ' premiums, the book has ' + slots.length + ' policies');
        ownPrice = new Float64Array(N).fill(NaN);
        const tot = new Float64Array(N_CELLS), cnt = new Float64Array(N_CELLS);
        let all = 0;
        slots.forEach((i, k) => {
          const v = Math.max(sub.premium[k], 100); ownPrice[i] = v; tot[pop.cell[i]] += v; cnt[pop.cell[i]]++; all += v;
        });
        const overall = slots.length ? all / slots.length : table0.reduce((a, b) => a + b, 0) / N_CELLS;
        const disc = 1 - (sub.nb_discount || 0);
        tables[0] = Float64Array.from({ length: N_CELLS }, (_, c) => (cnt[c] > 0 ? tot[c] / cnt[c] : overall) * disc);
      }
    }
    const active = cos.map((co) => !co.insolvent);
    const rating = cos.map((co) => co.rating);

    // ---- 4. renewal
    let joined;
    if (t === 0) {
      for (let i = 0; i < N; i++) { pop.comp[i] = this.rngMkt.int(NC); pop.prev_prem[i] = tables[pop.comp[i]][pop.cell[i]]; }
      joined = new Uint8Array(N);
    } else {
      const betaMult = Math.exp(5.0 * (this.infl[t - 1] - p.infl_mean));
      const slots0 = [], prev0 = [];
      if (active[0]) for (let i = 0; i < N; i++) if (pop.comp[i] === 0 && !pop.entrant[i]) { slots0.push(i); prev0.push(pop.prev_prem[i]); }
      const yc = { new: new Float64Array(NC), old: new Float64Array(NC) };
      const r = renewMarket(pop, tables, rating, active, betaMult, this.rngMkt, p, this.elas, ownPrice, yc);
      for (let c = 0; c < NC; c++) { this.rcNew[c][t] = yc.new[c]; this.rcOld[c][t] = yc.old[c]; }
      joined = r.joined;
      this.recOffer[t] = { uid: slots0.map((i) => pop.uid[i]), prev_premium: prev0,
        offered: slots0.map((i) => (ownPrice !== null ? ownPrice[i] : 0)), renewed: slots0.map((i) => 1 - r.lapse[i]) };
    }

    // ---- 5. claims
    const rngC = makeRng([this.seed, 8, t]);
    const counts = new Int32Array(N);
    for (let i = 0; i < N; i++) counts[i] = poissonFromUniform(rngC.random(), pop.lam[i] * fx.freq_mult[t]);
    const rec = { uid: [], accident_month: [], report_month: [], pay_month: [], amount: [], case_u: [], band: [], gender: [], acc: [], cell: [], age: [], acc_raw: [] };
    const sigma = p.sev_sigma, mu = Math.log(p.sev_mean) - sigma * sigma / 2;
    for (let i = 0; i < N; i++) {
      const c = pop.comp[i];
      this.prem[c][t] += pop.prev_prem[i]; this.pol[c][t] += 1; this.nClaimsCo[c][t] += counts[i];
      this.accN[pop.acc[i]] += 1; this.accClaims[pop.acc[i]] += counts[i];
      for (let j = 0; j < counts[i]; j++) {
        const size = Math.exp(mu + sigma * rngC.normal()) * this.sevIdx[t] * fx.sev_mult[t];
        const eff = pop.eff_month[i];
        const u = rngC.random(); let k = 0;
        while (k < 11 && u >= this.claimCdf[eff][k]) k++;
        const acc = 12 * t + eff + k;
        const rep = acc + drawFrom(p.report_lag[0], p.report_lag[1], rngC.random());
        const pay = rep + drawFrom(p.pay_lag[0], p.pay_lag[1], rngC.random());
        const caseU = rngC.random();
        this.ult[c][t] += size;
        this.paid[c][t][clamp(Math.floor(pay / 12) - t, 0, p.n_dev - 1)] += size;
        this.cntRep[c][t][clamp(Math.floor(rep / 12) - t, 0, 1)] += 1;
        if (c === 0) {
          rec.uid.push(pop.uid[i]); rec.accident_month.push(acc); rec.report_month.push(rep); rec.pay_month.push(pay);
          rec.amount.push(size); rec.case_u.push(caseU); rec.band.push(pop.band[i]); rec.gender.push(pop.gender[i]);
          rec.acc.push(pop.acc[i]); rec.cell.push(pop.cell[i]); rec.age.push(pop.age[i]); rec.acc_raw.push(pop.h0[i] + pop.h1[i] + pop.h2[i]);
        }
      }
    }
    this.recClaim[t] = rec;
    const mine = { uid: [], eff_month: [], age: [], gender: [], acc: [], acc_raw: [], band: [], cell: [], tenure: [], premium: [], is_new: [] };
    for (let i = 0; i < N; i++) if (pop.comp[i] === 0) {
      mine.uid.push(pop.uid[i]); mine.eff_month.push(pop.eff_month[i]); mine.age.push(pop.age[i]); mine.gender.push(pop.gender[i]);
      mine.acc.push(pop.acc[i]); mine.acc_raw.push(pop.h0[i] + pop.h1[i] + pop.h2[i]); mine.band.push(pop.band[i]); mine.cell.push(pop.cell[i]); mine.tenure.push(pop.tenure[i]);
      mine.premium.push(pop.prev_prem[i]); mine.is_new.push(joined[i] ? 1 : 0);
    }
    this.recPolicy[t] = mine;
    for (let i = 0; i < N; i++) { pop.h2[i] = pop.h1[i]; pop.h1[i] = pop.h0[i]; pop.h0[i] = Math.min(counts[i], 255); }

    // ---- 6. finances
    cos.forEach((co, c) => {
      if (co.insolvent) { co.rating = 0; return; }
      if (t === 0) co.capital = p.capital_pct * this.prem[c][0];
      const ulr = this.prem[c][t] > 0 ? this.ult[c][t] / this.prem[c][t] : 1.0;
      co.last_ulr = ulr * Math.exp(0.03 * this.rngBot.normal());
      const fs = clamp(1 - (ulr - 0.6) / 0.6, 0, 1);
      const share = this.pol[c][t] / N;
      const vis = p.rating_mode === 'ushape' ? clamp(0.35 + 4 * Math.pow(share - 0.17, 2), 0, 1) : Math.min(1, share * 3);
      co.rating = 0.5 * fs + 0.3 * vis + 0.2 * co.rating;
      co.cum_result += this.prem[c][t] * (1 - p.expense) - this.ult[c][t];
      const still = cos.filter((x) => !x.insolvent).length;
      if (co.cum_result < -co.capital && still > 1) { co.insolvent = true; this.insolventAt[c] = t; }
    });

    // ---- the player's grade
    if (inGame) {
      const marginActual = 1 - p.expense - this.ult[0][t] / Math.max(this.prem[0][t], 1);
      const margin = 1 - p.expense - (this.ult[0][t] / fx.excess_divisor[t]) / Math.max(this.prem[0][t], 1);
      let err;
      if (sub && sub.ultimates) {            // real player: estimated ultimate losses for the 3 policy years before t
        if (sub.ultimates.length !== 3) throw new Error('submit 3 ultimate-loss estimates (oldest policy year first)');
        let s = 0;
        for (let k = 0; k < 3; k++) { const act = Math.max(this.ult[0][t - 3 + k], 1); s += Math.abs(sub.ultimates[k] / act - 1); }
        err = s / 3;
      } else if (sub && sub.reserve_error !== undefined && sub.reserve_error !== null) err = sub.reserve_error;
      else {
        const nAy = Math.min(t, 3) + 1; let s = 0;
        for (let k = 0; k < nAy; k++) s += Math.abs(this.strat.reserve_bias + this.strat.reserve_noise * this.rngRes.normal());
        err = s / nAy;
      }
      this.rounds.push(scoreRound(t - this.nHist + 1, t, margin, marginActual,
        this.events.filter((e) => e.t === t).map((e) => e.name), this.pol[0][t] / N, err, cos[0].insolvent, p));
    }
  }
}

function simulate(o) {
  const g = new Game(o);
  while (!g.done) g.playRound();
  return g;
}

// ===== src/09_pack.js =====
// The data pack, as plain 2-D arrays ready for sheet.getRange().setValues(). Valued at the START of the pricing year,
// so nothing from the future is included. Raw facts only: the player decides how to band and segment them.
//
//   policies  one row per policyholder and policy year, from their first year with you to their last. Years they were not
//             with you (a gap, if they left and came back) are shown with NA for everything only you could know.
//   claims    each claim reported before the valuation date: dates, paid amount, or a case reserve if unpaid
//   offers    your past renewal offers: prior premium, new premium, whether they renewed, and the market's average change
//   market    every company's policies, market share and average renewal rate change by year (no segmentation or relativities)
//   book      the policies you must price now
const BASE_YEAR = 2020;
const PRODUCT = 'Auto';
const monthLabel = (m) => (BASE_YEAR + Math.floor(m / 12)) + '-' + String(m % 12 + 1).padStart(2, '0');
const r2 = (x) => Math.round(x * 100) / 100;
const NA = 'NA';
const COMPANY_LABEL = ['You', 'Company A', 'Company B', 'Company C', 'Company D', 'Company E'];

function makePack(g, book) {
  const t = book.t, V = 12 * t;
  const yr = (m) => BASE_YEAR + Math.floor(m / 12), mo = (m) => (m % 12) + 1;

  // ---- claims, and per policyholder-year summaries of them
  const claims = { header: ['claim_id', 'uid', 'policy_year', 'age', 'gender', 'prior_claims_3yr', 'accident_year', 'accident_month',
    'report_year', 'report_month', 'paid_year', 'paid_month', 'paid', 'case_reserve'], rows: [] };
  const sumKey = new Map();            // "year:uid" -> [claims reported, incurred to date]
  let cid = 0;
  for (let y = 0; y < t; y++) {
    const r = g.recClaim[y];
    for (let k = 0; k < r.uid.length; k++) {
      if (r.report_month[k] >= V) continue;
      const paidNow = r.pay_month[k] < V, amt = r.amount[k];
      const caseRes = paidNow ? 0 : r2(amt * (0.8 + 0.4 * r.case_u[k]));
      claims.rows.push([cid++, r.uid[k], BASE_YEAR + y, r.age[k], r.gender[k] === 0 ? 'M' : 'F', r.acc_raw[k],
        yr(r.accident_month[k]), mo(r.accident_month[k]), yr(r.report_month[k]), mo(r.report_month[k]),
        paidNow ? yr(r.pay_month[k]) : '', paidNow ? mo(r.pay_month[k]) : '', paidNow ? r2(amt) : 0, caseRes]);
      const key = y + ':' + r.uid[k], s = sumKey.get(key) || [0, 0];
      s[0] += 1; s[1] += (paidNow ? amt : caseRes);
      sumKey.set(key, s);
    }
  }

  // ---- policyholder history panel
  const rowsByUid = new Map();
  for (let y = 0; y < t; y++) {
    const r = g.recPolicy[y];
    for (let k = 0; k < r.uid.length; k++) {
      const s = sumKey.get(y + ':' + r.uid[k]) || [0, 0];
      const row = [r.uid[k], BASE_YEAR + y, r.eff_month[k] + 1, r.age[k], r.gender[k] === 0 ? 'M' : 'F', PRODUCT, r.acc_raw[k], r.tenure[k],
        'Y', r2(r.premium[k]), r.is_new[k], s[0], r2(s[1])];
      if (!rowsByUid.has(r.uid[k])) rowsByUid.set(r.uid[k], []);
      rowsByUid.get(r.uid[k]).push(row);
    }
  }
  const policies = { header: ['uid', 'policy_year', 'effective_month', 'age', 'gender', 'product', 'prior_claims_3yr', 'tenure', 'with_us',
    'premium', 'new_business', 'claims_reported', 'incurred_to_date'], rows: [] };
  rowsByUid.forEach((rows) => {                // rows are in year order; fill years the person was not with us
    for (let i = 0; i < rows.length; i++) {
      policies.rows.push(rows[i]);
      if (i + 1 < rows.length) {
        for (let y = rows[i][1] + 1; y < rows[i + 1][1]; y++) {
          policies.rows.push([rows[i][0], y, NA, rows[i][3] + (y - rows[i][1]), rows[i][4], PRODUCT, NA, NA, 'N', NA, NA, NA, NA]);
        }
      }
    }
  });

  // ---- market: everyone's shares and average renewal rate changes (public information)
  const market = { header: ['policy_year', 'company', 'policies', 'market_share', 'avg_rate_change'], rows: [] };
  const mktChange = [];                          // other companies' combined average change, by year
  for (let y = 0; y < t; y++) {
    let tn = 0, to = 0;
    for (let c = 1; c < 6; c++) { tn += g.rcNew[c][y]; to += g.rcOld[c][y]; }
    mktChange[y] = to > 0 ? tn / to - 1 : null;
    for (let c = 0; c < 6; c++) {
      const rc = g.rcOld[c][y] > 0 ? g.rcNew[c][y] / g.rcOld[c][y] - 1 : null;
      market.rows.push([BASE_YEAR + y, COMPANY_LABEL[c], g.pol[c][y], Math.round(g.pol[c][y] / g.N * 10000) / 10000, rc === null ? NA : Math.round(rc * 10000) / 10000]);
    }
  }

  // ---- your past renewal offers
  const offers = { header: ['uid', 'policy_year', 'previous_premium', 'renewal_premium', 'renewed', 'rate_change', 'market_rate_change'], rows: [] };
  for (let y = 1; y < t; y++) {
    const r = g.recOffer[y]; if (!r) continue;
    const mc = mktChange[y] === null ? NA : Math.round(mktChange[y] * 10000) / 10000;
    for (let k = 0; k < r.uid.length; k++) offers.rows.push([r.uid[k], BASE_YEAR + y, r2(r.prev_premium[k]), r2(r.offered[k]), r.renewed[k],
      Math.round((r.offered[k] / r.prev_premium[k] - 1) * 10000) / 10000, mc]);
  }

  // ---- the book to price now
  const bookT = { header: ['uid', 'effective_month', 'age', 'gender', 'product', 'prior_claims_3yr', 'tenure', 'previous_premium'],
    rows: book.uid.map((u, k) => [u, book.eff_month[k] + 1, book.age[k], book.gender[k] === 0 ? 'M' : 'F', PRODUCT, book.acc_raw[k], book.tenure[k], r2(book.prev_premium[k])]) };

  const news = g.events.filter((e) => e.announced && e.round === book.round).map(eventAnnouncement);
  return { policies, offers, claims, book: bookT, market,
    news: { header: ['message'], rows: (news.length ? news : ['No announcements this round.']).map((m) => [m]) },
    meta: { header: ['key', 'value'], rows: [['valuation_date', monthLabel(V)], ['pricing_year', BASE_YEAR + t], ['round', book.round]] } };
}

function reviewRound(g) {
  const rs = g.rounds[g.rounds.length - 1], t = rs.t;
  const lines = ['Round ' + rs.round + ': grade ' + Math.round(rs.grade) + ' (bottom line ' + Math.round(rs.bottom) + ', topline ' + Math.round(rs.top) + ')',
    'Underwriting margin ' + (rs.margin_actual * 100).toFixed(1) + '%; market share ' + (rs.share * 100).toFixed(1) + '%'];
  g.events.filter((e) => e.t === t).forEach((e) => lines.push('What happened: ' + e.name + ' - claim counts x' + e.freq_mult.toFixed(2) +
    ', claim sizes x' + e.sev_mult.toFixed(2) + ', extra inflation ' + (e.infl_shock * 100).toFixed(1) + '%.'));
  lines.push('Actual severity inflation this year: ' + (g.infl[t] * 100).toFixed(1) + '%.');
  return { score: rs, text: lines };
}
