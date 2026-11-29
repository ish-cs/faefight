"""PPO self-play trainer for the RL duel arena (research only; nothing ships to the game).

    python scripts/rl-duel/ppo.py --out runs/x [--resume runs/x/ckpt.pt] [--minutes 330] [--workers 3] [--envs 16]

Learns from scratch: rewards only (damage dealt/taken, kill, death, time). Opponents follow a curriculum
static -> strafe -> easy -> medium -> hard -> pro, mixed with earlier stages and past snapshots of itself
(league-lite). Every --eval-every updates: 50 duels vs each code tier (Easy/Medium/Hard/PRO), one recorded as a
.faereplay (gen_XXXX_<tier>.faereplay), the policy saved as gens/gen_XXXX.pt. Writes log.jsonl / eval.jsonl.
"""
import argparse, json, math, os, random, subprocess, sys, time
from collections import deque, defaultdict

import numpy as np
import torch
import torch.nn as nn

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
STAGES = ['static', 'strafe', 'easy', 'medium', 'hard', 'pro']
# Win rate (rolling, vs the stage's own opponent) that moves the curriculum on.
ADVANCE = {'static': 0.9, 'strafe': 0.8, 'easy': 0.6, 'medium': 0.55, 'hard': 0.5}
TIERS = ['easy', 'medium', 'hard', 'pro']


# ---------------------------------------------------------------------------------------------- env bridge
class Worker:
    def __init__(self, n, seed):
        tsx = os.path.join(ROOT, 'node_modules', '.bin', 'tsx')
        if not os.path.exists(tsx):
            raise SystemExit(f'ppo: {tsx} missing (pnpm install first)')
        self.p = subprocess.Popen([tsx, os.path.join(HERE, 'server.ts')], cwd=ROOT, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, bufsize=1 << 20, text=True)
        self.n = n
        self.send({'cmd': 'init', 'n': n, 'seed': seed})
        self.meta = self.recv()

    def send(self, m):
        self.p.stdin.write(json.dumps(m) + '\n')
        self.p.stdin.flush()

    def recv(self):
        line = self.p.stdout.readline()
        if not line:
            raise SystemExit(f'ppo: env worker {self.p.pid} died (exit {self.p.poll()}); see its stderr above')
        return json.loads(line)

    def close(self):
        try:
            self.send({'cmd': 'close'}); self.recv()
        except Exception as e:  # noqa: BLE001 - shutting down; report, don't mask the real error
            print(f'ppo: worker close: {e}', file=sys.stderr)
        self.p.wait(timeout=60)


class VecEnv:
    """W node processes x E envs; steps all workers in parallel (write all, then read all)."""

    def __init__(self, workers, envs, seed):
        self.ws = [Worker(envs, seed * 100 + i) for i in range(workers)]
        self.n = workers * envs
        self.obs_dim = self.ws[0].meta['obsDim']
        self.heads = self.ws[0].meta['heads']

    def _split(self, xs):
        e = self.ws[0].n
        return [xs[i * e:(i + 1) * e] for i in range(len(self.ws))]

    def _gather(self, rs):
        out = defaultdict(list)
        for r in rs:
            for k, v in r.items():
                out[k].extend(v)
        return out

    def reset(self, opp, rec=None):
        rec = rec or [None] * self.n
        for w, o, rc in zip(self.ws, self._split(opp), self._split(rec)):
            w.send({'cmd': 'reset', 'opp': o, 'rec': rc})
        return self._gather([w.recv() for w in self.ws])

    def step(self, a, b, opp, rec=None):
        rec = rec or [None] * self.n
        for w, aa, bb, o, rc in zip(self.ws, self._split(a), self._split(b), self._split(opp), self._split(rec)):
            w.send({'cmd': 'step', 'a': aa, 'b': bb, 'opp': o, 'rec': rc})
        return self._gather([w.recv() for w in self.ws])

    def close(self):
        for w in self.ws:
            w.close()


# ---------------------------------------------------------------------------------------------- model
class RunningNorm:
    def __init__(self, dim):
        self.mean = np.zeros(dim); self.var = np.ones(dim); self.count = 1e-4

    def update(self, x):
        bm, bv, bc = x.mean(0), x.var(0), x.shape[0]
        d = bm - self.mean; tot = self.count + bc
        self.mean = self.mean + d * bc / tot
        self.var = (self.var * self.count + bv * bc + d ** 2 * self.count * bc / tot) / tot
        self.count = tot

    def __call__(self, x):
        return np.clip((x - self.mean) / np.sqrt(self.var + 1e-8), -8, 8)

    def state(self):
        return {'mean': self.mean.tolist(), 'var': self.var.tolist(), 'count': self.count}

    def load(self, s):
        self.mean = np.array(s['mean']); self.var = np.array(s['var']); self.count = s['count']


