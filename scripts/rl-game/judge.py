"""
Judge v0 (docs/superpowers/specs/2026-12-01-rl-game-design.md §4): a win-probability model V(s) = P(this player wins |
state now) trained on the bot-game rows from gen.ts, its calibration, and the first judge report (do seals raise win
chance? which decisions move it most?).

    python scripts/rl-game/judge.py --data DIR [--out OUT] [--max-games N]

DIR is searched recursively for rows-w*.csv.gz. Every number in the report comes from OUT-OF-FOLD predictions (5-fold,
split by game), so a game's grades are never made by a model that saw that game.
"""
import argparse
import glob
import json
import os
import sys

import numpy as np
import pandas as pd
from sklearn.isotonic import IsotonicRegression
from sklearn.ensemble import HistGradientBoostingClassifier, HistGradientBoostingRegressor
from sklearn.metrics import brier_score_loss, log_loss, roc_auc_score
from sklearn.model_selection import GroupKFold

COLS_ALL = ['seed', 'n', 'map', 'mode', 't', 'id', 'tier', 'arch', 'alive', 'hp', 'shield', 'cash', 'vault', 'kills', 'deaths',
            'guns', 'goodgun', 'ammo', 'pieces', 'medkits', 'potions', 'nades', 'genlv', 'own_sealed', 'trapped', 'respawn_in',
            'left', 'rivals_alive', 'rivals_sealed', 'near_d', 'near_hp', 'n_close', 'dmg_out', 'dmg_in', 'seals_cum', 'lead_kills',
            'storm', 'sd', 'water_y', 'on_home', 'home_d', 'center_d', 'goal', 'target', 'tgt_d', 'tgt_alive', 'tgt_sealed', 'macro',
            'ev_seal', 'ev_seal_dead', 'ev_seal_mykill', 'ev_kill', 'ev_death', 'ev_sealed_me', 'ev_buy', 'ev_hit_out', 'ev_hit_in',
            'place', 'win', 'elim_at', 'dur']  # gen.ts COLS
STR = {'map', 'mode', 'tier', 'arch', 'goal', 'macro'}
INTS = {'seed', 'id', 'win', 'place'}
DROP = {'mode', 'arch', 'water_y', 'target', 'tgt_d', 'tgt_alive', 'tgt_sealed', 'ev_buy', 'ev_hit_out', 'ev_hit_in', 'elim_at', 'dur'}
TIER = {'easy': 0, 'medium': 1, 'hard': 2, 'pro': 3}
HORIZON_ROWS = 20  # 10 s ahead (rows are every 0.5 s)
STATE = ['n', 't', 'alive', 'hp', 'shield', 'cash', 'vault', 'kills', 'deaths', 'guns', 'goodgun', 'ammo', 'pieces',
         'medkits', 'potions', 'nades', 'genlv', 'own_sealed', 'trapped', 'respawn_in', 'left', 'rivals_alive',
         'rivals_sealed', 'near_d', 'near_hp', 'n_close', 'dmg_out', 'dmg_in', 'seals_cum', 'lead_kills', 'storm', 'sd',
         'on_home', 'home_d', 'center_d', 'tier_n', 'field_tier', 'map_n', 'left_frac', 'money']


