package bot

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestValidateStickerDecision(t *testing.T) {
	if !validateStickerDecision(Fields{"attach": false}) {
		t.Fatal("false attach")
	}
	if !validateStickerDecision(Fields{"attach": true, "sticker": "s14"}) {
		t.Fatal("valid sticker")
	}
	if validateStickerDecision(Fields{"attach": true, "sticker": "s99"}) {
		t.Fatal("invalid id")
	}
	if validateStickerDecision(Fields{"attach": true}) {
		t.Fatal("missing sticker")
	}
}

func TestReplyStickerModes(t *testing.T) {
	if stickerModeFor("answered", "hello") != stickerModeNormal {
		t.Fatal("plain answer")
	}
	if stickerModeFor("refused", "拒絕") != stickerModeSpecial {
		t.Fatal("refusal")
	}
	if stickerModeFor("answered", temporaryError) != stickerModeSpecial {
		t.Fatal("error text")
	}
	if stickerModeFor("answered", "說明如下：\n```go\nfmt.Println(\"x\")\n```") != stickerModeSpecial {
		t.Fatal("code reply")
	}
	long := string(make([]rune, longTechnicalRunes))
	if stickerModeFor("answered", long) != stickerModeSpecial {
		t.Fatal("long technical")
	}
}

func TestSpecialStickerRoll(t *testing.T) {
	chooser := &stickerChooser{rand: func() float64 { return 0.0 }}
	id, err := chooser.choose(context.Background(), temporaryError, stickerModeSpecial, func(Audit) error { return nil }, nil)
	require(t, err)
	if val(id) != cryingStickerID {
		t.Fatal("expected crying sticker", id)
	}
	chooser.rand = func() float64 { return 0.99 }
	id, err = chooser.choose(context.Background(), temporaryError, stickerModeSpecial, func(Audit) error { return nil }, nil)
	require(t, err)
	if id != nil {
		t.Fatal("expected miss", id)
	}
}

func TestStickerDecisionModel(t *testing.T) {
	model := &stickerFixture{steps: []Fields{
		{"attach": true, "sticker": "s02"},
	}}
	chooser := &stickerChooser{model: model, rand: func() float64 { return 0 }}
	var logged Audit
	id, err := chooser.choose(context.Background(), "開心！", stickerModeNormal, func(a Audit) error {
		logged = a
		return nil
	}, nil)
	require(t, err)
	if val(id) != "s02" || logged.Stage != "sticker" || logged.Outcome != "chosen" {
		t.Fatal(logged, id)
	}
	if model.calls != 1 {
		t.Fatal("unexpected model calls", model.calls)
	}
}

type stickerFixture struct {
	steps  []Fields
	calls  int
}

func (s *stickerFixture) ask(_ context.Context, stage string, _ Prompt, valid func(Fields) bool, _ Record, _ func() error) (Fields, error) {
	if stage != "sticker" || s.calls >= len(s.steps) {
		return nil, errors.New("unexpected sticker model call")
	}
	value := s.steps[s.calls]
	s.calls++
	if !valid(value) {
		return nil, errors.New("invalid fixture")
	}
	return value, nil
}

func TestStickerCooldownPersistence(t *testing.T) {
	for _, driver := range []string{"duckdb", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			ctx := context.Background()
			s := fixtureDB(t, driver, true)
			ch := fixtureObservation(roomID)
			status, err := s.changeInstallation(ctx, ch, "install", Invocation{ID: "1200000000000000004", ActorID: userID, At: nowISO()})
			require(t, err)
			if !status.Enabled {
				t.Fatal(status)
			}
			turnID := "1200000000000000990"
			fixtureInput(ctx, t, s, ch, turnID, userID, "mention", nil, "")
			require(t, exec(ctx, s.db, qStickerCooldown, ch.ChannelID, "s03"))
			cooling, err := s.stickerOnCooldown(ctx, ch.ChannelID, "s03")
			require(t, err)
			if !cooling {
				t.Fatal("expected cooling")
			}
			ok, err := s.stickerOnCooldown(ctx, ch.ChannelID, "s02")
			require(t, err)
			if ok {
				t.Fatal("other sticker should not cool")
			}
			require(t, s.apply(ctx, uuid.NewString(), Entry{Kind: "finish", TurnID: turnID, Outcome: "answered", Reply: ptr("hi"), StickerID: ptr("s03")}))
			require(t, s.recordStickerUse(ctx, turnID, ch.ChannelID, "s03"))
			require(t, s.recordStickerUse(ctx, turnID, ch.ChannelID, "s03"))
			var count int
			require(t, s.db.QueryRowContext(ctx, "SELECT count(*) FROM sticker_cooldowns WHERE channel_id=$1 AND sticker_id='s03'", ch.ChannelID).Scan(&count))
			if count != 1 {
				t.Fatal("duplicate cooldown rows", count)
			}
		})
	}
}

