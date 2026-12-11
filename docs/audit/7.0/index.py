import re, glob, os
D='/tmp/claude-0/s/584444167283/scratchpad/audit'
titles={}; sev={}
for f in glob.glob(D+'/findings/*.md'):
    txt=open(f).read()
    for m in re.finditer(r'^### ([A-Z]+-\d+[A-Z0-9]*)\s+(.*)$', txt, re.M):
        fid=m.group(1); titles[fid]=m.group(2).strip()
        block=txt[m.end():m.end()+400]
        s=re.search(r'Severity:\s*(critical|high|medium|low)', block, re.I)
        sev[fid]=s.group(1).lower() if s else '?'
rows={}
for f in glob.glob(D+'/verify/*.md'):
    for line in open(f):
        if not line.startswith('| '): continue
        cells=[c.strip() for c in line.strip().strip('|').split('|')]
        if len(cells)<5 or not re.match(r'^\**[A-Z]+-[A-Z]?\d+', cells[0]): continue
        fid=re.sub(r'[*`]','',cells[0]).split()[0]
        rows[fid]=cells
def short(s,n): 
    s=re.sub(r'\s+',' ',s); return s if len(s)<=n else s[:n-1]+'…'
out=[]
for fid in sorted(set(titles)|set(rows), key=lambda x:(x.split('-')[0], x)):
    c=rows.get(fid,[])
    verdict=re.sub(r'[*`]','',c[1]).split()[0] if len(c)>1 else '-'
    sv=c[2] if len(c)>2 else ''
    dup=short(c[4],40) if len(c)>4 else ''
    out.append(f"{fid}\t{sev.get(fid,'?')}\t{short(sv,22)}\t{verdict}\t{short(titles.get(fid,'(ledger/new)'),95)}\t{dup}")
open(D+'/index.tsv','w').write('\n'.join(out)+'\n')
print(len(out))
