package bot

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	osexec "os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/disgoorg/disgo/discord"
	"github.com/disgoorg/disgo/rest"
	"github.com/disgoorg/snowflake/v2"
)

func TestCatalogContract(t *testing.T) {
	for profile, p := range profiles {
		t.Run(profile, func(t *testing.T) {
			for _, global := range []bool{false, true} {
				var defs []map[string]any
				require(t, decode([]byte(compactJSON(catalog(p, global))), &defs, false))
				if len(defs) != 6 {
					t.Fatal(defs)
				}
				m := map[string]map[string]any{}
				for _, d := range defs {
					m[d["name"].(string)] = d
					_, ctx := d["contexts"]
					if ctx != global {
						t.Fatal(d)
					}
				}
				for _, name := range []string{"install", "uninstall"} {
					if m[name]["default_member_permissions"] != "16" {
						t.Fatal(m[name])
					}
				}
				for _, name := range []string{"usage", "remember"} {
					v, ok := m[name]["default_member_permissions"]
					if !ok || v != nil {
						t.Fatal(m[name])
					}
				}
				if global && compactJSON(m["remember"]["contexts"]) != "[0,1]" {
					t.Fatal(m["remember"])
				}
			}
		})
	}
}

type fakeCommands struct {
	rest.Applications
	app       snowflake.ID
	existing  []discord.ApplicationCommand
	deletions []snowflake.ID
	deployed  []string
}

func (f *fakeCommands) GetCurrentApplication(...rest.RequestOpt) (*discord.Application, error) {
	return &discord.Application{ID: f.app}, nil
}
func (f *fakeCommands) GetGuildCommands(a, g snowflake.ID, _ bool, _ ...rest.RequestOpt) ([]discord.ApplicationCommand, error) {
	if a != f.app || g.String() != guildID {
		return nil, errors.New("scope mismatch")
	}
	return f.existing, nil
}
func (f *fakeCommands) DeleteGuildCommand(a, g, id snowflake.ID, _ ...rest.RequestOpt) error {
	if a != f.app || g.String() != guildID {
		return errors.New("scope mismatch")
	}
	f.deletions = append(f.deletions, id)
	return nil
}
func (f *fakeCommands) CreateGuildCommand(a, g snowflake.ID, c discord.ApplicationCommandCreate, _ ...rest.RequestOpt) (discord.ApplicationCommand, error) {
	if a != f.app || g.String() != guildID {
		return nil, errors.New("scope mismatch")
	}
	f.deployed = append(f.deployed, c.CommandName())
	return nil, nil
}
func TestCommandDeleteIsScopedAndExplicit(t *testing.T) {
	ctx := context.Background()
	app, id := sid(userID), nextTestID(1)
	var decoded discord.UnmarshalApplicationCommand
	require(t, decode([]byte(compactJSON(Fields{"name": "obsolete", "id": id, "application_id": app.String(), "guild_id": guildID, "type": 1, "version": id})), &decoded, false))
	f := &fakeCommands{app: app, existing: []discord.ApplicationCommand{decoded.ApplicationCommand}}
	menu := catalog(profiles["kurone"], false)
	target := cliScope{guildID: guildID}
	var out bytes.Buffer
	require(t, operateCommands(ctx, f, Credentials{ApplicationID: app.String()}, target, "deploy", "", false, menu, &out))
	if len(f.deployed) != 6 || len(f.deletions) != 0 {
		t.Fatal(f.deployed, f.deletions)
	}
	require(t, operateCommands(ctx, f, Credentials{}, target, "delete", id, false, menu, &out))
	if len(f.deletions) != 0 || !strings.Contains(out.String(), "Preview") {
		t.Fatal(out.String())
	}
	if err := operateCommands(ctx, f, Credentials{ApplicationID: roomID}, target, "delete", id, true, menu, &out); err == nil {
		t.Fatal("wrong app accepted")
	}
	if err := operateCommands(ctx, f, Credentials{}, target, "delete", roomID, true, menu, &out); err == nil {
		t.Fatal("nonexistent ID accepted")
	}
	require(t, operateCommands(ctx, f, Credentials{}, target, "delete", id, true, menu, &out))
	if !reflect.DeepEqual(f.deletions, []snowflake.ID{sid(id)}) {
		t.Fatal(f.deletions)
	}
}

