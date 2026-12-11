import re, glob
D='/tmp/claude-0/s/584444167283/scratchpad/audit'
for f in sorted(glob.glob(D+'/verify/*.md')):
    for line in open(f):
        if not line.startswith('| '): continue
        cells=[c.strip() for c in line.strip().strip('|').split('|')]
        if len(cells)<6 or not re.match(r'^\**[A-Z]+-[A-Z]?\d+', cells[0]): continue
        fid=re.sub(r'[*`]','',cells[0]).split()[0]
        note=re.sub(r'\s+',' ',cells[5])
        print(f"{fid}: {note[:260]}")
