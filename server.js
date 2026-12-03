// FPL Live: servidor que vigia a API da Fantasy Premier League e envia
// notificações push (Web Push) quando jogadores da tua equipa fazem eventos.
const express = require("express");
const webpush = require("web-push");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const POLL_MS = (parseInt(process.env.POLL_SECONDS, 10) || 60) * 1000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const SUBS_FILE = path.join(DATA_DIR, "subs.json");
const FPL = "https://fantasy.premierleague.com/api";
const UA = { "User-Agent": "Mozilla/5.0 (fpl-live-app)" };

// ---------- VAPID ----------
let vapid = {
  publicKey: process.env.VAPID_PUBLIC_KEY,
  privateKey: process.env.VAPID_PRIVATE_KEY,
};
if (!vapid.publicKey || !vapid.privateKey) {
  vapid = webpush.generateVAPIDKeys();
  console.warn(
    "AVISO: VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY não definidas. Foram geradas chaves temporárias:\n" +
      "as subscrições perdem-se sempre que o servidor reinicia. Define as variáveis (npm run keys)."
  );
}
webpush.setVapidDetails(
  process.env.VAPID_SUBJECT || "mailto:exemplo@exemplo.com",
  vapid.publicKey,
  vapid.privateKey
);

// ---------- Eventos ----------
const EVENTS = {
  goals_scored: { label: "Golo", void: "Golo anulado" },
  assists: { label: "Assistência", void: "Assistência anulada" },
  red_cards: { label: "Cartão vermelho", void: "Vermelho anulado" },
  own_goals: { label: "Autogolo", void: "Autogolo anulado" },
  penalties_missed: { label: "Penálti falhado", void: "Penálti falhado anulado" },
  penalties_saved: { label: "Penálti defendido", void: "Defesa anulada" },
  clean_sheets: { label: "Baliza inviolada", void: "Baliza inviolada anulada" },
  bonus: { label: "Bónus", void: "Bónus alterado" },
};
const DEFAULT_EVENTS = ["goals_scored", "assists", "red_cards"];

// ---------- Subscrições (ficheiro JSON) ----------
let subs = {}; // endpoint -> { subscription, teamId, events, includeBench }
try {
  subs = JSON.parse(fs.readFileSync(SUBS_FILE, "utf8"));
} catch (_) {}
function saveSubs() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SUBS_FILE, JSON.stringify(subs));
  } catch (e) {
    console.error("Não consegui gravar subscrições:", e.message);
  }
}

// ---------- API FPL ----------
async function getJson(p) {
  const res = await fetch(FPL + p, { headers: UA });
  if (!res.ok) throw new Error(`FPL ${p} -> HTTP ${res.status}`);
  return res.json();
}

function currentGw(bootstrap) {
  const ev = bootstrap.events;
  return (
    (ev.find((e) => e.is_current) || ev.find((e) => e.is_next) || ev[ev.length - 1]).id
  );
}

function statTotals(el) {
  const values = {};
  const points = {};
  for (const f of el.explain || []) {
    for (const s of f.stats) {
      values[s.identifier] = (values[s.identifier] || 0) + s.value;
      points[s.identifier] = (points[s.identifier] || 0) + s.points;
    }
  }
  return { values, points };
}

// ---------- Estado por equipa ----------
const teams = new Map(); // teamId -> { gw, picks:{id:mult}, captain, pv, pp, first }
let names = {};
let namesLoaded = false;

async function sendPush(sub, payload) {
  try {
    await webpush.sendNotification(sub.subscription, JSON.stringify(payload));
    return true;
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) {
      delete subs[sub.subscription.endpoint];
      saveSubs();
    } else {
      console.error("Erro push:", e.statusCode || e.message);
    }
    return false;
  }
}

async function loadTeam(teamId, gw) {
  const data = await getJson(`/entry/${teamId}/event/${gw}/picks/`);
  const st = {
    gw,
    picks: {},
    captain: null,
    pv: {},
    pp: {},
    first: true,
  };
  for (const p of data.picks) {
    st.picks[p.element] = p.multiplier;
    if (p.is_captain) st.captain = p.element;
  }
  teams.set(teamId, st);
  return st;
}

