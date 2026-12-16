# Deployment and migration references

Current framework contracts are covered by the topical guides.

- Apply application and framework schema changes before admitting HTTP traffic or starting workers. [Production deployment](PRODUCTION.md) · [Application migrations](DATABASE.md#application-migrations)
- Keep runtime, operations and migration credentials scoped to their roles. [PostgreSQL provisioning](POSTGRES-PROVISIONING.md) · [Tenancy and row-level security](TENANCY.md)
- Preserve pending work when changing deployments. Review the failed-job schema, Streams ownership, and outbox recovery contracts. [Queues and recovery](QUEUES.md)
- Review stored credentials and signing keys before changing identity settings. [Authentication](AUTH.md) · [Encryption key rotation](ENCRYPTION-ROTATION.md)

When changing the PostgreSQL major version of a deployment, use a supported data migration procedure such as backup and restore. Verify the new instance before redirecting production traffic. Apply schema migrations separately from the server update. [Production deployment](PRODUCTION.md#build-and-release)
