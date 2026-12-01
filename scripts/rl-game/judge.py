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
        d = pd.read_csv(f, keep_default_na=False, low_memory=False)
        d['src'] = i  # seeds are unique per chain job, but keep files apart anyway
        parts.append(d)
    df = pd.concat(parts, ignore_index=True)
    df['game'] = df['src'].astype(str) + ':' + df['seed'].astype(str)
    if max_games:
        keep = df['game'].drop_duplicates().iloc[:max_games]
        df = df[df['game'].isin(keep)]
    df['tier_n'] = df['tier'].map(TIER).astype(float)
    df['map_n'] = (df['map'] == 'yard').astype(int)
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
    X, y, groups = df[STATE].to_numpy(float), df['win'].to_numpy(int), df['game'].to_numpy()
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
    df = df.copy()
    df['v'] = v
    key = df['game'] + '#' + df['id'].astype(str)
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
    d = df.dropna(subset=['v_prev']).copy()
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
    d = df.dropna(subset=['v_prev']).copy()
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
    lines = ['# Judge v0 report\n',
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
    with open(os.path.join(a.out, 'report.md'), 'w') as f:
        f.write('\n'.join(lines) + '\n')
    with open(os.path.join(a.out, 'calibration.json'), 'w') as f:
        json.dump(cal, f, indent=1, default=float)
    print('\n'.join(lines))


if __name__ == '__main__':
    main()