func TestDeliveryReplyCooldownAndPermissions(t *testing.T) {
	ctx := context.Background()
	s := fixtureDB(t, "duckdb", true)
	j, err := openJournal(t.TempDir(), s.apply)
	require(t, err)
	defer j.close()
	d := &stickerTestDiscord{canAttach: true}
	w := &turnWorker{store: s, journal: j, discord: d, conversation: &conversation{}}
	ch := fixtureObservation(roomID)
	status, err := s.changeInstallation(ctx, ch, "install", Invocation{ID: "1200000000000000004", ActorID: userID, At: nowISO()})
	require(t, err)
	if !status.Enabled {
		t.Fatal(status)
	}
	scope := Scope{Observation: ch, Epoch: 1}
	fixtureInput(ctx, t, s, ch, "1200000000000000991", userID, "mention", nil, "")
	require(t, exec(ctx, s.db, qStickerCooldown, ch.ChannelID, "s05"))
	t.Run("cooling", func(t *testing.T) {
		reply := w.deliveryReply(ctx, Turn{Scope: scope, StickerID: ptr("s05"), Reply: ptr("hi")})
		if reply.Sticker != "" {
			t.Fatal("should omit cooling sticker", reply)
		}
	})
	t.Run("other sticker", func(t *testing.T) {
		reply := w.deliveryReply(ctx, Turn{Scope: scope, StickerID: ptr("s06"), Reply: ptr("hi")})
		if reply.Sticker != "s06" {
			t.Fatal("expected s06", reply)
		}
	})
	d.canAttach = false
	reply := w.deliveryReply(ctx, Turn{Scope: scope, StickerID: ptr("s07"), Reply: ptr("hi")})
	if reply.Sticker != "" {
		t.Fatal("missing attach permission", reply)
	}
}

type stickerTestDiscord struct {
	canAttach    bool
	rejectAttach bool
	mu           sync.Mutex
	sent         map[string]Message
}

func (d *stickerTestDiscord) inspect(_ context.Context, s Scope) (*Observation, error) {
	o := s.Observation
	o.ObservedAt = nowISO()
	return &o, nil
}
func (d *stickerTestDiscord) history(context.Context, string, string, int) ([]Message, error) {
	return nil, nil
}
func (d *stickerTestDiscord) canAttachFiles(context.Context, Scope) bool { return d.canAttach }
func (d *stickerTestDiscord) findThinking(context.Context, string, string, time.Time) (string, error) {
	return "", nil
}
func (d *stickerTestDiscord) discardThinking(context.Context, string, string) (bool, error) {
	return false, nil
}
func (d *stickerTestDiscord) send(_ context.Context, _, id string, reply channelReply) (Message, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.sent == nil {
		d.sent = map[string]Message{}
	}
	sticker := reply.Sticker
	if sticker != "" && (!d.canAttach || d.rejectAttach) {
		sticker = ""
	}
	m := Message{ID: "sent-" + id, Text: reply.Text, ReferenceID: &id, Attachments: []Attachment{}}
	if sticker != "" {
		m.Attachments = []Attachment{{ID: "att-" + id, Filename: sticker + ".png"}}
	}
	d.sent[m.ID] = m
	return m, nil
}
func (d *stickerTestDiscord) edit(context.Context, string, string, channelReply) (Message, error) {
	return Message{}, errors.New("unused")
}

func TestAttachFallbackHelper(t *testing.T) {
	if !attachFallback(&rejectedDelivery{code: "50013"}) {
		t.Fatal("permission rejection")
	}
	if attachFallback(&rejectedDelivery{code: "rate_limited"}) {
		t.Fatal("rate limit is not attach fallback")
	}
}

func TestOpenStickerFile(t *testing.T) {
	file, err := openStickerFile("s14")
	require(t, err)
	if file == nil || file.Name != "s14.png" {
		t.Fatal(file)
	}
}

func TestFinishWithStickerSkipsOnChooseError(t *testing.T) {
	model := &stickerStageFailModel{}
	c := &conversation{
		model:    model,
		stickers: newStickerChooser(model),
		p:        prompts{Refusal: "拒絕"},
	}
	result, err := c.finishWithSticker(context.Background(), outcome{State: "answered", Reply: ptr("回覆正文")}, "回覆正文", nil,
		func(a Audit) error { return nil })
	require(t, err)
	if val(result.Reply) != "回覆正文" || result.Sticker != nil {
		t.Fatal(result)
	}
}

type stickerStageFailModel struct{}