func TestStrictModerationAndRetryFallback(t *testing.T) {
	events := []Audit{}
	record := func(a Audit) error { events = append(events, a); return nil }
	calls := 0
	main := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Path != "/chat/completions" {
			t.Error(r.URL.Path)
		}
		w.Header().Set("Retry-After", "6")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"code":429}}`))
	}))
	defer main.Close()
	backup := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"length","message":{"content":"{\"final_text\":\"完成\"} trailing text"}}]}`))
	}))
	defer backup.Close()
	p := modelFor(main.URL, "", "mock", "", "")
	p.RouteID = "primary"
	b := modelFor(backup.URL, "", "mock", "", "")
	b.RouteID = "backup"
	m := newModel(config{Routes: []modelConfig{p, b}, FailureCooldown: time.Minute}, serviceHTTP())
	ans, err := m.ask(context.Background(), "answer", prompt("test", Fields{}), validateAnswer(false), record, func() error { return nil })
	require(t, err)
	if field(ans, "final_text") != "完成" {
		t.Fatal(ans)
	}
	_, err = m.ask(context.Background(), "filter_input", prompt("test", Fields{}), validateReview, record, func() error { return nil })
	if err == nil {
		t.Fatal("truncated moderation response was accepted")
	}
	if calls != 1 {
		t.Fatalf("primary called %d times despite Retry-After", calls)
	}
	found, used := false, false
	for _, e := range events {
		if e.Outcome == "recovered" && e.RouteID == "backup" {
			found = true
		}
		if e.Outcome == "provider_skipped" && e.RouteID == "primary" {
			used = true
		}
	}
	if !found || !used {
		t.Fatal(events)
	}
}
func TestPublicReplyAndLanguageContract(t *testing.T) {
	for in, want := range map[string]string{
		"<think>hidden</think>已完成 [1] https://example.com\n**來源：** hidden": "已完成",
		"已完成\n```go\nhttps://inside.test\n```":                             "已完成\n```go\nhttps://inside.test\n```",
		"推理：hidden": "",
		"&lt;analysis&gt;hidden&lt;/analysis&gt;公開": "公開",
		"<analysis>unmatched":                       "",
		"正文\n}```}```}```}```":                      "",
	} {
		if got := publicReply(in); got != want {
			t.Errorf("%q => %q, want %q", in, got, want)
		}
	}
	if utf16Len(publicReply(strings.Repeat("魚🐟", 1000))) > 2000 {
		t.Fatal("oversize reply")
	}
	if !strings.Contains(languagePrompt("你知唔知"), "香港") ||
		!strings.Contains(languagePrompt("試試看"), "臺灣") ||
		!strings.Contains(languagePrompt("Hello"), "明確") {
		t.Fatal("language routing")
	}
}

func TestLegacyBunDataAndSpoolBothDirections(t *testing.T) {
	if os.Getenv("DISCORD_GO_TEST_BUN") != "1" {
		t.Skip("set DISCORD_GO_TEST_BUN=1 with Bun dependencies installed")
	}
	for _, driver := range []string{"duckdb", "postgres"} {
		t.Run(driver, func(t *testing.T) { compareLegacyStores(t, driver) })
	}
}

func compareLegacyStores(t *testing.T, driver string) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cfg := fixtureDatabaseConfig(t, driver)
	spool := filepath.Join(t.TempDir(), "inbox")
	bunEnv := []string{
		"DATABASE_DRIVER=" + driver, "SPOOL_DIR=" + spool, "DUCKDB_PATH=" + cfg.Path,
	}
	bunURL := cfg.URL
	if driver == "postgres" {
		target, err := url.Parse(bunURL)
		require(t, err)
		query := target.Query()
		if host := query.Get("host"); strings.HasPrefix(host, "/") {
			bunEnv = append(bunEnv, "PGHOST="+host, "PGPORT="+query.Get("port"), "PGUSER="+target.User.Username())
			target.Host, target.User = "", nil
			query.Del("host")
			query.Del("port")
			target.RawQuery = query.Encode()
			bunURL = target.String()
		}
	}
	bunEnv = append(bunEnv, "DATABASE_URL="+bunURL)
	runBun := func(args ...string) {
		t.Helper()
		cmd := osexec.CommandContext(ctx, "bun", args...)
		cmd.Dir = "../.."
		cmd.Env = append(os.Environ(), bunEnv...)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("Bun: %v\n%s", err, out)
		}
	}
	probe, err := openStore(cfg)
	if err != nil && strings.Contains(err.Error(), "PostgreSQL-only") {
		t.Skip("postgresonly build")
	}
	require(t, err)
	require(t, probe.db.Close())
	runBun("scripts/migrate.ts")
	// Use the actual Bun writer to make an unread journal entry.
	fromBun := nextTestID(8)
	script := `import { Journal } from './src/logging/journal.ts';
const j=new Journal(process.env.SPOOL_DIR, async()=>{}); await j.initialize();
const at=new Date().toISOString(), id='` + fromBun + `';
const channel={guildId:'` + guildID + `',channelId:'` + roomID + `',adult:false,observedAt:at};
const message={id,authorId:'` + userID + `',author:'測試',role:'user',text:'Bun 對話',createdAt:at,referenceId:null,attachments:[]};
await j.append({kind:'incoming',channel,messageId:id,message,trigger:'mention'});`
	runBun("-e", script)
	s, err := openStore(cfg)
	require(t, err)
	require(t, s.verify(ctx))
	j, err := openJournal(spool, s.apply)
	require(t, err)
	require(t, j.flush(ctx))
	var count int
	require(t, s.db.QueryRow("SELECT count(*) FROM channels WHERE id=$1", roomID).Scan(&count))
	if count != 1 {
		t.Fatal(count)
	}
	if testQueueState(t, s, fromBun) != "queued" {
		t.Fatal("Go did not queue the Bun interaction")
	}
	other := nextTestID(7)
	fromGo := nextTestID(9)
	require(t, j.append(Entry{Kind: "incoming", Channel: ptr(fixtureObservation(other)), MessageID: fromGo, Trigger: "mention",
		Message: &Message{ID: fromGo, AuthorID: userID, Author: "測試", Role: "user", Text: "Go 對話", CreatedAt: nowISO(), Attachments: []Attachment{}}}))
	require(t, j.close())
	require(t, s.db.Close())
	runBun("scripts/replay-journal.ts")
	s, err = openStore(cfg)
	require(t, err)
	defer s.db.Close()
	require(t, s.db.QueryRow("SELECT count(*) FROM channels WHERE id=$1", other).Scan(&count))
	if count != 1 {
		t.Fatal("Bun did not replay the Go entry")
	}
	if testQueueState(t, s, fromGo) != "queued" {
		t.Fatal("Bun did not queue the Go interaction")
	}
}
