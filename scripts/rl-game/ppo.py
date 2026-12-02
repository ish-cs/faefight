"""
Phase 2 full-game macro policy (docs/superpowers/specs/2026-12-01-rl-game-design.md §4–§6): PPO over env.ts workers.

    python scripts/rl-game/ppo.py --judge judge.joblib --out run [--resume run/ckpt.pt] [--minutes 300] [--workers 4]

- Learner = seat 1 of a 1v1 (later 4p / 8p), PRO "hands" (the code bot executes the plan; its aim and movement are
  FOV-gated with human reaction and turn limits). Every 1 s it picks one legal macro+target or "none" (= let the code
  goal brain decide: the common-sense default, favoured at init so gen 0 plays like the code bot).
- Reward: terminal win +1 / loss −1 / time-cap draw −0.5; judge shaping γV(s′) − V(s) (potential-based, so it cannot
  change the optimal policy, only speed credit assignment; V(terminal) = 0); −FLIP_COST per plan change (jitter).
- Curriculum: opponent tier level easy → medium → hard → pro, promoted when the recent training win rate vs the
  current level ≥ PROMOTE.
- Each generation: GEN_GAMES training games, one PPO update. Every EVAL_EVERY gens (and gen 0, and "code" = always
  none = the plain PRO code bot as the baseline): EVAL_GAMES greedy games vs each tier on fixed seeds (paired across
  generations) → eval.jsonl, with the human-likeness numbers of the learner seat (turn rate p90, % ticks over the
  600°/s cap, plan flips per minute) and `defer` = share of decisions that picked "none" (the code brain). Each
  greedy eval also runs a "<label>s" sampled-policy eval (same seeds, own fixed-seed RNG so training's sampling
  stream is untouched): argmax hides the policy once "none" is the per-state mode (smoke gen5 ≡ code bot).
"""
import argparse
import json
import os
import queue
import subprocess
import sys
import threading
import time

import joblib
import numpy as np
import torch
import torch.nn as nn

TIERS = ['easy', 'medium', 'hard', 'pro']
GAMMA, LAM = 0.995, 0.95
FLIP_COST = 0.02  # per change of PLAN (macro:target, or 'none'); same key as env.ts flipsPerMin
# Entropy floor (p1 link 1 collapsed: entropy 1.08 → 0.56 by gen 5 (none_frac .85) → 0.21 gen 11 → 0.000 gen 51+,
# none_frac → 1.000, every eval ≡ code bot). Below ENT_FLOOR the loss pays ENT_FLOOR_COEF × the shortfall, on top
# of the usual small ENT_COEF bonus, so the policy keeps exploring around the gen-5 level instead of collapsing.
ENT_COEF, ENT_FLOOR, ENT_FLOOR_COEF = 0.01, 0.5, 1.0
PROMOTE = 0.65
GEN_GAMES, EVAL_EVERY = 48, 20
# eval games per tier (paired fixed seeds); PRO gets 192 distinct seeds so a ~7-pt gain over the code bot resolves
EVAL_GAMES = {'easy': 48, 'medium': 48, 'hard': 48, 'pro': 192}
EVAL_RESERVE_MIN = 30  # don't start a gen that ends in an eval with less than this left (job timeout is 350 min)
# AWR pretrain (fresh start only): AWR_GAMES games (equal per tier) with the code bot in the seat, but on
# AWR_EPS of decisions a uniformly random candidate instead; advantage = λ-return of the judge-shaped reward
# (judge V is the baseline); fit π with weights exp(A/(AWR_BETA·std A)) clipped at AWR_WMAX; value head on the
# same return.
AWR_GAMES, AWR_EPS, AWR_BETA, AWR_WMAX, AWR_EPOCHS, AWR_HOLDOUT = 480, 0.15, 0.5, 100.0, 20, 0.1  # WMAX > (1−ε)k/ε ≈ 28, else a candidate can never overtake defer
AWR_SEED0 = 2_000_000
AWR_LAM = 0.8  # short horizon (~5 decisions): the λ=0.95 return carries the ±1 terminal back ~18 steps → too noisy
EVAL_SEED0, TRAIN_SEED0 = 900_000, 1_000_000


