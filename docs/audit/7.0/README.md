# Strata 7.0 audit evidence

This branch keeps the evidence behind the 7.0 cleanup plan. It is not meant to be merged.

Start with `CONSOLIDATED.md`: the approved plan, with every finding ID assigned to one
workstream (W0 to W22), the fixes, the breaking changes and the stored formats each one
touches.

| Path | Contents |
|---|---|
| `CONSOLIDATED.md` | The plan: workstreams, decisions, breaking changes, stored formats, ID index |
| `LEDGER.md` | Running ledger: earlier findings (OB, QP, QQ, RP) and one line per report and verification |
| `index.tsv`, `fixnotes.txt` | One row per ID (reported and verified severity, verdict, title); the verifiers' fix notes |
| `findings/<area>.md` | Auditor reports: evidence, proof, impact and simplest fix per finding |
| `verify/<area>.md` | Independent verdicts per finding (confirmed, partly, refuted) with corrections and new findings (`-V` ids) |
| `<area>/`, `verify-<area>/` | Proof scripts and their outputs, as run against the repository at `fd925219` |
| `BRIEF.md`, `VERIFY.md` | The briefs the auditors and verifiers followed |
| Top-level `*.ts` | Proof scripts for the earlier outbox and queue findings |

Generated applications, framework copies, build output, CPU profiles and logs over 150 KB
were left out. The proof scripts were run from a scratch folder next to a checkout, so their
paths need adjusting before they run again.