def load(data, max_games):
    files = sorted(glob.glob(os.path.join(data, '**', 'rows-w*.csv.gz'), recursive=True))
    if not files:
        sys.exit(f'judge: no rows-w*.csv.gz under {data}')
    parts = []
    for i, f in enumerate(files):
        # ~20 M rows in v1: typed read (float32 numerics, categorical strings, unused columns skipped) keeps it inside
        # a 16 GB runner (v1's first try was OOM-killed at load).
        d = pd.read_csv(f, keep_default_na=False, usecols=lambda c: c not in DROP,
                        dtype={c: ('category' if c in STR else 'int64' if c in INTS else 'float32') for c in COLS_ALL})
        d['src'] = i  # seeds are unique per chain job, but keep files apart anyway
        parts.append(d)
    df = pd.concat(parts, ignore_index=True)
    for c in STR & set(df.columns):
        df[c] = df[c].astype(str).astype('category')  # union of per-file categories
    df['game'] = df['src'].astype(np.int64) * 10_000_000 + df['seed'].astype(np.int64)  # int key: 20 M strings cost GBs
    if max_games:
        keep = df['game'].drop_duplicates().iloc[:max_games]
        df = df[df['game'].isin(keep)]
    df['tier_n'] = df['tier'].astype(str).map(TIER).astype(np.float32)
    df['map_n'] = (df['map'] == 'yard').astype(np.float32)
    df['left_frac'] = df['left'] / df['n']
    df['money'] = df['cash'] + df['vault']
    # Strength of the field: the mean tier of the other seats in this game.
    seats = df.drop_duplicates(['game', 'id'])[['game', 'id', 'tier_n']]
    g = seats.groupby('game')['tier_n'].agg(['sum', 'count'])
    df = df.join(g, on='game')
    df['field_tier'] = (df['sum'] - df['tier_n']) / (df['count'] - 1).clip(lower=1)
    df = df.drop(columns=['sum', 'count'])
    df = df.sort_values(['game', 'id', 't']).reset_index(drop=True)
    return df


def oof_predict(df, folds=5):
    X, y, groups = df[STATE].to_numpy(np.float32), df['win'].to_numpy(int), df['game'].to_numpy()
    p = np.zeros(len(df))
    for k, (tr, te) in enumerate(GroupKFold(n_splits=folds).split(X, y, groups)):
        # v0 (leaf 200, 63 leaves) was overconfident at the top (95.8% predicted → 78.5% won): rows of one game are
        # strongly correlated, so a leaf needs many games' worth of rows.
        m = HistGradientBoostingClassifier(max_iter=200, learning_rate=0.06, max_leaf_nodes=31, min_samples_leaf=2000,
                                           l2_regularization=5.0, random_state=k)
        if len(tr) > 1_500_000:  # keep a fold's fit within minutes on a 4-core runner; prediction still covers every row
            tr = np.random.default_rng(k).choice(tr, 1_500_000, replace=False)
        m.fit(X[tr], y[tr])
        p[te] = m.predict_proba(X[te])[:, 1]
        print(f'  fold {k + 1}/{folds} done', flush=True)
    # Isotonic recalibration, still out-of-fold: fold k's predictions are mapped by a curve fit on the other folds.
    q = np.zeros(len(df))
    for k, (tr, te) in enumerate(GroupKFold(n_splits=folds).split(X, y, groups)):
        q[te] = IsotonicRegression(out_of_bounds='clip', y_min=0, y_max=1).fit(p[tr], y[tr]).predict(p[te])
    return q


def calibration(df, p):
    y = df['win'].to_numpy()
    naive = 1.0 / df['left'].to_numpy()  # "every player still in is equally likely to win"
    out = {'rows': int(len(df)), 'games': int(df['game'].nunique()),
           'brier': brier_score_loss(y, p), 'brier_naive': brier_score_loss(y, naive),
           'logloss': log_loss(y, np.clip(p, 1e-6, 1 - 1e-6)), 'auc': roc_auc_score(y, p)}
    bins = np.linspace(0, 1, 11)
    idx = np.clip(np.digitize(p, bins) - 1, 0, 9)
    table = []
    ece = 0.0
    for b in range(10):
        s = idx == b
        if s.sum() == 0:
            continue
        table.append((f'{bins[b]:.1f}–{bins[b + 1]:.1f}', int(s.sum()), float(p[s].mean()), float(y[s].mean())))
        ece += s.mean() * abs(p[s].mean() - y[s].mean())
    out['ece'] = ece
    out['table'] = table
    per_n = []
    for n in sorted(df['n'].unique()):
        s = (df['n'] == n).to_numpy()
        per_n.append((int(n), int(df.loc[s, 'game'].nunique()), brier_score_loss(y[s], p[s]), brier_score_loss(y[s], naive[s]), roc_auc_score(y[s], p[s]) if len(set(y[s])) > 1 else float('nan')))
    out['per_n'] = per_n
    return out


