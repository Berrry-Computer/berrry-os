#!/usr/bin/env python3
"""Build a self-contained HTML catalog from one or two app sweeps.

    scripts/app-catalog.py out.html "E-Ink 600x800=DIR" "LCD 1084x2412=DIR" [notes.json]

Each DIR is an scripts/app-sweep.sh output directory (index.tsv + PNGs). Images
are downscaled and inlined as JPEG data URIs so the page works as a standalone
file or a published artifact (no external hosts allowed there).

notes.json is optional: {"<app name>": {"verdict": "ok|warn|bad", "note": "..."}}
"""
import base64, json, os, subprocess, sys, tempfile

THUMB_W = 320


def load(dirpath):
    rows = {}
    idx = os.path.join(dirpath, 'index.tsv')
    if not os.path.exists(idx):
        return rows, []
    order = []
    with open(idx) as f:
        for line in f:
            parts = line.rstrip('\n').split('\t')
            if len(parts) < 4:
                continue
            name, spec, label, errs = parts[:4]
            log = os.path.join(dirpath, name + '.log')
            errtext = ''
            if os.path.exists(log):
                errtext = open(log, errors='replace').read().strip()
            rows[name] = {
                'spec': spec, 'label': label, 'errs': int(errs or 0),
                'png': os.path.join(dirpath, name + '.png'), 'errtext': errtext,
            }
            order.append(name)
    return rows, order


def thumb(path, tmp):
    if not path or not os.path.exists(path):
        return None
    out = os.path.join(tmp, os.path.basename(path) + '.jpg')
    subprocess.run(['sips', '-s', 'format', 'jpeg', '-s', 'formatOptions', '70',
                    '--resampleWidth', str(THUMB_W), path, '--out', out],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    if not os.path.exists(out):
        return None
    return 'data:image/jpeg;base64,' + base64.b64encode(open(out, 'rb').read()).decode()


def esc(s):
    return (s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;'))


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 1
    out_path = sys.argv[1]
    panes = []
    notes = {}
    for arg in sys.argv[2:]:
        if arg.endswith('.json'):
            notes = json.load(open(arg))
            continue
        title, _, d = arg.partition('=')
        rows, order = load(d)
        panes.append({'title': title, 'rows': rows, 'order': order})

    names, seen = [], set()
    for p in panes:
        for n in p['order']:
            if n not in seen:
                seen.add(n)
                names.append(n)
    names.sort(key=lambda n: (panes[0]['rows'].get(n) or panes[-1]['rows'][n])['label'].lower())

    tmp = tempfile.mkdtemp()
    cards = []
    counts = {'ok': 0, 'warn': 0, 'bad': 0, 'none': 0}
    for n in names:
        meta = next((p['rows'][n] for p in panes if n in p['rows']), None)
        note = notes.get(n, {})
        verdict = note.get('verdict', '')
        counts[verdict if verdict in counts else 'none'] += 1
        shots = []
        for p in panes:
            r = p['rows'].get(n)
            uri = thumb(r['png'], tmp) if r else None
            badge = ''
            if r and r['errs']:
                badge = '<span class="err">%d log lines</span>' % r['errs']
            shots.append(
                '<figure><figcaption>%s %s</figcaption>%s</figure>' % (
                    esc(p['title']), badge,
                    '<img loading="lazy" src="%s" alt="%s">' % (uri, esc(n)) if uri
                    else '<div class="missing">no capture</div>'))
        errtexts = ''.join(
            '<details><summary>%s log</summary><pre>%s</pre></details>' % (
                esc(p['title']), esc(p['rows'][n]['errtext'][:4000]))
            for p in panes if p['rows'].get(n, {}).get('errtext'))
        cards.append(
            '<article class="card v-%s" id="%s">'
            '<header><h2>%s</h2><code>%s</code>%s</header>'
            '<div class="shots">%s</div>%s%s</article>' % (
                verdict or 'none', esc(n), esc(meta['label']), esc(meta['spec']),
                '<span class="pill p-%s">%s</span>' % (verdict, verdict) if verdict else '',
                ''.join(shots),
                '<p class="note">%s</p>' % esc(note['note']) if note.get('note') else '',
                errtexts))

    html = TEMPLATE % {
        'total': len(names),
        'summary': ' &middot; '.join(
            '%d %s' % (v, k) for k, v in counts.items() if v),
        'panes': ' vs '.join(esc(p['title']) for p in panes),
        'cards': '\n'.join(cards),
    }
    open(out_path, 'w').write(html)
    print('wrote %s (%d apps, %.1f MB)' % (out_path, len(names),
                                           os.path.getsize(out_path) / 1e6))
    return 0


TEMPLATE = """<title>Vibe App Catalog</title>
<style>
  :root { --bg:#ffffff; --fg:#111111; --muted:#666666; --line:#dddddd;
          --card:#fafafa; --ok:#1a7f37; --warn:#9a6700; --bad:#b32222; }
  :root:not([data-theme="light"]) { }
  @media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
    --bg:#111315; --fg:#e8e8e8; --muted:#9aa0a6; --line:#2a2e32;
    --card:#181b1e; --ok:#4ac26b; --warn:#d4a72c; --bad:#f06666; } }
  :root[data-theme="dark"] { --bg:#111315; --fg:#e8e8e8; --muted:#9aa0a6;
    --line:#2a2e32; --card:#181b1e; --ok:#4ac26b; --warn:#d4a72c; --bad:#f06666; }
  body { background:var(--bg); color:var(--fg); margin:0; padding:24px;
         font:15px/1.5 ui-sans-serif,-apple-system,Segoe UI,Roboto,sans-serif; }
  h1 { font-size:22px; margin:0 0 4px; }
  .sub { color:var(--muted); margin:0 0 24px; }
  .card { border:1px solid var(--line); border-radius:10px; background:var(--card);
          padding:14px 16px; margin:0 0 18px; }
  .card header { display:flex; align-items:baseline; gap:10px; flex-wrap:wrap; }
  .card h2 { font-size:17px; margin:0; }
  .card code { color:var(--muted); font-size:12px; }
  .pill { font-size:11px; text-transform:uppercase; letter-spacing:.06em;
          border:1px solid currentColor; border-radius:99px; padding:1px 8px; }
  .p-ok { color:var(--ok); } .p-warn { color:var(--warn); } .p-bad { color:var(--bad); }
  .shots { display:flex; gap:18px; flex-wrap:wrap; margin-top:12px; }
  figure { margin:0; }
  figcaption { font-size:12px; color:var(--muted); margin-bottom:6px; }
  img { max-width:100%%; width:320px; border:1px solid var(--line); border-radius:6px;
        background:#fff; display:block; }
  .missing { width:320px; height:200px; display:grid; place-items:center;
             color:var(--muted); border:1px dashed var(--line); border-radius:6px; }
  .err { color:var(--bad); font-size:12px; }
  .note { margin:12px 0 0; }
  details { margin-top:10px; }
  pre { overflow-x:auto; font-size:12px; color:var(--muted);
        border-left:2px solid var(--line); padding-left:10px; }
</style>
<h1>Vibe App Catalog</h1>
<p class="sub">%(total)d home-screen apps &middot; %(panes)s &middot; %(summary)s</p>
%(cards)s
"""

if __name__ == '__main__':
    sys.exit(main())
