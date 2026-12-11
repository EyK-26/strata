# Verification brief (shared by every verifier)

An auditor reported findings about Strata (`/home/user/strata`, current `main`, commit
fd925219). Your job is to confirm or refute each one independently. Be adversarial: auditors
get causes, reach and severity wrong, miss that the docs declare a boundary deliberate, and
propose fixes that are bigger than needed. Do not trust their output; reproduce it.

Read `/tmp/claude-0/s/584444167283/scratchpad/audit/BRIEF.md` for the goals (production ready,
developer friendly, performant for mid-size to very large apps, SOLID without exception, simple
implementations) and follow its Rules 1-3 exactly (read-only repository, your own folder, shared
services etiquette). Your folder is `/tmp/claude-0/s/584444167283/scratchpad/audit/verify-<area>/`.
If Postgres is down (`pg_isready -h localhost`), you may start it with
`pg_ctlcluster 16 main start`; never reset or drop existing databases.

A performance auditor is still running benchmarks on this machine. Keep your own runs light:
verify performance claims through the mechanism (complexity, query plans with EXPLAIN, call
counts) and small-scale runs of at most about 30 seconds. Mark a full-scale reproduction as
"deferred" instead of running it.

## For each finding
1. Read the cited code on the current commit. Do the lines say what the finding claims?
2. Reproduce it: re-run the auditor's script from `audit/<area>/` (read it first; never run
   anything that touches hosts other than localhost), or better, write your own minimal one.
   For "by reading" findings, trace the path yourself.
3. Check reach: does it happen in a generated application with default settings, or only with
   unusual configuration or misuse? Do the docs declare it deliberate?
4. Re-rate severity with the BRIEF.md rubric.
5. Look for duplicates in the other reports under `audit/findings/` and the ledger
   (`audit/LEDGER.md`).
6. Judge the proposed fix. Is it the simplest one that follows SOLID and best practice? Name a
   better one if you see it. Note breaking changes and any stored format it touches (queue
   messages, outbox rows, failed_job, cache keys, cookies, tokens, encrypted fields, migrations).

## Output
Write `/tmp/claude-0/s/584444167283/scratchpad/audit/verify/<area>.md` with one row per finding:

| ID | Verdict | Severity (reported -> verified) | Proof | Duplicate of | Fix note |

Verdict is one of CONFIRMED, PARTLY (say which part is wrong), REFUTED (say why), DEFERRED
(full-scale performance run needed) or CANNOT VERIFY (say what is missing). Proof is the command
you ran and the key output line, or "traced: file:line -> file:line". Then add any new defect
you found along the way under "New findings", in the BRIEF.md report format with ids
<AREA>-V01, <AREA>-V02, ...

Reply with at most 250 words: counts per verdict, severity changes, and the most important
corrections.