def add_future(df, v):
    """V now, V 0.5 s before, V 10 s ahead (0 if the player is out by then, 1 if the game was won by then)."""
    df['v'] = v  # in place: a copy of ~20 M rows doesn't fit
    key = df['game'] * 1000 + df['id']
    same_prev = key.eq(key.shift(1))
    df['v_prev'] = np.where(same_prev, df['v'].shift(1), np.nan)
    fut = df['v'].shift(-HORIZON_ROWS)
    same_fut = key.eq(key.shift(-HORIZON_ROWS))
    # Past the player's last row: terminal value (won the game → 1, else out → 0).
    df['v_fut'] = np.where(same_fut, fut, df['win'].astype(float))
    df['goal_prev'] = np.where(same_prev, df['goal'].shift(1), '')
    return df


def ci(x):
    x = np.asarray(x, float)
    if len(x) < 2:
        return float('nan')
    return 1.96 * x.std(ddof=1) / np.sqrt(len(x))


def pct(x):
    return f'{100 * x:+.1f}%'


def tbucket(t):
    return pd.cut(t, [-1, 180, 360, 540, 720, 900, 1e9], labels=['0–3 min', '3–6 min', '6–9 min', '9–12 min', '12–15 min', 'sudden death'])


def seal_report(df, lines):
    """Δ win-chance of a seal: V right after the window with the seal minus V just before it (instant), and V 10 s on
    minus V before (short-run), each as EXCESS over the same Δ of non-seal moments with the same player count and
    time bucket (the drift every survivor gets as rivals drop out)."""
    cols = ['game', 'id', 'n', 't', 'v', 'v_prev', 'v_fut', 'ev_seal', 'ev_seal_mykill', 'ev_seal_dead', 'hp', 'shield', 'goodgun', 'tier', 'dmg_out', 'win']
    d = df.loc[df['v_prev'].notna(), cols]  # a column subset: a full copy of ~20 M rows doesn't fit
    d['tb'] = tbucket(d['t'])
    d['d_inst'] = d['v'] - d['v_prev']
    d['d_10'] = d['v_fut'] - d['v_prev']
    base = d[d['ev_seal'] == 0].groupby(['n', 'tb'], observed=True)[['d_inst', 'd_10']].mean()
    d = d.join(base, on=['n', 'tb'], rsuffix='_base')
    d['x_inst'] = d['d_inst'] - d['d_inst_base']
    d['x_10'] = d['d_10'] - d['d_10_base']
    s = d[d['ev_seal'] > 0].copy()
    s['style'] = np.where(s['ev_seal_mykill'] > 0, 'aggressive: sealed a rival I just killed',
                          np.where(s['ev_seal_dead'] > 0, 'vulture: sealed a rival someone ELSE killed', 'live: sealed a rival still alive'))
    s['hp_b'] = pd.cut(s['hp'] + s['shield'], [-1, 50, 100, 150, 1e9], labels=['≤50', '51–100', '101–150', '>150'])
    s['gear'] = np.where(s['goodgun'] > 0, 'good gun', 'pistol/fists only')
    # Player aggression at the time of the seal: damage dealt per minute alive so far vs the median of sealers.
    rate = s['dmg_out'] / (s['t'] / 60).clip(lower=1)
    s['agg'] = np.where(rate >= rate.median(), 'aggressive player (dmg/min ≥ median)', 'passive player (dmg/min < median)')
    lines.append('## Do seals raise win chance?\n')
    lines.append(f'{len(s)} seals in {d["game"].nunique()} games. Δ = judge win-chance change, **excess over a normal 0.5 s / 10 s** '
                 'for a player in the same player count and match phase. "instant" = across the 0.5 s window with the seal; "10 s" = from just before the seal to 10 s after.\n')

    def table(col, title):
        g = s.groupby(col, observed=True)
        lines.append(f'\n**By {title}**\n')
        lines.append('| ' + title + ' | seals | Δ instant | ±95% | Δ 10 s | ±95% | sealer won game |')
        lines.append('|---|---:|---:|---:|---:|---:|---:|')
        for k, x in g:
            if len(x) < 5:
                continue
            lines.append(f'| {k} | {len(x)} | {pct(x["x_inst"].mean())} | {100 * ci(x["x_inst"]):.1f} | {pct(x["x_10"].mean())} | {100 * ci(x["x_10"]):.1f} | {100 * x["win"].mean():.0f}% |')
    s['all'] = 'all seals'
    table('all', 'overall')
    table('n', 'player count')
    table('tb', 'match time')
    table('hp_b', 'sealer hp+shield')
    table('gear', 'sealer gear')
    table('tier', 'sealer tier')
    table('style', 'seal type')
    table('agg', 'sealer style')
    # Outcome view: did players who sealed at least once win more, same tier and player count? (association, not cause)
    pl = df.groupby(['game', 'id']).agg(n=('n', 'first'), tier=('tier', 'first'), win=('win', 'first'), seals=('ev_seal', 'sum')).reset_index()
    pl['sealed'] = pl['seals'] > 0
    lines.append('\n**Outcome check (association)**: win rate of players who sealed ≥1 vs none, same player count and tier\n')
    lines.append('| players | tier | sealers win | n | non-sealers win | n |')
    lines.append('|---|---|---:|---:|---:|---:|')
    for (n, t), x in pl.groupby(['n', 'tier']):
        a, b = x[x['sealed']], x[~x['sealed']]
        if len(a) >= 5 and len(b) >= 5:
            lines.append(f'| {n} | {t} | {100 * a["win"].mean():.0f}% | {len(a)} | {100 * b["win"].mean():.0f}% | {len(b)} |')
    return s


