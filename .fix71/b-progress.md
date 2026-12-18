# fix71 group b progress

Branch `fix71/b` (from v7.0.0). All assigned items are implemented, committed and validated.

| Item                                                                                              | Status | Commit   |
| ------------------------------------------------------------------------------------------------- | ------ | -------- |
| H8 exact ORM operands (unsafe integers, NaN, Infinity, NUL)                                       | done   | 17eefc9c |
| L5 NUL in text: validation 422, SQLSTATE 22021 -> 400                                             | done   | 17eefc9c |
| L6 null members in `in`/`notIn` follow the scalar null rule                                       | done   | 17eefc9c |
| L7 strict ordering directions                                                                     | done   | 17eefc9c |
| L8 `whereExists` placeholders: tokenizer, range check                                             | done   | 17eefc9c |
| L3 pagination digits only, out-of-range page -> 400                                               | done   | f6485e02 |
| L11 non-canonical `x-tenant-id` -> 400                                                            | done   | 6b33c70b |
| M3 (server side) quoted provisioning identifiers                                                  | done   | d783751c |
| M4 identifiers over 63 bytes refused                                                              | done   | d783751c |
| M5 explicit migration URL is the only admin candidate; caller environment decides production      | done   | d783751c |
| L9 TEMPORARY revoked; startup warning                                                             | done   | d783751c |
| L10 migration grants fail on unisolated tenant relations (`RLS_UNISOLATED_TABLES` opt-out)        | done   | d783751c |
| M7 system command/job without a tenant enters tenants sequentially                                | done   | 1e10fc70 |
| M9 database 500 logs original error, code and SQLSTATE                                            | done   | 8e71cf05 |
| M24 failed migration names PostgreSQL SQLSTATE and message; `--verbose` hint and help             | done   | 9d711778 |
| L4 operations-role validation reports each failed check and keeps the cause                       | done   | 90ec98cd |
| L20 rollback/fresh run consecutive transactional downs in one transaction                         | done   | 2ecbe35a |
| M8 `constrainedToTenant()` composite foreign keys, unique (tenant_id, id) in RLS generators, docs | done   | 3a84a229 |

Red controls: every item has a regression test that fails with the fix reverted (recorded
in the group report); fixes restored afterwards.

Validation done: validate:static, test:tooling, verify:framework, verify:bootstrap and the
related-tests run passed; focused coverage shows every changed line and function in
src/core and src/bootstrap covered. Nothing remains for group b.

Decisions:

- Fractional numbers stay accepted; only unsafe integers, NaN and Infinity are refused.
- TEMPORARY on the live runtime role is a startup warning, not a refusal.
- Large objects are documented, not revoked.
- Only system-actor commands/jobs without an envelope tenant may choose a tenant.
- SQLSTATE is always logged; constraint/table/column names only with error details.
- Operations-validation driver error is attached as `cause`; the message carries only codes.
- Rollback atomicity uses one transaction per run of transactional migrations, so existing
  guards inside `down` keep working.
- Starter tables were not given `UNIQUE (tenant_id, id)`; generator templates and the
  schema builder helper were.
- Ambient-env ratchet lowered from 29 to 26.
