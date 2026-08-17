#!/usr/bin/env python3
"""Build a self-contained HTML catalog from one or two app sweeps.

    scripts/app-catalog.py out.html "Minimal Phone@210=DIR" "Pacman@420=DIR" [notes.json]

Each DIR is an scripts/app-sweep.sh output directory (index.tsv + PNGs). The
`@<dpi>` suffix on a pane label is optional; with it, screenshots are scaled by
their PHYSICAL size, so a 600x800 e-ink panel and a 1084x2412 phone appear at
the sizes they actually are in the hand -- which is the whole point of the
comparison. Images are downscaled and inlined as JPEG data URIs so the page
works as a standalone file or a published artifact (no external hosts).

notes.json is optional: {"<app name>": {"verdict": "ok|warn|bad", "note": "..."}}
"""
import base64, json, os, re, struct, subprocess, sys, tempfile

THUMB_W = 340          # decode width of the inlined JPEG
PX_PER_INCH = 74       # on-page scale for the physical-size comparison


def load(dirpath):
    rows, order = {}, []
    idx = os.path.join(dirpath, 'index.tsv')
    if not os.path.exists(idx):
        return rows, order
    with open(idx) as f:
        for line in f:
            parts = line.rstrip('\n').split('\t')
            if len(parts) < 4:
                continue
            name, spec, label, errs = parts[:4]
            log = os.path.join(dirpath, name + '.log')
            errtext = open(log, errors='replace').read().strip() if os.path.exists(log) else ''
            rows[name] = {
                'spec': spec, 'label': label, 'errs': int(errs or 0),
                'png': os.path.join(dirpath, name + '.png'), 'errtext': errtext,
            }
            order.append(name)
    return rows, order


def png_size(path):
    try:
        with open(path, 'rb') as f:
            head = f.read(24)
        if head[:8] != b'\x89PNG\r\n\x1a\n':
            return None
        return struct.unpack('>II', head[16:24])
    except Exception:
        return None