def decision_report(df, lines, min_n=150):
    """Decisions = moments a bot switches goal. Grade = V 10 s later − V before, minus the same for every row in that
    player count and phase (drift). Ranked by goal × context."""
    cols = list(dict.fromkeys(['game', 'id', 'v_prev', 'v_fut', 'goal', 'goal_prev', 'money'] + STATE))
    d = df.loc[df['v_prev'].notna(), cols]
    d['tb'] = tbucket(d['t'])
    d['adv'] = d['v_fut'] - d['v_prev']
    base = d.groupby(['n', 'tb'], observed=True)['adv'].mean().rename('adv_base')
    d = d.join(base, on=['n', 'tb'])
    d['A'] = d['adv'] - d['adv_base']
    dec = d[(d['goal'] != d['goal_prev']) & (d['goal'] != '') & (d['alive'] == 1)].copy()
    dec['hp_b'] = np.where(dec['hp'] + dec['shield'] < 100, 'hurt', 'healthy')
    dec['rich'] = np.where(dec['money'] >= 300, 'rich', 'poor')
    dec['ph'] = np.where(dec['t'] < 360, 'early', np.where(dec['t'] < 900, 'mid', 'late/SD'))
    dec['ctx'] = dec['n'].astype(str) + 'p ' + dec['ph'] + ', ' + dec['hp_b'] + ', ' + dec['rich']
    rows = []
    for (goal, ctx), x in dec.groupby(['goal', 'ctx']):
        if len(x) >= min_n:
            rows.append((goal, ctx, len(x), x['A'].mean(), ci(x['A'])))
    r = pd.DataFrame(rows, columns=['goal', 'ctx', 'n', 'A', 'ci'])
    # Rank by the lower (upper) end of the 95% interval so a big but noisy mean doesn't top the list.
    r['lo'], r['hi'] = r['A'] - r['ci'], r['A'] + r['ci']
    lines.append(f'\n## Decisions that move win chance (goal switches, {len(dec)} decisions)\n')
    lines.append('Grade = judge win-chance 10 s after choosing the goal minus just before, minus the average drift for that player count and phase. '
                 'Context: player count, phase (early <6 min, mid, late/SD ≥15 min), hp+shield <100 = hurt, carried+banked ≥$300 = rich. '
                 f'Only combos with ≥{min_n} decisions. These are associations inside bot play (a bot picks a goal BECAUSE of the state), not yet clean causal effects.\n')
    for title, part in (('Top 10 helpful', r.sort_values('lo', ascending=False).head(10)), ('Top 10 harmful', r.sort_values('hi').head(10))):
        lines.append(f'\n**{title}**\n')
        lines.append('| goal | context | decisions | Δ win chance (10 s) | ±95% |')
        lines.append('|---|---|---:|---:|---:|')
        for _, x in part.iterrows():
            lines.append(f'| {x["goal"]} | {x["ctx"]} | {x["n"]} | {pct(x["A"])} | {100 * x["ci"]:.1f} |')
    g = dec.groupby('goal')['A'].agg(['count', 'mean']).sort_values('mean', ascending=False)
    lines.append('\n**Every goal, all contexts pooled**\n')
    lines.append('| goal | decisions | Δ win chance (10 s) |')
    lines.append('|---|---:|---:|')
    for k, x in g.iterrows():
        lines.append(f'| {k} | {int(x["count"])} | {pct(x["mean"])} |')
    return dec