func (m *stickerStageFailModel) ask(_ context.Context, stage string, _ Prompt, _ func(Fields) bool, _ Record, _ func() error) (Fields, error) {
	if stage == "sticker" {
		return nil, errors.New("sticker model unavailable")
	}
	return nil, errors.New("unexpected stage " + stage)
}

type failAnswerModel struct{}

func (m *failAnswerModel) ask(_ context.Context, stage string, _ Prompt, _ func(Fields) bool, _ Record, _ func() error) (Fields, error) {
	if stage != "answer" {
		return nil, errors.New("unexpected stage " + stage)
	}
	return nil, errors.New("answer model unavailable")
}

type failingChooser struct{}

func (failingChooser) choose(context.Context, string, stickerMode, Record, func() error) (*string, error) {
	return nil, errors.New("sticker picker unavailable")
}

func startJournalFlush(ctx context.Context, t *testing.T, j *Journal) func() {
	t.Helper()
	flushCtx, flushStop := context.WithCancel(ctx)
	flushDone := make(chan struct{})
	go func() {
		defer close(flushDone)
		(&application{journal: j, fatal: make(chan error, 1)}).flushLoop(flushCtx)
	}()
	return func() { flushStop(); <-flushDone }
}
func TestWorkerFailedTurnKeepsTemporaryErrorWithoutSticker(t *testing.T) {
	ctx := context.Background()
	s := fixtureDB(t, "duckdb", true)
	j, err := openJournal(t.TempDir(), s.apply)
	require(t, err)
	defer j.close()
	stopFlush := startJournalFlush(ctx, t, j)
	defer stopFlush()
	ch := fixtureObservation(roomID)
	status, err := s.changeInstallation(ctx, ch, "install", Invocation{ID: "1200000000000000004", ActorID: userID, At: nowISO()})
	require(t, err)
	if !status.Enabled {
		t.Fatal(status)
	}
	turnID := "1200000000000000101"
	fixtureInput(ctx, t, s, ch, turnID, userID, "mention", nil, "")
	discord := &stickerTestDiscord{canAttach: true}
	w := &turnWorker{
		store: s, journal: j, discord: discord,
		context: &contextBuilder{store: s, discord: discord, botID: "test-bot", historyLimit: 20},
		conversation: &conversation{
			model:    &failAnswerModel{},
			stickers: failingChooser{},
			p:        prompts{General: "測試"},
		},
	}
	claimed, err := s.claim(ctx, nil, true, false, false)
	require(t, err)
	if claimed == nil || claimed.ID != turnID {
		t.Fatalf("claim: %+v", claimed)
	}
	require(t, w.generate(ctx, *claimed))
	var reply, stickerID *string
	var outcome string
	require(t, s.db.QueryRowContext(ctx, "SELECT state, reply, sticker_id FROM turns WHERE id=$1", turnID).Scan(&outcome, &reply, &stickerID))
	if outcome != "ready" || val(reply) != temporaryError || stickerID != nil {
		t.Fatalf("turn state=%s reply=%v sticker=%v", outcome, reply, stickerID)
	}
}

func TestDeliverSkipsCooldownWhenAttachFallback(t *testing.T) {
	ctx := context.Background()
	s := fixtureDB(t, "duckdb", true)
	ch := fixtureObservation(roomID)
	status, err := s.changeInstallation(ctx, ch, "install", Invocation{ID: "1200000000000000004", ActorID: userID, At: nowISO()})
	require(t, err)
	if !status.Enabled {
		t.Fatal(status)
	}
	turnID := "1200000000000000102"
	fixtureInput(ctx, t, s, ch, turnID, userID, "mention", nil, "")
	require(t, exec(ctx, s.db, "UPDATE turns SET state='processing' WHERE id=$1", turnID))
	require(t, s.apply(ctx, uuid.NewString(), Entry{Kind: "finish", TurnID: turnID, Outcome: "answered", Reply: ptr("答案"), StickerID: ptr("s08")}))
	d := &stickerTestDiscord{canAttach: true, rejectAttach: true}
	w := &turnWorker{store: s, discord: d, conversation: &conversation{}}
	tu, err := s.loadTurn(ctx, s.db, turnID)
	require(t, err)
	delivery := w.deliveryReply(ctx, tu)
	if delivery.Sticker != "s08" {
		t.Fatal("expected sticker in delivery attempt", delivery)
	}
	m, err := d.send(ctx, tu.Scope.ChannelID, turnID, delivery)
	require(t, err)
	if messageDeliveredSticker(m, "s08") {
		t.Fatal("fallback should leave message without sticker file")
	}
	var recorded bool
	require(t, s.db.QueryRowContext(ctx, "SELECT sticker_cooldown_recorded FROM turns WHERE id=$1", turnID).Scan(&recorded))
	if recorded {
		t.Fatal("cooldown must not be recorded without attachment")
	}
}