def thumb(path, tmp):
    if not path or not os.path.exists(path):
        return None
    out = os.path.join(tmp, os.path.basename(path) + '.jpg')
    subprocess.run(['sips', '-s', 'format', 'jpeg', '-s', 'formatOptions', '72',
                    '--resampleWidth', str(THUMB_W), path, '--out', out],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    if not os.path.exists(out):
        return None
    return 'data:image/jpeg;base64,' + base64.b64encode(open(out, 'rb').read()).decode()


def esc(s):
    return str(s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        return 1
    out_path = sys.argv[1]
    panes, notes = [], {}
    for arg in sys.argv[2:]:
        if arg.endswith('.json'):
            notes = json.load(open(arg))
            continue
        label, _, d = arg.partition('=')
        dpi = None
        m = re.search(r'@(\d+)$', label)
        if m:
            dpi = int(m.group(1))
            label = label[:m.start()]
        rows, order = load(d)
        panes.append({'title': label, 'dpi': dpi, 'rows': rows, 'order': order})

    names, seen = [], set()
    for p in panes:
        for n in p['order']:
            if n not in seen:
                seen.add(n)
                names.append(n)
    names.sort(key=lambda n: next(p['rows'][n]['label'] for p in panes if n in p['rows']).lower())

    # Panel geometry, read off the captures themselves.
    for p in panes:
        dims = next((png_size(p['rows'][n]['png']) for n in p['order']
                     if os.path.exists(p['rows'][n]['png'])), None)
        p['w'], p['h'] = dims if dims else (600, 800)
        if p['dpi']:
            p['css_w'] = round(p['w'] / p['dpi'] * PX_PER_INCH)
            p['css_h'] = round(p['h'] / p['dpi'] * PX_PER_INCH)
            p['inches'] = '%.1f″ diagonal' % ((p['w'] ** 2 + p['h'] ** 2) ** 0.5 / p['dpi'])
        else:
            p['css_w'] = THUMB_W // 2
            p['css_h'] = round(p['css_w'] * p['h'] / p['w'])
            p['inches'] = ''

    tmp = tempfile.mkdtemp()
    cards = []
    counts = {'ok': 0, 'warn': 0, 'bad': 0, 'none': 0}
    fixed = 0
    for n in names:
        meta = next(p['rows'][n] for p in panes if n in p['rows'])
        note = notes.get(n, {})
        verdict = note.get('verdict') or 'none'
        counts[verdict if verdict in counts else 'none'] += 1
        text = note.get('note', '')
        is_fixed = 'FIXED this pass' in text
        if is_fixed:
            fixed += 1
            text = text.replace('FIXED this pass.', '').strip()

        shots = []
        for p in panes:
            r = p['rows'].get(n)
            uri = thumb(r['png'], tmp) if r else None
            body = ('<img loading="lazy" src="%s" alt="%s on %s" style="width:%dpx;height:%dpx">'
                    % (uri, esc(meta['label']), esc(p['title']), p['css_w'], p['css_h'])
                    if uri else
                    '<div class="missing" style="width:%dpx;height:%dpx">no capture</div>'
                    % (p['css_w'], p['css_h']))
            shots.append('<figure>%s<figcaption>%s</figcaption></figure>'
                         % (body, esc(p['title'])))

        logs = ''.join(
            '<details><summary>%s &mdash; %d log line%s</summary><pre>%s</pre></details>'
            % (esc(p['title']), p['rows'][n]['errs'],
               '' if p['rows'][n]['errs'] == 1 else 's',
               esc(p['rows'][n]['errtext'][:4000]))
            for p in panes if p['rows'].get(n, {}).get('errtext'))

        cards.append(
            '<article class="app v-{v}" data-v="{v}" id="{id}">'
            '<div class="app-text">'
            '<h2>{label}</h2>'
            '<p class="spec">{spec}</p>'
            '<p class="tags">{pill}{fixedtag}</p>'
            '{note}{logs}'
            '</div>'
            '<div class="shots">{shots}</div>'
            '</article>'.format(
                v=verdict, id=esc(n), label=esc(meta['label']), spec=esc(meta['spec']),
                pill='<span class="pill p-%s">%s</span>' % (verdict, VERDICT_WORD[verdict]),
                fixedtag='<span class="pill p-fixed">fixed this pass</span>' if is_fixed else '',
                note='<p class="note">%s</p>' % esc(text) if text else '',
                logs=logs, shots=''.join(shots)))

    panels = ''.join(
        '<div class="panel"><span class="panel-name">%s</span>'
        '<span class="panel-spec">%d&times;%d%s%s</span></div>'
        % (esc(p['title']), p['w'], p['h'],
           ' &middot; %ddpi' % p['dpi'] if p['dpi'] else '',
           ' &middot; %s' % p['inches'] if p['inches'] else '')
        for p in panes)

    html = TEMPLATE % {
        'total': len(names),
        'ok': counts['ok'], 'warn': counts['warn'], 'bad': counts['bad'],
        'fixed': fixed,
        'panels': panels,
        'cards': '\n'.join(cards),
    }
    open(out_path, 'w').write(html)
    print('wrote %s (%d apps, %.1f MB)' % (out_path, len(names),
                                           os.path.getsize(out_path) / 1e6))
    return 0


VERDICT_WORD = {'ok': 'clean', 'warn': 'rough edge', 'bad': 'broken', 'none': 'unrated'}


TEMPLATE = """<title>Two Panels, 53 Apps</title>
<style>
  :root {
    --ground: #f7f7f5;
    --surface: #ffffff;
    --ink: #15181c;
    --muted: #5f6874;
    --rule: #e0e3e7;
    --rule-strong: #c7ccd3;
    --accent: #1f5fa8;
    --ok: #1c7a4d;
    --warn: #8a6100;
    --bad: #a52a2a;
    --shot-bg: #ffffff;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --ground: #0e1113;
      --surface: #161a1e;
      --ink: #e8ebef;
      --muted: #99a2ad;
      --rule: #242a30;
      --rule-strong: #39414a;
      --accent: #85b4ff;
      --ok: #52c088;
      --warn: #d8a63f;
      --bad: #f0796f;
      --shot-bg: #dcdcd8;
    }
  }
  :root[data-theme="dark"] {
    --ground: #0e1113; --surface: #161a1e; --ink: #e8ebef; --muted: #99a2ad;
    --rule: #242a30; --rule-strong: #39414a; --accent: #85b4ff;
    --ok: #52c088; --warn: #d8a63f; --bad: #f0796f; --shot-bg: #dcdcd8;
  }

  body {
    background: var(--ground);
    color: var(--ink);
    margin: 0;
    padding: 0 20px 96px;
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .wrap { max-width: 1000px; margin: 0 auto; }

  header.masthead { padding: 56px 0 28px; border-bottom: 2px solid var(--ink); }
  h1 { font-size: clamp(28px, 5vw, 42px); line-height: 1.05; margin: 0 0 10px;
       letter-spacing: -0.02em; text-wrap: balance; }
  .standfirst { margin: 0; max-width: 62ch; color: var(--muted); font-size: 17px; }

  .panels { display: flex; flex-wrap: wrap; gap: 28px; margin-top: 26px; }
  .panel { display: flex; flex-direction: column; gap: 2px; }
  .panel-name { font-weight: 600; }
  .panel-spec, .spec, .tally b, .pill, figcaption {
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
  }
  .panel-spec { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }

  .tally { display: flex; gap: 22px; flex-wrap: wrap; margin: 22px 0 0;
           padding: 0; list-style: none; }
  .tally li { display: flex; flex-direction: column; }
  .tally b { font-size: 26px; font-weight: 600; font-variant-numeric: tabular-nums;
             line-height: 1.1; }
  .tally span { font-size: 12px; color: var(--muted); text-transform: uppercase;
                letter-spacing: 0.08em; }
  .tally .t-ok b { color: var(--ok); }
  .tally .t-warn b { color: var(--warn); }
  .tally .t-fixed b { color: var(--accent); }

  .filters { position: sticky; top: 0; z-index: 5; display: flex; gap: 8px;
             flex-wrap: wrap; padding: 12px 0; margin-top: 18px;
             background: var(--ground); border-bottom: 1px solid var(--rule); }
  .filters button {
    font: inherit; font-size: 13px; color: var(--ink); background: transparent;
    border: 1px solid var(--rule-strong); border-radius: 999px; padding: 4px 13px;
    cursor: pointer;
  }
  .filters button[aria-pressed="true"] { background: var(--ink); color: var(--ground);
    border-color: var(--ink); }
  .filters button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  .app {
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 32px;
    align-items: start; padding: 30px 0; border-bottom: 1px solid var(--rule);
  }
  .app.hidden { display: none; }
  .app h2 { font-size: 20px; margin: 0; letter-spacing: -0.01em; }
  .spec { margin: 4px 0 0; font-size: 12px; color: var(--muted); word-break: break-all; }
  .tags { display: flex; gap: 6px; flex-wrap: wrap; margin: 12px 0 0; }
  .pill { font-size: 11px; letter-spacing: 0.04em; border: 1px solid currentColor;
          border-radius: 999px; padding: 2px 9px; }
  .p-ok { color: var(--ok); }
  .p-warn { color: var(--warn); }
  .p-bad { color: var(--bad); }
  .p-none { color: var(--muted); }
  .p-fixed { color: var(--accent); }
  .note { margin: 12px 0 0; max-width: 58ch; color: var(--ink); }

  .shots { display: flex; gap: 18px; align-items: flex-end; }
  figure { margin: 0; display: flex; flex-direction: column; gap: 6px; }
  img { display: block; background: var(--shot-bg); border: 1px solid var(--rule-strong);
        max-width: 100%%; object-fit: contain; }
  .missing { display: grid; place-items: center; color: var(--muted);
             border: 1px dashed var(--rule-strong); font-size: 12px; }
  figcaption { font-size: 11px; color: var(--muted); }

  details { margin-top: 12px; }
  summary { cursor: pointer; font-size: 13px; color: var(--muted); }
  pre { overflow-x: auto; font-size: 11.5px; color: var(--muted); margin: 8px 0 0;
        padding-left: 10px; border-left: 2px solid var(--rule-strong); }

  @media (max-width: 720px) {
    .app { grid-template-columns: 1fr; gap: 18px; }
    .shots { flex-wrap: wrap; }
  }
</style>
<div class="wrap">
  <header class="masthead">
    <h1>Two panels, %(total)d apps</h1>
    <p class="standfirst">Every app on the Berrry OS home screen, opened on both connected
      devices and screenshotted in the same pass. Screens below are drawn at their real
      physical size relative to each other &mdash; the e-ink panel really is that much
      smaller and squarer, which is where most of the layout bugs came from.</p>
    <div class="panels">%(panels)s</div>
    <ul class="tally">
      <li class="t-ok"><b>%(ok)d</b><span>clean</span></li>
      <li class="t-warn"><b>%(warn)d</b><span>rough edges</span></li>
      <li class="t-bad"><b>%(bad)d</b><span>broken</span></li>
      <li class="t-fixed"><b>%(fixed)d</b><span>fixed this pass</span></li>
    </ul>
  </header>

  <nav class="filters" aria-label="Filter apps">
    <button aria-pressed="true" data-f="all">All</button>
    <button aria-pressed="false" data-f="fixed">Fixed this pass</button>
    <button aria-pressed="false" data-f="warn">Rough edges</button>
    <button aria-pressed="false" data-f="ok">Clean</button>
  </nav>

  <main>
%(cards)s
  </main>
</div>
<script>
  var buttons = document.querySelectorAll('.filters button');
  var apps = document.querySelectorAll('.app');
  buttons.forEach(function (b) {
    b.addEventListener('click', function () {
      buttons.forEach(function (o) { o.setAttribute('aria-pressed', String(o === b)); });
      var f = b.dataset.f;
      apps.forEach(function (a) {
        var show = f === 'all'
          || (f === 'fixed' && a.querySelector('.p-fixed'))
          || a.dataset.v === f;
        a.classList.toggle('hidden', !show);
      });
    });
  });
</script>
"""

if __name__ == '__main__':
    sys.exit(main())