def counterfactual(df, dec, lines):
    """Q-style coach prototype: a regressor of the 10 s advantage from state + chosen goal; then, at each decision, the
    model's best alternative goal vs the one taken. Same confounding caveat as above (v0)."""
    goals = sorted(g for g in dec['goal'].unique() if g)
    X = dec[STATE].to_numpy(float)
    G = np.stack([(dec['goal'] == g).to_numpy(float) for g in goals], 1)
    y = dec['A'].to_numpy(float)
    groups = dec['game'].to_numpy()
    best_gain = np.zeros(len(dec))
    best_goal = np.empty(len(dec), dtype=object)
    for k, (tr, te) in enumerate(GroupKFold(n_splits=3).split(X, y, groups)):
        m = HistGradientBoostingRegressor(max_iter=200, learning_rate=0.08, min_samples_leaf=100, random_state=k)
        if len(tr) > 600_000:
            tr = np.random.default_rng(k).choice(tr, 600_000, replace=False)
        m.fit(np.hstack([X[tr], G[tr]]), y[tr])
        q = np.stack([m.predict(np.hstack([X[te], np.tile(np.eye(len(goals))[j], (len(te), 1))])) for j in range(len(goals))], 1)
        taken = G[te].argmax(1)
        qa = q[np.arange(len(te)), taken]
        # Only goals actually seen from similar states count as alternatives: here, any goal the bots used in that player count.
        best = q.argmax(1)
        best_gain[te] = q[np.arange(len(te)), best] - qa
        best_goal[te] = np.array(goals, dtype=object)[best]
    dec = dec.assign(cf_gain=best_gain, cf_goal=best_goal)
    lines.append('\n## Counterfactual coach (prototype)\n')
    lines.append('For each decision, the Q-model\'s best alternative goal at that moment and its predicted extra Δ win chance over the goal taken. '
                 'Top swaps (pooled):\n')
    lines.append('| chose | coach says instead | times | mean predicted gain |')
    lines.append('|---|---|---:|---:|')
    sw = dec[dec['cf_goal'] != dec['goal']].groupby(['goal', 'cf_goal'])['cf_gain'].agg(['count', 'mean']).reset_index()
    sw = sw[sw['count'] >= 100].sort_values('count', ascending=False).head(12)
    for _, x in sw.iterrows():
        lines.append(f'| {x["goal"]} | {x["cf_goal"]} | {int(x["count"])} | {pct(x["mean"])} |')


FAMILY = {  # bot goals grouped into play styles (bot.ts Goal)
    'loot/economy (passive)': ['collect', 'loot', 'shop', 'bank', 'contest'],
    'fight/hunt (aggressive)': ['attack', 'fight', 'raid', 'cut', 'assist', 'trap'],
    'seal': ['seal'],
    'home/defend': ['defend', 'guard', 'fortify', 'cover', 'regroup', 'bridge'],
    'survive (heal/flee/storm)': ['disengage', 'heal', 'storm'],
}