def mlp(i, o, h=256):
    return nn.Sequential(nn.Linear(i, h), nn.Tanh(), nn.Linear(h, h), nn.Tanh(), nn.Linear(h, o))


class Policy(nn.Module):
    def __init__(self, obs_dim, heads):
        super().__init__()
        self.heads = list(heads)
        self.pi = mlp(obs_dim, sum(heads))
        self.v = mlp(obs_dim, 1)
        with torch.no_grad():  # small initial logits: the first generation acts close to uniformly at random
            self.pi[-1].weight.mul_(0.01); self.pi[-1].bias.zero_()

    def dists(self, x):
        return [torch.distributions.Categorical(logits=l) for l in torch.split(self.pi(x), self.heads, dim=-1)]

    def act(self, x):
        ds = self.dists(x)
        a = torch.stack([d.sample() for d in ds], -1)
        return a, sum(d.log_prob(a[:, i]) for i, d in enumerate(ds)), self.v(x).squeeze(-1)

    def evaluate(self, x, a):
        ds = self.dists(x)
        lp = sum(d.log_prob(a[:, i]) for i, d in enumerate(ds))
        ent = sum(d.entropy() for d in ds)
        return lp, ent, self.v(x).squeeze(-1)


class Frozen:
    """A past policy (snapshot) with its own obs normalisation, used as an opponent."""

    def __init__(self, obs_dim, heads, snap):
        self.net = Policy(obs_dim, heads); self.net.load_state_dict(snap['model']); self.net.eval()
        self.norm = RunningNorm(obs_dim); self.norm.load(snap['norm'])

    @torch.no_grad()
    def act(self, obs):
        x = torch.as_tensor(self.norm(np.asarray(obs)), dtype=torch.float32)
        return self.net.act(x)[0].tolist()


# ---------------------------------------------------------------------------------------------- training
def pick_opp(stage, pool_n, rng):
    cur = STAGES[stage]
    r = rng.random()
    if stage >= 2 and pool_n and r < 0.15:
        return 'policy'
    if stage > 0 and r < 0.4:
        return STAGES[rng.randrange(stage)]
    return cur


def snapshot(model, norm):
    return {'model': {k: v.detach().clone() for k, v in model.state_dict().items()}, 'norm': norm.state()}