let polling = false;
async function poll() {
  if (polling) return;
  const teamIds = [...new Set(Object.values(subs).map((s) => s.teamId))];
  if (!teamIds.length) return;
  polling = true;
  try {
    const bootstrap = await getJson("/bootstrap-static/");
    if (!namesLoaded) {
      names = Object.fromEntries(bootstrap.elements.map((p) => [p.id, p.web_name]));
      namesLoaded = true;
    }
    const gw = currentGw(bootstrap);
    const live = Object.fromEntries(
      (await getJson(`/event/${gw}/live/`)).elements.map((e) => [e.id, e])
    );

    for (const teamId of teamIds) {
      try {
        let st = teams.get(teamId);
        if (!st || st.gw !== gw) st = await loadTeam(teamId, gw);

        const total = Object.entries(st.picks).reduce(
          (sum, [pid, m]) => sum + (live[pid]?.stats.total_points || 0) * m,
          0
        );
        const teamSubs = Object.values(subs).filter((s) => s.teamId === teamId);

        for (const [pidStr, mult] of Object.entries(st.picks)) {
          const pid = Number(pidStr);
          const el = live[pid];
          if (!el) continue;
          const { values, points } = statTotals(el);
          const bv = st.pv[pid] || {};
          const bp = st.pp[pid] || {};

          if (!st.first) {
            for (const ident of Object.keys(EVENTS)) {
              const dv = (values[ident] || 0) - (bv[ident] || 0);
              if (dv === 0) continue;
              const dp = ((points[ident] || 0) - (bp[ident] || 0)) * Math.max(mult, 1);
              const n = Math.abs(dv);
              const who = (names[pid] || pid) + (pid === st.captain ? " (C)" : "");
              for (const s of teamSubs) {
                if (!s.events.includes(ident)) continue;
                if (mult === 0 && !s.includeBench) continue;
                for (let i = 0; i < n; i++) {
                  const pts = Math.round(dp / n);
                  sendPush(s, {
                    title: `${dv > 0 ? EVENTS[ident].label : EVENTS[ident].void}: ${who}`,
                    body: `${pts >= 0 ? "+" : ""}${pts} pts · Total live: ${total} pts`,
                    tag: `${pid}-${ident}-${values[ident]}-${dv > 0 ? "up" : "down"}-${i}`,
                  });
                }
              }
              console.log(`[${teamId}] ${EVENTS[ident].label} ${who} (${dv > 0 ? "+" : ""}${dv})`);
            }
          }
          st.pv[pid] = values;
          st.pp[pid] = points;
        }
        st.first = false;
      } catch (e) {
        console.error(`Equipa ${teamId}:`, e.message);
      }
    }
  } catch (e) {
    console.error("Erro no poll:", e.message);
  } finally {
    polling = false;
  }
}

// ---------- Preços ----------
// A FPL não publica previsões de preço. Estimamos com os dados públicos:
// transferências líquidas (entradas - saídas) desde a última mudança de preço,
// em relação ao número de donos do jogador. "progresso" = rácio / PRICE_THRESHOLD.
// PRICE_THRESHOLD é uma estimativa: ajusta-a comparando com as mudanças reais (/api/prices).
const PRICE_FILE = path.join(DATA_DIR, "prices.json");
const PRICE_POLL_MS = (parseInt(process.env.PRICE_POLL_SECONDS, 10) || 120) * 1000;
const PRICE_T = parseFloat(process.env.PRICE_THRESHOLD) || 0.01;
const ALMOST = 0.75;
const IMMINENT = 0.95;
const PRICE_LEVELS = ["almost", "imminent", "changed"];

let priceState = { players: {}, changes: [] };
try {
  priceState = JSON.parse(fs.readFileSync(PRICE_FILE, "utf8"));
} catch (_) {}
let priceView = { updated: null, gw: null, rising: [], falling: [] };
const squads = new Map(); // teamId -> { ids:Set, at }

function savePrices() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PRICE_FILE, JSON.stringify(priceState));
  } catch (e) {
    console.error("Não consegui gravar preços:", e.message);
  }
}

