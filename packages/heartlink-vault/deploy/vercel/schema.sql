CREATE TABLE IF NOT EXISTS vault_scope (
	scope text PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS vault_record (
	scope text NOT NULL REFERENCES vault_scope(scope),
	bucket text NOT NULL CHECK (bucket IN ('slot','session','ticket','receipt','eval','manifest','witness','history','account')),
	key text NOT NULL,
	value bytea NOT NULL,
	expires bigint,
	PRIMARY KEY (scope, bucket, key)
);
CREATE INDEX IF NOT EXISTS vault_expiry ON vault_record(expires) WHERE expires IS NOT NULL;