def run_eval(args, model, norm, gen, out):
    """50 duels vs each tier (stochastic policy, as trained); records the first duel vs each tier."""
    env = VecEnv(args.eval_workers, args.eval_envs, seed=10_000 + gen)
    n = env.n
    want = {t: args.eval_duels for t in TIERS}
    started = {t: 0 for t in TIERS}
    res = {t: {'win': 0, 'loss': 0, 'draw': 0, 'dealt': 0.0, 'taken': 0.0} for t in TIERS}
    os.makedirs(os.path.join(out, 'replays'), exist_ok=True)
    recorded = set()

    def next_opp():
        for t in TIERS:  # fill tiers in turn, so every tier gets exactly eval_duels rounds started
            if started[t] < want[t]:
                started[t] += 1
                rec = None
                if t not in recorded:
                    recorded.add(t); rec = os.path.join(out, 'replays', f'gen_{gen:04d}_{t}.faereplay')
                return t, rec
        return 'static', None  # filler once every tier is booked (results ignored)

    # Every booking starts once its env's current round ends; the first eval_duels per tier are booked up front
    # (then filler), so the counted rounds are a fixed set, not the fastest-finishing ones.
    cur = [next_opp() for _ in range(n)]
    nxt = [next_opp() for _ in range(n)]
    o = env.reset([c[0] for c in cur], [c[1] for c in cur])
    done_n = 0
    while done_n < args.eval_duels * len(TIERS):
        with torch.no_grad():
            a = model.act(torch.as_tensor(norm(np.asarray(o['obs'])), dtype=torch.float32))[0].tolist()
        r = env.step(a, [None] * n, [x[0] for x in nxt], [x[1] for x in nxt])
        for i in range(n):
            if r['d'][i]:
                inf = r['info'][i]
                if cur[i][0] in TIERS:
                    t = inf['opp']; res[t][inf['outcome']] += 1; res[t]['dealt'] += inf['dealt']; res[t]['taken'] += inf['taken']
                    done_n += 1
                cur[i] = nxt[i]; nxt[i] = next_opp()
        o = r
    env.close()
    summary = {'gen': gen}
    for t in TIERS:
        k = sum(res[t][x] for x in ('win', 'loss', 'draw'))
        summary[t] = {**res[t], 'n': k, 'winRate': res[t]['win'] / max(1, k),
                      'dealt': round(res[t]['dealt'] / max(1, k), 1), 'taken': round(res[t]['taken'] / max(1, k), 1)}
    return summary


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', required=True)
    ap.add_argument('--resume', default='')
    ap.add_argument('--minutes', type=float, default=330)
    ap.add_argument('--max-updates', type=int, default=10 ** 9)
    ap.add_argument('--workers', type=int, default=3)
    ap.add_argument('--envs', type=int, default=16)
    ap.add_argument('--steps', type=int, default=128, help='rollout length per env per update')
    ap.add_argument('--eval-every', type=int, default=600)
    ap.add_argument('--eval-duels', type=int, default=50)
    ap.add_argument('--eval-workers', type=int, default=3)
    ap.add_argument('--eval-envs', type=int, default=8)
    ap.add_argument('--snap-every', type=int, default=25)
    ap.add_argument('--seed', type=int, default=1)
    ap.add_argument('--lr', type=float, default=3e-4)
    args = ap.parse_args()
    torch.set_num_threads(1)
    os.makedirs(os.path.join(args.out, 'gens'), exist_ok=True)
    rng = random.Random(args.seed); torch.manual_seed(args.seed); np.random.seed(args.seed)
    t_start = time.time()

    env = VecEnv(args.workers, args.envs, args.seed + int(time.time()) % 100000)
    n, T = env.n, args.steps
    model = Policy(env.obs_dim, env.heads)
    opt = torch.optim.Adam(model.parameters(), lr=args.lr, eps=1e-5)
    norm = RunningNorm(env.obs_dim)
    st = {'update': 0, 'steps': 0, 'stage': 0, 'gen': 0, 'pool': [], 'wall': 0.0, 'stageAt': []}
    if args.resume:
        ck = torch.load(args.resume, weights_only=True)
        model.load_state_dict(ck['model']); opt.load_state_dict(ck['opt']); norm.load(ck['norm'])
        st = ck['state']
        print(f"ppo: resumed update {st['update']} steps {st['steps']} stage {STAGES[st['stage']]}", flush=True)
    recent = defaultdict(lambda: deque(maxlen=300))  # per opponent: outcome==win
    rets = deque(maxlen=200)

    def save():
        st['wall'] += time.time() - t_mark[0]; t_mark[0] = time.time()
        tmp = os.path.join(args.out, 'ckpt.pt.tmp')
        torch.save({'model': model.state_dict(), 'opt': opt.state_dict(), 'norm': norm.state(), 'state': st}, tmp)
        os.replace(tmp, os.path.join(args.out, 'ckpt.pt'))

    t_mark = [time.time()]
    logf = open(os.path.join(args.out, 'log.jsonl'), 'a')
    evalf = open(os.path.join(args.out, 'eval.jsonl'), 'a')

    def do_eval():
        t0 = time.time()
        s = run_eval(args, model, norm, st['gen'], args.out)
        s.update({'update': st['update'], 'steps': st['steps'], 'stage': STAGES[st['stage']], 'evalSec': round(time.time() - t0)})
        torch.save(snapshot(model, norm), os.path.join(args.out, 'gens', f"gen_{st['gen']:04d}.pt"))
        evalf.write(json.dumps(s) + '\n'); evalf.flush()
        print('eval', json.dumps({k: (v['winRate'] if isinstance(v, dict) else v) for k, v in s.items()}), flush=True)
        st['gen'] += 1

    if st['update'] == 0 and st['gen'] == 0:
        do_eval()  # generation 0: the untrained policy

    opp = [pick_opp(st['stage'], len(st['pool']), rng) for _ in range(n)]
    o = env.reset(opp)
    frozen = Frozen(env.obs_dim, env.heads, st['pool'][-1]) if st['pool'] else None
    last_save = time.time()
    while st['update'] < args.max_updates and (time.time() - t_start) / 60 < args.minutes:
        t0 = time.time()
        if st['pool']:
            frozen = Frozen(env.obs_dim, env.heads, st['pool'][-1] if rng.random() < 0.5 else rng.choice(st['pool']))
        obs_b = np.zeros((T, n, env.obs_dim), np.float32); act_b = np.zeros((T, n, len(env.heads)), np.int64)
        lp_b = np.zeros((T, n), np.float32); v_b = np.zeros((T, n), np.float32)
        r_b = np.zeros((T, n), np.float32); d_b = np.zeros((T, n), np.float32)
        for t in range(T):
            raw = np.asarray(o['obs'], np.float64)
            norm.update(raw)
            x = torch.as_tensor(norm(raw), dtype=torch.float32)
            with torch.no_grad():
                a, lp, v = model.act(x)
            b = [None] * n
            pol = [i for i in range(n) if opp[i] == 'policy']
            if pol:
                ab = frozen.act([o['obsB'][i] for i in pol])
                for j, i in enumerate(pol):
                    b[i] = ab[j]
            nopp = [pick_opp(st['stage'], len(st['pool']), rng) for _ in range(n)]
            r = env.step(a.tolist(), b, nopp)
            obs_b[t] = x.numpy(); act_b[t] = a.numpy(); lp_b[t] = lp.numpy(); v_b[t] = v.numpy()
            r_b[t] = r['r']; d_b[t] = r['d']
            for i in range(n):
                if r['d'][i]:
                    inf = r['info'][i]
                    recent[inf['opp']].append(1 if inf['outcome'] == 'win' else 0)
                    rets.append(inf['dealt'] - inf['taken'])
                    opp[i] = nopp[i]
            o = r
        with torch.no_grad():
            last_v = model.v(torch.as_tensor(norm(np.asarray(o['obs'])), dtype=torch.float32)).squeeze(-1).numpy()
        adv = np.zeros_like(r_b); gae = np.zeros(n, np.float32)
        for t in reversed(range(T)):
            nv = last_v if t == T - 1 else v_b[t + 1]
            nonterm = 1.0 - d_b[t]
            delta = r_b[t] + 0.99 * nv * nonterm - v_b[t]
            gae = delta + 0.99 * 0.95 * nonterm * gae
            adv[t] = gae
        ret = adv + v_b
        bo = torch.as_tensor(obs_b.reshape(T * n, -1)); ba = torch.as_tensor(act_b.reshape(T * n, -1))
        blp = torch.as_tensor(lp_b.reshape(-1)); badv = torch.as_tensor(adv.reshape(-1)); bret = torch.as_tensor(ret.reshape(-1))
        ent_coef = max(0.003, 0.01 * (1 - st['steps'] / 200e6))
        stats = defaultdict(float); k = 0
        for _ in range(4):
            perm = torch.randperm(T * n)
            for mb in perm.chunk(4):
                lp, ent, v = model.evaluate(bo[mb], ba[mb])
                ad = badv[mb]; ad = (ad - ad.mean()) / (ad.std() + 1e-8)
                ratio = (lp - blp[mb]).exp()
                pl = -torch.min(ratio * ad, ratio.clamp(0.8, 1.2) * ad).mean()
                vl = 0.5 * (v - bret[mb]).pow(2).mean()
                loss = pl + 0.5 * vl - ent_coef * ent.mean()
                opt.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(model.parameters(), 0.5); opt.step()
                stats['pl'] += pl.item(); stats['vl'] += vl.item(); stats['ent'] += ent.mean().item()
                stats['kl'] += (blp[mb] - lp).mean().item(); k += 1
        st['update'] += 1; st['steps'] += T * n
        # Curriculum: move on once the rolling win rate vs this stage's opponent clears its bar.
        cur = STAGES[st['stage']]
        if cur in ADVANCE and len(recent[cur]) >= 200 and np.mean(recent[cur]) >= ADVANCE[cur]:
            st['stage'] += 1; st['stageAt'].append({'stage': STAGES[st['stage']], 'update': st['update'], 'steps': st['steps']})
            print(f"ppo: curriculum -> {STAGES[st['stage']]} at update {st['update']}", flush=True)
        if st['update'] % args.snap_every == 0 and st['stage'] >= 2:
            st['pool'].append(snapshot(model, norm)); st['pool'] = st['pool'][-20:]
        dt = time.time() - t0
        rec = {'update': st['update'], 'steps': st['steps'], 'sps': round(T * n / dt), 'stage': STAGES[st['stage']],
               'net': round(float(np.mean(rets)), 1) if rets else None,
               'win': {k2: round(float(np.mean(v)), 3) for k2, v in recent.items() if len(v)},
               **{k2: round(v / k, 4) for k2, v in stats.items()}, 'ent_coef': round(ent_coef, 4),
               'min': round((time.time() - t_start) / 60, 1)}
        logf.write(json.dumps(rec) + '\n'); logf.flush()
        if st['update'] % 10 == 0:
            print(json.dumps(rec), flush=True)
        if st['update'] % args.eval_every == 0:
            do_eval()
        if time.time() - last_save > 600:
            save(); last_save = time.time()
    save()
    env.close()
    print(f"ppo: stopped at update {st['update']} ({st['steps']} steps), saved {args.out}/ckpt.pt", flush=True)


if __name__ == '__main__':
    main()