async function getSquad(teamId, gw) {
  const c = squads.get(teamId);
  if (c && Date.now() - c.at < 30 * 60 * 1000) return c.ids;
  try {
    const d = await getJson(`/entry/${teamId}/event/${gw}/picks/`);
    const ids = new Set(d.picks.map((p) => p.element));
    squads.set(teamId, { ids, at: Date.now() });
    return ids;
  } catch (_) {
    return c ? c.ids : new Set();
  }
}

const money = (c) => `£${(c / 10).toFixed(1)}m`;

let pricing = false;
async function processPrices() {
  if (pricing) return;
  pricing = true;
  try {
    const b = await getJson("/bootstrap-static/");
    const gw = currentGw(b);
    const total = b.total_players || 1;
    const subsPrice = Object.values(subs).filter((s) => (s.priceLevels || []).length);
    const squadByTeam = new Map();
    for (const tid of new Set(subsPrice.map((s) => s.teamId))) {
      squadByTeam.set(tid, await getSquad(tid, gw));
    }

    const alert = (pid, level, dir, title, body) => {
      for (const s of subsPrice) {
        if (!s.priceLevels.includes(level)) continue;
        if (!squadByTeam.get(s.teamId)?.has(pid)) continue;
        sendPush(s, { title, body, tag: `price-${pid}-${dir}-${level}-${new Date().toISOString().slice(0, 10)}` });
      }
    };

    const rising = [];
    const falling = [];
    for (const el of b.elements) {
      const name = el.web_name;
      const net = el.transfers_in_event - el.transfers_out_event;
      let st = priceState.players[el.id];
      if (!st) st = priceState.players[el.id] = { cost: el.now_cost, base: 0, gw, level: null };
      if (st.gw !== gw) {
        st.gw = gw; // os contadores da FPL reiniciam a cada jornada
        st.base = 0;
        st.level = null;
      }

      if (el.now_cost !== st.cost) {
        const from = st.cost;
        const up = el.now_cost > from;
        st.cost = el.now_cost;
        st.base = net;
        st.level = null;
        priceState.changes.unshift({ id: el.id, name, from, to: el.now_cost, at: Date.now() });
        priceState.changes.length = Math.min(priceState.changes.length, 60);
        alert(
          el.id,
          "changed",
          up ? "up" : "down",
          `${up ? "✅📈" : "✅📉"} ${name} ${up ? "subiu" : "desceu"}`,
          `${money(from)} → ${money(el.now_cost)}`
        );
        console.log(`Preço: ${name} ${money(from)} -> ${money(el.now_cost)}`);
        continue;
      }

      const owners = Math.max((parseFloat(el.selected_by_percent) / 100) * total, total * 0.005);
      const p = (net - st.base) / owners / PRICE_T;
      const dir = p >= 0 ? "rise" : "fall";
      const ap = Math.abs(p);
      const lvl = ap >= IMMINENT ? "imminent" : ap >= ALMOST ? "almost" : null;
      const key = lvl ? `${dir}:${lvl}` : null;

      if (key) {
        if (key !== st.level && st.level !== `${dir}:imminent`) {
          const up = dir === "rise";
          const pct = Math.min(Math.round(ap * 100), 99);
          if (lvl === "almost") {
            alert(el.id, "almost", dir, `${up ? "📈" : "📉"} ${name} está quase a ${up ? "subir" : "descer"}`, `${money(el.now_cost)} · ~${pct}% do necessário (estimativa)`);
          } else {
            alert(el.id, "imminent", dir, `${up ? "🔥📈" : "🔥📉"} ${name} deve ${up ? "subir" : "descer"} esta noite`, `${money(el.now_cost)} · estimativa de mudança iminente`);
          }
          st.level = key;
        }
      } else if (ap < 0.5) {
        st.level = null;
      }

      if (ap >= 0.4) {
        const row = {
          id: el.id,
          name,
          cost: el.now_cost,
          progress: Math.round(ap * 100),
          level: lvl || "building",
          owned: parseFloat(el.selected_by_percent),
        };
        (dir === "rise" ? rising : falling).push(row);
      }
    }
    rising.sort((a, z) => z.progress - a.progress);
    falling.sort((a, z) => z.progress - a.progress);
    priceView = { updated: Date.now(), gw, rising: rising.slice(0, 15), falling: falling.slice(0, 15) };
    savePrices();
  } catch (e) {
    console.error("Erro nos preços:", e.message);
  } finally {
    pricing = false;
  }
}