class Judge:
    """V(s) = calibrated P(win) from the judge v1 artifact (judge.py save_final), on the learner's gen.ts row."""

    def __init__(self, path, cols):
        j = joblib.load(path)  # our own judge artifact (judge.py save_final on this repo's runner), trusted
        self.m, self.iso, self.state, self.tier = j['model'], j['iso'], j['state'], j['tier']
        self.ix = {c: i for i, c in enumerate(cols)}

    def feats(self, row, opp):
        g = lambda c: float(row[self.ix[c]])
        d = {c: g(c) for c in self.state if c in self.ix}
        d['tier_n'] = float(self.tier[row[self.ix['tier']]])
        d['field_tier'] = float(self.tier[opp])
        d['map_n'] = 1.0 if row[self.ix['map']] == 'yard' else 0.0
        d['left_frac'] = g('left') / g('n')
        d['money'] = g('cash') + g('vault')
        return [d[c] for c in self.state]

    def v(self, rows, opp):
        if not rows:
            return np.zeros(0)
        X = np.asarray([self.feats(r, opp) for r in rows], np.float32)
        return self.iso.predict(self.m.predict_proba(X)[:, 1])


class Net(nn.Module):
    def __init__(self, nfeat, nstate, h=128):
        super().__init__()
        self.nstate = nstate
        self.cand = nn.Sequential(nn.Linear(nfeat, h), nn.Tanh(), nn.Linear(h, h), nn.Tanh(), nn.Linear(h, 1))
        self.none = nn.Sequential(nn.Linear(nstate, h), nn.Tanh(), nn.Linear(h, 1))
        self.val = nn.Sequential(nn.Linear(nstate, h), nn.Tanh(), nn.Linear(h, h), nn.Tanh(), nn.Linear(h, 1))
        with torch.no_grad():  # common sense up front: "none" (the code brain) is the likely pick at init
            self.none[-1].bias.fill_(2.0)
            self.cand[-1].weight.mul_(0.1)

    def forward(self, x, mask):
        """x [B, K, F] candidates (padded), mask [B, K] → logits [B, K+1] (last = none), value [B]."""
        s = x[:, 0, :self.nstate]
        lc = self.cand(x).squeeze(-1).masked_fill(~mask, -1e9)
        return torch.cat([lc, self.none(s)], 1), self.val(s).squeeze(-1)


def norm(x):  # features are already O(1)–O(10); squash the long tails
    return np.sign(x) * np.log1p(np.abs(x))


