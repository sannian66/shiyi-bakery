# 复现：手写字体子集缺字。用法：pip install fonttools brotli && python3 docs/审计/评审4-ui-复现/hand-font-coverage.py
import base64, io, os, re, glob
from fontTools.ttLib import TTFont
MP = os.path.join(os.path.dirname(__file__), '../../../miniprogram')
src = open(os.path.join(MP, 'styles/hand-font.js'), encoding='utf8').read()
b64 = re.search(r"base64,([A-Za-z0-9+/=]+)", src).group(1)
cm = TTFont(io.BytesIO(base64.b64decode(b64))).getBestCmap()
print('子集字形数', len(cm))
# sheet 组件标题默认用手写体（handTitle 默认 true）
for p in glob.glob(MP + '/**/*.wxml', recursive=True):
    s = open(p, encoding='utf8').read()
    for m in re.finditer(r'<sheet\b[^>]*>', s, re.S):
        t = re.search(r'\stitle="([^"{]*)"', m.group(0))
        if t and 'hand-title="{{false}}"' not in m.group(0):
            miss = [c for c in t.group(1) if c.strip() and ord(c) not in cm]
            if miss: print('缺字', os.path.relpath(p, MP), t.group(1), miss)
