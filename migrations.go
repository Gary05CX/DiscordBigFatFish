// Package assets exposes the schema shared by the Go and Bun releases.
package assets

import "embed"

//go:embed src/db/migrations/*.sql src/db/duckdb/*.sql
var Migrations embed.FS