// ---------- Resultados head-to-head ----------
const RESULT_POLL_MS = (parseInt(process.env.RESULT_POLL_SECONDS, 10) || 300) * 1000;
let lastFinishedGw = 0;
const h2hCache = new Map(); // "liga:jornada" -> jogos

async function findMatch(leagueId, gw, teamId) {
  const key = `${leagueId}:${gw}`;
  let all = h2hCache.get(key);
  if (!all) {
    all = [];
    for (let page = 1; page <= 20; page++) {
      const d = await getJson(`/leagues-h2h-matches/league/${leagueId}/?page=${page}&event=${gw}`);
      all.push(...d.results);
      if (!d.has_next) break;
    }
    h2hCache.set(key, all);
    if (h2hCache.size > 50) h2hCache.delete(h2hCache.keys().next().value);
  }
  return all.find((m) => m.entry_1_entry === teamId || m.entry_2_entry === teamId);
}

let resulting = false;
async function processResults() {
  if (resulting) return;
  resulting = true;
  try {
    const b = await getJson("/bootstrap-static/");
    const done = b.events.filter((e) => e.finished && e.data_checked);
    if (!done.length) return;
    const gw = Math.max(...done.map((e) => e.id));
    lastFinishedGw = gw;

    for (const s of Object.values(subs)) {
      if (!s.resultAlerts || !s.leagueId || (s.lastResultGw || 0) >= gw) continue;
      try {
        const m = await findMatch(s.leagueId, gw, s.teamId);
        if (!m) {
          s.lastResultGw = gw; // sem jogo nesta jornada
          saveSubs();
          continue;
        }
        const first = m.entry_1_entry === s.teamId;
        const my = first ? m.entry_1_points : m.entry_2_points;
        const opp = first ? m.entry_2_points : m.entry_1_points;
        const oppTeam = first ? m.entry_2_name : m.entry_1_name;
        const oppMgr = first ? m.entry_2_player_name : m.entry_1_player_name;
        let title, body;
        if (!m.entry_1_entry || !m.entry_2_entry) {
          title = `Jornada ${gw}: folga`;
          body = `Não tiveste adversário. Fizeste ${my} pts.`;
        } else {
          const vs = `${oppTeam}${oppMgr ? ` (${oppMgr})` : ""}`;
          if (my > opp) {
            title = `🏆 Ganhaste a jornada ${gw}!`;
            body = `${my} - ${opp} contra ${vs}`;
          } else if (my < opp) {
            title = `😞 Perdeste a jornada ${gw}`;
            body = `${my} - ${opp} contra ${vs}`;
          } else {
            title = `🤝 Empate na jornada ${gw}`;
            body = `${my} - ${opp} contra ${vs}`;
          }
        }
        await sendPush(s, { title, body, tag: `h2h-${s.leagueId}-${gw}` });
        s.lastResultGw = gw;
        saveSubs();
        console.log(`[${s.teamId}] ${title} ${body}`);
      } catch (e) {
        console.error(`Resultado equipa ${s.teamId}:`, e.message);
      }
    }
  } catch (e) {
    console.error("Erro nos resultados:", e.message);
  } finally {
    resulting = false;
  }
}

// ---------- HTTP ----------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (_req, res) => res.send("ok"));
app.get("/api/key", (_req, res) =>
  res.json({ key: vapid.publicKey, events: EVENTS, defaults: DEFAULT_EVENTS, priceLevels: PRICE_LEVELS })
);

