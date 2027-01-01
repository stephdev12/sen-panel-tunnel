#!/usr/bin/env python3
# Reconstruit public/img/icons.svg (une seule image avec toutes les icônes du panel).
#   npm pack lucide-static && tar xzf lucide-static-*.tgz
#   python3 deploy/build-icons.py package/icons
# Icônes Lucide, licence ISC : https://lucide.dev/license
import re, sys, pathlib

NAMES = """house users smartphone server plug ellipsis settings activity log-out arrow-up-right arrow-left
chevron-right chevron-down plus x check copy search circle-alert triangle-alert info key-round lock pause play
trash-2 pencil refresh-cw rotate-ccw calendar calendar-plus gauge database wifi link share-2 message-circle
bell sun moon user user-plus shield-check globe cpu memory-stick network arrow-down arrow-up eye eye-off
zap radio cable layers send clipboard-paste list qr-code external-link hard-drive waypoints book-open unplug
circle-check inbox move-right circle-help power badge-check monitor-smartphone contact""".split()

src = pathlib.Path(sys.argv[1])
out = pathlib.Path(__file__).resolve().parent.parent / 'public' / 'img' / 'icons.svg'
parts = ['<svg xmlns="http://www.w3.org/2000/svg"><!-- Lucide (ISC) https://lucide.dev/license -->']
for n in sorted(set(NAMES)):
    svg = (src / f'{n}.svg').read_text()
    body = re.sub(r'\s+', ' ', re.search(r'<svg[^>]*>(.*)</svg>', svg, re.S).group(1)).strip()
    parts.append(f'<symbol id="{n}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">{body}</symbol>')
out.write_text('\n'.join(parts) + '\n</svg>\n')
print(len(set(NAMES)), 'icônes')