class Worker(threading.Thread):
    """One env.ts process. Takes game configs from `jobs`, plays them with the shared policy, puts episodes on `done`."""

    def __init__(self, k, trainer):
        super().__init__(daemon=True)
        self.k, self.T = k, trainer
        self.p = subprocess.Popen(['tsx', 'scripts/rl-game/env.ts'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
        self.hello = self.read()
        if self.hello.get('t') != 'ready':
            raise RuntimeError(f'worker {k}: bad hello {self.hello}')

    def read(self):
        while True:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError(f'worker {self.k}: env exited (code {self.p.poll()})')
            if line.startswith('{'):
                return json.loads(line)

    def write(self, o):
        self.p.stdin.write(json.dumps(o) + '\n')
        self.p.stdin.flush()

    def run(self):
        try:
            while True:
                job = self.T.jobs.get()
                if job is None:
                    self.write({'t': 'stop'})
                    return
                self.T.done.put(self.play(job))
        except Exception as e:  # fail loudly: the main thread sees it
            self.T.done.put({'error': f'worker {self.k}: {e!r}'})

    def play(self, job):
        self.write({'t': 'game', 'seed': job['seed'], 'opp': job['opp'], 'hands': 'pro', 'n': 2, 'rec': job.get('rec')})
        ep = {'job': job, 'x': [], 'a': [], 'logp': [], 'v': [], 'rows': [], 'plan': []}
        while True:
            m = self.read()
            if m['t'] == 'end':
                ep.update(win=m['win'], draw=m['draw'], time=m['time'], hl=m['hl'], hl_opp=m['hlOpp'], final_row=m['row'])
                return ep
            x = norm(np.asarray(m['x'], np.float32))
            a, logp, v = self.T.act(x, job['mode'])
            self.write({'a': a if a < len(x) else -1})
            c = m['c']  # [[macro, target], ...] aligned with x; fail loudly if env stops sending it
            if len(c) != len(x):
                raise ValueError(f'env sent {len(c)} candidate keys for {len(x)} feature rows')
            ep['plan'].append(f'{c[a][0]}:{c[a][1]}' if a < len(x) else 'none')
            ep['x'].append(x); ep['a'].append(a); ep['logp'].append(logp); ep['v'].append(v); ep['rows'].append(m['row'])


class Trainer:
    def __init__(self, a):
        self.a = a
        self.jobs, self.done = queue.Queue(), queue.Queue()
        self.workers = [Worker(k, self) for k in range(a.workers)]
        h = self.workers[0].hello
        self.judge = Judge(a.judge, h['cols'])
        self.net = Net(h['nfeat'], h['nstate'])
        self.opt = torch.optim.Adam(self.net.parameters(), lr=3e-4)
        self.lock = threading.Lock()
        self.eval_rng = torch.Generator().manual_seed(EVAL_SEED0)
        self.awr_rng = torch.Generator().manual_seed(AWR_SEED0)
        if 'isRule' not in h:
            sys.exit('ppo: env.ts ready message has no isRule index (needed for AWR agreement metrics)')
        self.is_rule = int(h['isRule'])
        self.gen, self.level, self.recent, self.seed = 0, 0, [], TRAIN_SEED0
        if a.resume:
            c = torch.load(a.resume, weights_only=False)  # our own checkpoint from the previous chain run (trusted artifact)
            self.net.load_state_dict(c['net']); self.opt.load_state_dict(c['opt'])
            self.gen, self.level, self.recent, self.seed = c['gen'], c['level'], c['recent'], c['seed']
            print(f'resumed gen {self.gen}, level {TIERS[self.level]}', flush=True)
        for w in self.workers:
            w.start()

    @torch.no_grad()
    def act(self, x, mode):
        k = len(x)
        if mode == 'code':
            return k, 0.0, 0.0
        with self.lock:
            logits, v = self.net(torch.from_numpy(x)[None], torch.ones(1, k, dtype=torch.bool))
        if mode == 'greedy':
            a = int(logits[0].argmax())
            return a, 0.0, float(v[0])
        if mode == 'explore':  # AWR data: code bot, but a uniformly random candidate on AWR_EPS of decisions
            with self.lock:
                u = float(torch.rand(1, generator=self.awr_rng)); j = int(torch.randint(k, (1,), generator=self.awr_rng))
            return (j if u < AWR_EPS else k), 0.0, float(v[0])
        if mode == 'evalsample':  # eval-only sampling on its own generator: leaves the training RNG stream alone
            with self.lock:
                a = int(torch.multinomial(torch.softmax(logits[0], -1), 1, generator=self.eval_rng))
            return a, 0.0, float(v[0])
        d = torch.distributions.Categorical(logits=logits[0])
        a = d.sample()
        return int(a), float(d.log_prob(a)), float(v[0])

    def run_games(self, jobs):
        for j in jobs:
            self.jobs.put(j)
        eps = []
        for _ in jobs:
            e = self.done.get(timeout=1800)
            if 'error' in e:
                sys.exit(f'ppo: {e["error"]}')
            eps.append(e)
        return eps

    def rewards(self, e):
        """Per-decision rewards: judge shaping + flip cost, terminal outcome on the last decision."""
        n = len(e['a'])
        if n == 0:
            return np.zeros(0)
        V = self.judge.v(e['rows'], e['job']['opp'])
        r = np.zeros(n)
        r[:-1] = GAMMA * V[1:] - V[:-1]
        R = 1.0 if e['win'] else (-0.5 if e['draw'] else -1.0)
        r[-1] = R - V[-1]
        # was raw candidate indices: the list is rebuilt every 1 s (and none = len(x) moves), so any macro pick paid
        # ~FLIP_COST nearly every step (~150 decisions/game ⇒ up to −3/game vs ±1 terminal) → pushed toward defer.
        flips = np.r_[0, [float(p != q) for p, q in zip(e['plan'][1:], e['plan'][:-1])]]
        return r - FLIP_COST * flips

    def update(self, eps):
        X, A, LP, ADV, RET = [], [], [], [], []
        for e in eps:
            n = len(e['a'])
            if n == 0:
                continue
            r, v = self.rewards(e), np.asarray(e['v'])
            adv, last = np.zeros(n), 0.0
            for t in reversed(range(n)):
                nv = v[t + 1] if t + 1 < n else 0.0
                last = r[t] + GAMMA * nv - v[t] + GAMMA * LAM * last
                adv[t] = last
            X += e['x']; A += e['a']; LP += e['logp']; ADV += list(adv); RET += list(adv + v)
        N, K = len(X), max(len(x) for x in X)
        F = X[0].shape[1]
        xb = np.zeros((N, K, F), np.float32); mb = np.zeros((N, K), bool)
        a = np.asarray(A)
        for i, x in enumerate(X):
            xb[i, :len(x)] = x; mb[i, :len(x)] = True
            if a[i] == len(x):
                a[i] = K  # "none" is the last logit after padding
        xb, mb, a = torch.from_numpy(xb), torch.from_numpy(mb), torch.from_numpy(a)
        lp0, adv, ret = torch.tensor(LP, dtype=torch.float32), torch.tensor(ADV, dtype=torch.float32), torch.tensor(RET, dtype=torch.float32)
        adv = (adv - adv.mean()) / (adv.std() + 1e-8)
        stats = []
        with self.lock:
            for _ in range(4):
                for idx in torch.randperm(N).split(512):
                    logits, v = self.net(xb[idx], mb[idx])
                    d = torch.distributions.Categorical(logits=logits)
                    ratio = (d.log_prob(a[idx]) - lp0[idx]).exp()
                    pg = -torch.min(ratio * adv[idx], ratio.clamp(0.8, 1.2) * adv[idx]).mean()
                    vl = ((v - ret[idx]) ** 2).mean()
                    ent = d.entropy().mean()
                    loss = pg + 0.5 * vl - ENT_COEF * ent + ENT_FLOOR_COEF * torch.relu(ENT_FLOOR - ent)
                    self.opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(self.net.parameters(), 0.5); self.opt.step()
                    stats.append((float(pg), float(vl), float(ent)))
        s = np.mean(stats, 0)
        none = float((a == K).float().mean()) if N else 0.0
        return {'decisions': N, 'pg': s[0], 'vloss': s[1], 'entropy': s[2], 'none_frac': none}

    def evaluate(self, label, mode):
        jobs = [{'seed': EVAL_SEED0 + k, 'opp': t, 'mode': mode,
                 'rec': os.path.join(self.a.out, 'replays', f'{label}-{t}.faereplay') if k == 0 else None}
                for t in TIERS for k in range(EVAL_GAMES[t])]
        if mode == 'evalsample':
            self.eval_rng.manual_seed(EVAL_SEED0 + self.gen)
        eps = self.run_games(jobs)
        row = {'label': label, 'gen': self.gen, 'level': TIERS[self.level], 'games': EVAL_GAMES['easy'], 'mode': mode}
        row.update({t + '_n': EVAL_GAMES[t] for t in TIERS})
        dec = [(a, len(x)) for e in eps for a, x in zip(e['a'], e['x'])]
        row['defer'] = float(np.mean([a >= k for a, k in dec])) if dec else 1.0
        for t in TIERS:
            dt = [(a, len(x)) for e in eps if e['job']['opp'] == t for a, x in zip(e['a'], e['x'])]
            row[t + '_defer'] = float(np.mean([a >= k for a, k in dt])) if dt else 1.0
        for t in TIERS:
            es = [e for e in eps if e['job']['opp'] == t]
            row[t] = float(np.mean([e['win'] for e in es]))
            row[t + '_draw'] = float(np.mean([e['draw'] for e in es]))
        hl = [e['hl'] for e in eps]
        row['hl'] = {k: float(np.mean([h[k] for h in hl])) for k in hl[0]}
        row['hl_opp'] = {k: float(np.mean([e['hl_opp'][k] for e in eps])) for k in hl[0]}
        with open(os.path.join(self.a.out, 'eval.jsonl'), 'a') as f:
            f.write(json.dumps(row) + '\n')
        print('EVAL', json.dumps(row), flush=True)

    def save(self):
        torch.save({'net': self.net.state_dict(), 'opt': self.opt.state_dict(), 'gen': self.gen, 'level': self.level,
                    'recent': self.recent, 'seed': self.seed}, os.path.join(self.a.out, 'ckpt.pt'))
        torch.save(self.net.state_dict(), os.path.join(self.a.out, 'gens', f'gen_{self.gen:04d}.pt'))

    def awr_pretrain(self):
        jobs = [{'seed': AWR_SEED0 + k, 'opp': TIERS[k % 4], 'mode': 'explore'} for k in range(AWR_GAMES)]
        t0 = time.time()
        eps = self.run_games(jobs)
        nh = max(1, int(len(eps) * AWR_HOLDOUT))
        rows = []  # (x, a, adv, explored, game index)
        for gi, e in enumerate(eps):
            n = len(e['a'])
            if n == 0:
                continue
            r, adv, last = self.rewards(e), np.zeros(n), 0.0
            for t in reversed(range(n)):
                last = r[t] + GAMMA * AWR_LAM * last
                adv[t] = last
            rows += [(x, a, float(g), gi) for x, a, g in zip(e['x'], e['a'], adv)]
        if not rows:
            sys.exit('ppo: AWR collected no decisions')
        tr = [q for q in rows if q[3] < len(eps) - nh]; ho = [q for q in rows if q[3] >= len(eps) - nh]
        K = max(len(q[0]) for q in rows); F = rows[0][0].shape[1]
        def pad(qs):
            xb = np.zeros((len(qs), K, F), np.float32); mb = np.zeros((len(qs), K), bool); ab = np.zeros(len(qs), np.int64)
            for i, (x, a, _, _) in enumerate(qs):
                xb[i, :len(x)] = x; mb[i, :len(x)] = True; ab[i] = K if a >= len(x) else a
            return torch.from_numpy(xb), torch.from_numpy(mb), torch.from_numpy(ab)
        xb, mb, ab = pad(tr)
        g = torch.tensor([q[2] for q in tr], dtype=torch.float32)
        # plain AWR fits π ∝ μ·e^{A/β} (μ = behaviour: none 1−ε, each candidate ε/k): the code bot is the prior and
        # a candidate beats defer in argmax only when A_c − A_none > β·ln((1−ε)k/ε) ≈ 3.3β = ~1.7 std. Dividing by μ
        # instead was tried in the stub: with NO signal it dropped the code bot (argmax defer 15%) → unsafe.
        w = torch.exp((g - g.mean()) / (AWR_BETA * g.std() + 1e-8)).clamp(max=AWR_WMAX)
        w = w / w.mean()
        with self.lock:
            for _ in range(AWR_EPOCHS):
                for idx in torch.randperm(len(tr)).split(512):
                    logits, v = self.net(xb[idx], mb[idx])
                    lp = torch.distributions.Categorical(logits=logits).log_prob(ab[idx])
                    loss = -(w[idx] * lp).mean() + 0.5 * ((v - g[idx]) ** 2).mean()
                    self.opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(self.net.parameters(), 0.5); self.opt.step()
            hx, hm, ha = pad(ho)
            logits, _ = self.net(hx, hm)
        pick = logits.argmax(1)
        none_h = ha == K  # held-out decisions where the code bot itself decided
        is_rule = hx[torch.arange(len(ho)), pick.clamp(max=K - 1), self.is_rule] > 0
        agree = (pick == K) | ((pick < K) & is_rule)
        def ci(v):
            v = np.asarray(v, float)
            return [float(v.mean()), float(1.96 * v.std() / np.sqrt(len(v)))] if len(v) > 1 else [float('nan'), float('nan')]
        all_x = [q for q in rows]
        expl = [q for q in all_x if q[1] < len(q[0])]
        ex_rule = [q[2] for q in expl if q[0][q[1], self.is_rule] > 0]
        ex_other = [q[2] for q in expl if q[0][q[1], self.is_rule] <= 0]
        m = {'games': len(eps), 'decisions': len(rows), 'train': len(tr), 'holdout': len(ho), 'sec': round(time.time() - t0, 1),
             'explore_frac': len(expl) / len(rows),
             'agree_code': float(agree[none_h].float().mean()) if bool(none_h.any()) else float('nan'),
             'argmax_defer': float((pick == K).float().mean()),
             'argmax_other': float(((pick < K) & ~is_rule).float().mean()),
             'adv_defer': ci([q[2] for q in all_x if q[1] >= len(q[0])]), 'adv_explore_rule': ci(ex_rule),
             'adv_explore_other': ci(ex_other), 'win': float(np.mean([e['win'] for e in eps]))}
        with open(os.path.join(self.a.out, 'awr.jsonl'), 'a') as f:
            f.write(json.dumps(m) + '\n')
        print('AWR', json.dumps(m), flush=True)
        self.save()

    def loop(self):
        deadline = time.time() + self.a.minutes * 60
        os.makedirs(os.path.join(self.a.out, 'gens'), exist_ok=True)
        os.makedirs(os.path.join(self.a.out, 'replays'), exist_ok=True)
        if self.gen == 0:
            self.evaluate('code', 'code')  # baseline: the plain PRO code bot in the learner seat
            if AWR_GAMES > 0:
                self.awr_pretrain()
            self.evaluate('gen0', 'greedy')
            self.evaluate('gen0s', 'evalsample')
        while time.time() < deadline:
            if (self.gen + 1) % EVAL_EVERY == 0 and time.time() > deadline - EVAL_RESERVE_MIN * 60:
                print(f'stop before gen {self.gen + 1}: its eval would not fit before the deadline', flush=True)
                break
            jobs = []
            for _ in range(GEN_GAMES):
                rng = np.random.default_rng(self.seed)
                lv = self.level if rng.random() < 0.6 or self.level == 0 else int(rng.integers(0, self.level))
                jobs.append({'seed': self.seed, 'opp': TIERS[lv], 'mode': 'sample', 'lv': lv})
                self.seed += 1
            t0 = time.time()
            eps = self.run_games(jobs)
            st = self.update(eps)
            self.gen += 1
            self.recent = (self.recent + [e['win'] for e in eps if e['job']['lv'] == self.level])[-40:]
            wr = float(np.mean(self.recent)) if self.recent else 0.0
            promoted = False
            if len(self.recent) >= 40 and wr >= PROMOTE and self.level < 3:
                self.level += 1; self.recent = []; promoted = True
            st.update(gen=self.gen, level=TIERS[self.level], train_win=float(np.mean([e['win'] for e in eps])), recent_wr=wr,
                      promoted=promoted, sec=round(time.time() - t0, 1), sim_sec=float(np.sum([e['time'] for e in eps])))
            with open(os.path.join(self.a.out, 'train.jsonl'), 'a') as f:
                f.write(json.dumps(st) + '\n')
            print('GEN', json.dumps(st), flush=True)
            self.save()
            if self.gen % EVAL_EVERY == 0:
                self.evaluate(f'gen{self.gen}', 'greedy')
                self.evaluate(f'gen{self.gen}s', 'evalsample')
        for _ in self.workers:
            self.jobs.put(None)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--judge', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--resume', default='')
    ap.add_argument('--minutes', type=float, default=300)
    ap.add_argument('--workers', type=int, default=4)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    torch.set_num_threads(1)
    Trainer(a).loop()


if __name__ == '__main__':
    main()
