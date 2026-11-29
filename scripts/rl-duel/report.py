"""Summarise a training dir: python scripts/rl-duel/report.py <run dir> [--md]. Reads log.jsonl / eval.jsonl."""
import json, os, sys

d = sys.argv[1]
rows = lambda f: [json.loads(l) for l in open(os.path.join(d, f))] if os.path.exists(os.path.join(d, f)) else []
log, ev = rows('log.jsonl'), rows('eval.jsonl')
if not log and not ev:
    raise SystemExit(f'report: no log.jsonl / eval.jsonl in {d}')
out = ['## rl-duel']
if log:
    last = log[-1]
    sps = sorted(r['sps'] for r in log[-200:])[len(log[-200:]) // 2]
    out.append(f"update {last['update']} · {last['steps']:,} steps · stage **{last['stage']}** · median {sps} steps/s (last 200 updates) · rolling win {last['win']}")
    stages, prev = [], None
    for r in log:
        if r['stage'] != prev:
            stages.append(f"{r['stage']}@{r['steps']:,}"); prev = r['stage']
    out.append('curriculum: ' + ' → '.join(stages))
if ev:
    out.append('')
    out.append('| gen | steps | stage | Easy | Medium | Hard | PRO |')
    out.append('|---|---|---|---|---|---|---|')
    for e in ev:
        cell = lambda t: f"{e[t]['winRate']:.0%} ({e[t]['win']}/{e[t]['n']}, d{e[t]['dealt']:.0f} t{e[t]['taken']:.0f})"
        out.append(f"| {e['gen']} | {e['steps']:,} | {e['stage']} | " + ' | '.join(cell(t) for t in ('easy', 'medium', 'hard', 'pro')) + ' |')
print('\n'.join(out))