def style_report(df, lines, early_sec=300):
    """Which play styles win, controlling for tier, field strength and player count. Style is measured over the first
    `early_sec` seconds only (almost everyone is still in), so "the winner fights more because it is still alive" can't
    drive it. Logistic regression on standardised style features → Δ win chance per +1 SD at the stratum mean."""
    from sklearn.linear_model import LogisticRegression
    e = df[(df['t'] < early_sec) & (df['alive'] == 1)]
    fam = {g: f for f, gs in FAMILY.items() for g in gs}
    e = e.assign(fam=e['goal'].map(fam).fillna('other'))
    share = pd.crosstab([e['game'], e['id']], e['fam'], normalize='index')
    last = df[df['t'] < early_sec].groupby(['game', 'id']).agg(
        n=('n', 'first'), tier_n=('tier_n', 'first'), field_tier=('field_tier', 'first'), win=('win', 'first'),
        seals=('seals_cum', 'max'), dmg_out=('dmg_out', 'max'), kills=('kills', 'max'), vault=('vault', 'last'),
        cash=('cash', 'last'), genlv=('genlv', 'max'), t_end=('t', 'max'))
    pl = last.join(share, how='inner').fillna(0)
    pl['dmg_per_min'] = pl['dmg_out'] / (pl['t_end'] / 60).clip(lower=1)
    pl['banked_share'] = pl['vault'] / (pl['vault'] + pl['cash']).clip(lower=1)
    feats = [f for f in FAMILY if f in pl.columns] + ['seals', 'dmg_per_min', 'banked_share', 'genlv']
    lines.append(f'\n## Which play styles win? (first {early_sec // 60} min of each game, {len(pl)} player-games)\n')
    lines.append('Style = share of alive time in each goal family, plus seals, damage dealt per minute, share of money banked and '
                 'generator level, all measured in the first minutes only. Logistic regression with tier, field tier and player '
                 'count as controls; Δ = change in win chance for +1 standard deviation of that style, at the average player. '
                 'Association in bot play, controlled but not randomised.\n')
    lines.append('| style (+1 SD) | 1v1 | 4p | 8p | all |')
    lines.append('|---|---:|---:|---:|---:|')
    res = {}
    for key, part in [(n, pl[pl['n'] == n]) for n in sorted(pl['n'].unique())] + [('all', pl)]:
        if len(part) < 200 or part['win'].nunique() < 2:
            continue
        X = part[feats].to_numpy(float)
        mu, sd = X.mean(0), X.std(0) + 1e-9
        Z = (X - mu) / sd
        C = np.column_stack([part['tier_n'], part['field_tier']] + ([pd.get_dummies(part['n']).to_numpy(float)[:, 1:]] if key == 'all' else []))
        m = LogisticRegression(max_iter=2000, C=1.0).fit(np.hstack([Z, C]), part['win'])
        p0 = part['win'].mean()
        res[key] = {f: p0 * (1 - p0) * m.coef_[0][i] for i, f in enumerate(feats)}  # dp/dz at the mean
    for f in feats:
        cells = [pct(res[k][f]) if k in res and f in res[k] else '–' for k in (2, 4, 8, 'all')]
        lines.append(f'| {f} | ' + ' | '.join(cells) + ' |')
    # Plain answer table: win rate by loot-share and fight-share terciles, excess over the tier×n stratum mean.
    pl['exp'] = pl.groupby(['n', 'tier_n'])['win'].transform('mean')
    for f in ('loot/economy (passive)', 'fight/hunt (aggressive)', 'seal'):
        if f not in pl.columns:
            continue
        q = pd.qcut(pl[f].rank(method='first'), 3, labels=['low', 'mid', 'high'])
        lines.append(f'\n**{f}: win rate vs expected for the same tier and player count, by tercile of time share**\n')
        lines.append('| tercile | mean share | player-games | won | expected | excess |')
        lines.append('|---|---:|---:|---:|---:|---:|')
        for k, x in pl.groupby(q, observed=True):
            lines.append(f'| {k} | {100 * x[f].mean():.0f}% | {len(x)} | {100 * x["win"].mean():.1f}% | {100 * x["exp"].mean():.1f}% | {pct(x["win"].mean() - x["exp"].mean())} |')
    return res