app.get("/api/prices", async (req, res) => {
  const tid = parseInt(req.query.team, 10);
  let mine = new Set();
  if (tid && priceView.gw) mine = await getSquad(tid, priceView.gw);
  const mark = (r) => ({ ...r, mine: mine.has(r.id) });
  res.json({
    updated: priceView.updated,
    threshold: PRICE_T,
    rising: priceView.rising.map(mark),
    falling: priceView.falling.map(mark),
    changes: priceState.changes.slice(0, 20).map((c) => ({ ...mark(c) })),
  });
});

const leagueCache = new Map(); // id -> { at, data }
app.get("/api/league", async (req, res) => {
  const id = parseInt(req.query.id, 10);
  if (!id) return res.status(400).json({ error: "ID de liga inválido" });
  const c = leagueCache.get(id);
  if (c && Date.now() - c.at < 60 * 1000) return res.json(c.data);
  try {
    let d;
    let h2h = false;
    try {
      d = await getJson(`/leagues-classic/${id}/standings/`);
    } catch (_) {
      d = await getJson(`/leagues-h2h/${id}/standings/`);
      h2h = true;
    }
    const data = {
      name: d.league.name,
      h2h,
      updated: Date.now(),
      results: d.standings.results.map((r) => ({
        rank: r.rank,
        lastRank: r.last_rank,
        entry: r.entry,
        team: r.entry_name,
        manager: r.player_name,
        gwPoints: r.event_total,
        total: r.total,
        won: r.matches_won,
        drawn: r.matches_drawn,
        lost: r.matches_lost,
        pointsFor: r.points_for,
      })),
    };
    leagueCache.set(id, { at: Date.now(), data });
    res.json(data);
  } catch (e) {
    res.status(404).json({ error: "Não encontrei essa liga. Confirma o ID (liga clássica)." });
  }
});

app.post("/api/subscribe", async (req, res) => {
  const { subscription, teamId, events, includeBench, priceLevels, leagueId, resultAlerts } = req.body || {};
  const id = parseInt(teamId, 10);
  if (!subscription?.endpoint || !id) return res.status(400).json({ error: "Dados inválidos" });
  try {
    // valida que a equipa existe
    const entry = await getJson(`/entry/${id}/`);
    const chosen = (events || []).filter((e) => EVENTS[e]);
    const levels = (priceLevels || []).filter((l) => PRICE_LEVELS.includes(l));
    const lid = parseInt(leagueId, 10) || 0;
    const wantResults = !!resultAlerts && lid > 0;
    if (resultAlerts && !lid)
      return res.status(400).json({ error: "Indica o ID da liga head-to-head para receber o resultado." });
    if (!chosen.length && !levels.length && !wantResults)
      return res.status(400).json({ error: "Escolhe pelo menos um alerta" });
    subs[subscription.endpoint] = {
      subscription,
      teamId: id,
      events: chosen,
      includeBench: !!includeBench,
      priceLevels: levels,
      leagueId: lid,
      resultAlerts: wantResults,
      // não enviar resultados de jornadas que já tinham acabado antes de ativares
      lastResultGw: subs[subscription.endpoint]?.lastResultGw ?? lastFinishedGw,
    };
    saveSubs();
    teams.delete(id); // recarrega o onze
    poll();
    res.json({ ok: true, teamName: entry.name, manager: `${entry.player_first_name} ${entry.player_last_name}` });
  } catch (e) {
    res.status(404).json({ error: "Não encontrei essa equipa na FPL. Confirma o ID." });
  }
});

app.post("/api/unsubscribe", (req, res) => {
  const ep = req.body?.endpoint;
  if (ep && subs[ep]) {
    delete subs[ep];
    saveSubs();
  }
  res.json({ ok: true });
});

app.post("/api/test", async (req, res) => {
  const s = subs[req.body?.endpoint];
  if (!s) return res.status(404).json({ error: "Subscrição não encontrada" });
  await sendPush(s, {
    title: "⚽ Teste FPL Live",
    body: "As notificações estão a funcionar!",
    tag: "test-" + Date.now(),
  });
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`FPL Live a correr na porta ${PORT}`);
  setInterval(poll, POLL_MS);
  poll();
  setInterval(processPrices, PRICE_POLL_MS);
  processPrices();
  setInterval(processResults, RESULT_POLL_MS);
  processResults();
});