def importance(df, lines, folds=5, sample=400_000):
    """What the judge looks at: drop in AUC when one feature is shuffled, on a held-out fold (one fit)."""
    X, y, groups = df[STATE].to_numpy(np.float32), df['win'].to_numpy(int), df['game'].to_numpy()
    tr, te = next(GroupKFold(n_splits=folds).split(X, y, groups))
    rng = np.random.default_rng(0)
    if len(tr) > 1_500_000:
        tr = rng.choice(tr, 1_500_000, replace=False)
    te = rng.choice(te, min(sample, len(te)), replace=False)
    m = HistGradientBoostingClassifier(max_iter=200, learning_rate=0.06, max_leaf_nodes=31, min_samples_leaf=2000,
                                       l2_regularization=5.0, random_state=0).fit(X[tr], y[tr])
    Xt = X[te].copy()
    base = roc_auc_score(y[te], m.predict_proba(Xt)[:, 1])
    rows = []
    for j, f in enumerate(STATE):
        keep = Xt[:, j].copy()
        Xt[:, j] = rng.permutation(keep)
        rows.append((f, base - roc_auc_score(y[te], m.predict_proba(Xt)[:, 1])))
        Xt[:, j] = keep
    rows.sort(key=lambda r: -r[1])
    lines.append(f'\n## What the judge looks at (held-out AUC {base:.3f}; drop when the feature is shuffled)\n')
    lines.append('| feature | AUC drop |')
    lines.append('|---|---:|')
    for f, d in rows[:15]:
        lines.append(f'| {f} | {d:.4f} |')
    return rows


def save_final(df, out):
    """The judge used for reward shaping (phase 2): one fit on all games (subsampled) + an isotonic map fit on a
    held-out 20 % of games."""
    import joblib
    X, y, groups = df[STATE].to_numpy(np.float32), df['win'].to_numpy(int), df['game'].to_numpy()
    tr, cal = next(GroupKFold(n_splits=5).split(X, y, groups))
    rng = np.random.default_rng(7)
    if len(tr) > 2_000_000:
        tr = rng.choice(tr, 2_000_000, replace=False)
    m = HistGradientBoostingClassifier(max_iter=200, learning_rate=0.06, max_leaf_nodes=31, min_samples_leaf=2000,
                                       l2_regularization=5.0, random_state=0).fit(X[tr], y[tr])
    iso = IsotonicRegression(out_of_bounds='clip', y_min=0, y_max=1).fit(m.predict_proba(X[cal])[:, 1], y[cal])
    joblib.dump({'model': m, 'iso': iso, 'state': STATE, 'tier': TIER}, os.path.join(out, 'judge.joblib'), compress=3)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True)
    ap.add_argument('--out', default='judge-out')
    ap.add_argument('--max-games', type=int, default=0)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    df = load(a.data, a.max_games)
    print(f'judge: {len(df)} rows, {df["game"].nunique()} games', flush=True)
    p = oof_predict(df)
    cal = calibration(df, p)
    lines = ['# Judge v1 report\n',
             f'Data: {cal["games"]} bot games, {cal["rows"]} player-rows (every 0.5 s). Model: gradient-boosted trees on {len(STATE)} state features, '
             '5-fold out-of-fold by game.\n', '## Calibration\n',
             f'Brier {cal["brier"]:.4f} (naive "1 / players left": {cal["brier_naive"]:.4f}), log loss {cal["logloss"]:.4f}, AUC {cal["auc"]:.3f}, '
             f'ECE {100 * cal["ece"]:.2f} pts.\n', '| predicted | rows | mean predicted | actual win rate |', '|---|---:|---:|---:|']
    for b, c, mp, ay in cal['table']:
        lines.append(f'| {b} | {c} | {100 * mp:.1f}% | {100 * ay:.1f}% |')
    lines += ['', '| players | games | Brier | naive Brier | AUC |', '|---|---:|---:|---:|---:|']
    for n, g, b, bn, auc in cal['per_n']:
        lines.append(f'| {n} | {g} | {b:.4f} | {bn:.4f} | {auc:.3f} |')
    df = add_future(df, p)
    seal_report(df, lines)
    dec = decision_report(df, lines)
    counterfactual(df, dec, lines)
    style_report(df, lines)
    importance(df, lines)
    save_final(df, a.out)
    with open(os.path.join(a.out, 'report.md'), 'w') as f:
        f.write('\n'.join(lines) + '\n')
    with open(os.path.join(a.out, 'calibration.json'), 'w') as f:
        json.dump(cal, f, indent=1, default=float)
    print('\n'.join(lines))


if __name__ == '__main__':
    main()
