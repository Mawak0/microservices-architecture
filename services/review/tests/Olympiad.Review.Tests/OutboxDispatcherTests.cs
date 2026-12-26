using System.Text.Json;
using Npgsql;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class OutboxDispatcherTests
{
    private readonly string identity = Guid.NewGuid().ToString();
    private readonly ManualOutboxTimeProvider time = new(DomainTests.Now);
    private static DateTimeOffset Now => DomainTests.Now;

    private PostgresDatabase Database()
    {
        var database = new PostgresDatabase(TestDatabase.For(identity));
        database.Initialize();
        return database;
    }

    [Fact]
    public async Task FailedCaseDoesNotBlockOtherCasesButCompletionWaitsForTheWholeGame()
    {
        var database = Database();
        var check = DomainTests.Checked();
        var appeal = Appeal.Open("appeal", check, "request");
        var game = check.Receipt.GameId;
        var first = Verdict("first", game, check.Id);
        var opened = new ReviewEvent("appeal-opened", "AppealOpened", Now, appeal.Id,
            new AppealEventData(game, 1, appeal.Id, check.Id, "team", "task"));
        var refund = new ReviewEvent("refund", "AppealUsageReturned", Now, appeal.Id,
            new ReturnedUsageData(game, 1, appeal.Id));
        var withdrawn = new ReviewEvent("withdrawn", "VerdictWithdrawnForRetake", Now, check.Id,
            new WithdrawnVerdictData(game, 1, check.Id, "receipt", "blank", "team", "task", 2, 2));
        var otherCase = Verdict("other-case", game, "different");
        var completion = Complete("completion", game);
        var afterCompletion = Verdict("later", game, "another");
        var otherGame = Complete("other-game", "game-2");
        await new NpgsqlTransactions(database).Run<int>(null, s =>
        {
            s.Checks.Save(check); s.Appeals.Save(appeal);
            foreach (var e in new[] { first, opened, refund, withdrawn, otherCase, completion, afterCompletion, otherGame })
                s.Events.Add(e);
            return new(0);
        }, default);

        var offline = new RecordingPublisher(first.EventId);
        await Assert.ThrowsAsync<DomainFailure>(() => new OutboxDispatcher(database, offline, time).Drain(default));
        // The refund belongs to the same check despite carrying only an appeal ID.
        // Independent work, even in the same game, is not held behind the failed case.
        Assert.Equal(new[] { "first", "other-case", "other-game" }, offline.EventIds);

        var online = new RecordingPublisher();
        Assert.Equal(0, await new OutboxDispatcher(Database(), online, time).Drain(default));
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(6, await new OutboxDispatcher(Database(), online, time).Drain(default));
        Assert.Equal(new[] { "first", "appeal-opened", "refund", "withdrawn", "completion", "later" }, online.EventIds);
        Assert.Equal(0, await new OutboxDispatcher(database, online, time).Drain(default));
    }

    [Fact]
    public async Task ConcurrentWorkersSkipActiveClaimAndItsSuccessors()
    {
        var database = Database();
        await Add(database, Verdict("first", "game", "case"), Verdict("successor", "game", "case"),
            Verdict("independent", "game", "another"));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var held = new HeldPublisher("first", false);
        var running = new OutboxDispatcher(database, held, time).Drain(timeout.Token);
        await held.Entered.Task.WaitAsync(timeout.Token);
        try
        {
            var concurrent = new RecordingPublisher();
            Assert.Equal(1, await new OutboxDispatcher(database, concurrent, time).Drain(timeout.Token));
            Assert.Equal(new[] { "independent" }, concurrent.EventIds);
        }
        finally { held.Release.TrySetResult(); }
        Assert.Equal(2, await running);
        Assert.Equal(new[] { "first", "successor" }, held.EventIds);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ExpiredClaimCannotAcknowledgeOrRescheduleAReplacement(bool oldFailure)
    {
        var database = Database();
        await Add(database, Verdict("stable-id", "game", "case"));
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var old = new HeldPublisher("stable-id", oldFailure);
        var runningOld = new OutboxDispatcher(database, old, time).Drain(timeout.Token);
        await old.Entered.Task.WaitAsync(timeout.Token);
        var replacement = new HeldPublisher("stable-id", false);
        Task<int>? runningReplacement = null;
        try
        {
            time.Advance(TimeSpan.FromSeconds(31));
            runningReplacement = new OutboxDispatcher(database, replacement, time).Drain(timeout.Token);
            await replacement.Entered.Task.WaitAsync(timeout.Token);
            old.Release.TrySetResult();
            if (oldFailure) await Assert.ThrowsAsync<DomainFailure>(() => runningOld);
            else Assert.Equal(0, await runningOld);
        }
        finally
        {
            old.Release.TrySetResult();
            replacement.Release.TrySetResult();
        }
        Assert.Equal(1, await runningReplacement!);
        Assert.Equal(new[] { "stable-id" }, old.EventIds);
        Assert.Equal(old.EventIds, replacement.EventIds);
        Assert.Equal(0, await new OutboxDispatcher(database, new RecordingPublisher(), time).Drain(default));
    }

    [Fact]
    public async Task StoppedDeliveryIsRecoveredOnlyAfterLeaseExpiry()
    {
        var database = Database();
        await Add(database, Verdict("stable-id", "game", "case"));
        using var stopping = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var held = new HeldPublisher("stable-id", false);
        var running = new OutboxDispatcher(database, held, time).Drain(stopping.Token);
        await held.Entered.Task.WaitAsync(stopping.Token);
        stopping.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running);
        var online = new RecordingPublisher();
        Assert.Equal(0, await new OutboxDispatcher(Database(), online, time).Drain(default));
        time.Advance(TimeSpan.FromSeconds(30));
        Assert.Equal(1, await new OutboxDispatcher(Database(), online, time).Drain(default));
        Assert.Equal(new[] { "stable-id" }, online.EventIds);
    }

    [Fact]
    public async Task BackoffIsDurableAndCapped()
    {
        var database = Database();
        await Add(database, Verdict("stable-id", "game", "case"));
        var failure = new RecordingPublisher("stable-id");
        foreach (var seconds in new[] { 1, 2, 4, 8, 16, 32, 60, 60 })
        {
            var dispatcher = new OutboxDispatcher(database, failure, time);
            await Assert.ThrowsAsync<DomainFailure>(() => dispatcher.Drain(default));
            time.Advance(TimeSpan.FromSeconds(seconds) - TimeSpan.FromMilliseconds(1));
            Assert.Equal(0, await new OutboxDispatcher(Database(), failure, time).Drain(default));
            time.Advance(TimeSpan.FromMilliseconds(1));
        }
        Assert.Equal(8, failure.EventIds.Count);
        using var connection = database.Open();
        using var attention = new NpgsqlCommand("""
            SELECT event_id FROM outbox WHERE published=0 AND attempts>=8 AND last_failure IS NOT NULL
            """, connection);
        Assert.Equal("stable-id", attention.ExecuteScalar());
        Assert.All(failure.EventIds, id => Assert.Equal("stable-id", id));
        var online = new RecordingPublisher();
        Assert.Equal(1, await new OutboxDispatcher(Database(), online, time).Drain(default));
        Assert.Equal(new[] { "stable-id" }, online.EventIds);
        Assert.Null(attention.ExecuteScalar());
    }

    [Fact]
    public async Task DeferredBacklogDoesNotScanTwentyThousandPayloadsOrPassBarrier()
    {
        var db = Database();
        await using var c = db.Open();
        await using var seed = new NpgsqlCommand("""
            INSERT INTO outbox(event_id,message,game_id,case_id,available_at)
            SELECT i::text,repeat('x',500),'busy',i::text,@later FROM generate_series(1,20000) i;
            INSERT INTO outbox(event_id,message,game_id,case_id) VALUES('barrier','{}','busy',NULL);
            INSERT INTO outbox(event_id,message,game_id,case_id)
            SELECT 'ok'||i::text,'{}','independent',i::text FROM generate_series(1,100) i;
            ANALYZE outbox;
            """, c);
        seed.Parameters.AddWithValue("later", Now.AddHours(1));
        await seed.ExecuteNonQueryAsync();
        var worker = Guid.NewGuid();
        await using var explain = new NpgsqlCommand(
            "EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + OutboxDispatcher.ClaimSql, c);
        explain.Parameters.AddWithValue("now", Now);
        explain.Parameters.AddWithValue("lease", Now.AddSeconds(30));
        explain.Parameters.AddWithValue("worker", worker);
        using var plan = JsonDocument.Parse(Assert.IsType<string>(await explain.ExecuteScalarAsync()));
        var root = plan.RootElement[0].GetProperty("Plan");
        var blocks = root.GetProperty("Shared Hit Blocks").GetInt64() + root.GetProperty("Shared Read Blocks").GetInt64();
        Assert.True(blocks < 500, $"Unexpected outbox scan: {blocks} blocks. {root}");
        await using var verify = new NpgsqlCommand("SELECT event_id FROM outbox WHERE worker_token=@worker", c);
        verify.Parameters.AddWithValue("worker", worker);
        Assert.Equal("ok1", await verify.ExecuteScalarAsync());
    }

    [Fact]
    public async Task UpgradingExistingOutboxPreservesPayloadsAndDerivesCaseScopes()
    {
        var database = Database();
        var check = DomainTests.Checked();
        var appeal = Appeal.Open("appeal", check, "request");
        await new NpgsqlTransactions(database).Run<int>(null, s =>
        {
            s.Checks.Save(check); s.Appeals.Save(appeal); return new(0);
        }, default);
        var game = check.Receipt.GameId;
        var first = Verdict("first", game, check.Id);
        var refund = new ReviewEvent("refund", "AppealUsageReturned", Now, appeal.Id,
            new ReturnedUsageData(game, 1, appeal.Id));
        using (var connection = database.Open())
        {
            using var create = new NpgsqlCommand("""
                DROP TABLE outbox;
                CREATE TABLE outbox(event_id TEXT PRIMARY KEY,message TEXT NOT NULL,published INTEGER NOT NULL DEFAULT 0,
                    arrival_order BIGINT GENERATED ALWAYS AS IDENTITY);
                """, connection);
            create.ExecuteNonQuery();
            foreach (var e in new[] { Verdict("published-before", game, "another"), first, refund,
                Verdict("independent", game, "other"), Complete("completion", game) })
            {
                var json = JsonSerializer.Serialize(new { e.EventId, e.Type, e.OccurredAt, e.AggregateId, Data = (object)e.Data },
                    new JsonSerializerOptions(JsonSerializerDefaults.Web));
                using var insert = new NpgsqlCommand("INSERT INTO outbox(event_id,message,published) VALUES(@id,@message,@published)", connection);
                insert.Parameters.AddWithValue("id", e.EventId);
                insert.Parameters.AddWithValue("message", json);
                insert.Parameters.AddWithValue("published", e.EventId == "published-before" ? 1 : 0);
                insert.ExecuteNonQuery();
            }
        }
        database.Initialize();
        var offline = new RecordingPublisher("first");
        await Assert.ThrowsAsync<DomainFailure>(() => new OutboxDispatcher(database, offline, time).Drain(default));
        Assert.Equal(new[] { "first", "independent" }, offline.EventIds);
        database.Initialize(); // a restart must not reset the durable retry
        var online = new RecordingPublisher();
        Assert.Equal(0, await new OutboxDispatcher(database, online, time).Drain(default));
        time.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(3, await new OutboxDispatcher(database, online, time).Drain(default));
        Assert.Equal(new[] { "first", "refund", "completion" }, online.EventIds);
        Assert.Equal(first.Data, online.Messages[0].Data);
        Assert.Equal(refund.Data, online.Messages[1].Data);
    }

    private static Task Add(PostgresDatabase database, params ReviewEvent[] events) =>
        new NpgsqlTransactions(database).Run<int>(null, s =>
        {
            foreach (var e in events) s.Events.Add(e);
            return new(0);
        }, default);

    private static ReviewEvent Verdict(string id, string gameId, string checkId) => new(id, "VerdictIssued", Now, checkId,
        new VerdictEventData(gameId, 1, checkId, "receipt", "blank", "team", "task", "correct", 1));
    private static ReviewEvent Complete(string id, string gameId) => new(id, "AllChecksCompleted", Now, gameId,
        new CompletionEventData(gameId, 1, []));

    private class RecordingPublisher(string? fail = null) : IEventPublisher
    {
        public List<ReviewEvent> Messages { get; } = [];
        public IReadOnlyList<string> EventIds => Messages.Select(message => message.EventId).ToArray();
        public virtual Task Publish(ReviewEvent message, CancellationToken cancellationToken)
        {
            Messages.Add(message);
            return message.EventId == fail ? Task.FromException(new DomainFailure("OFFLINE", FailureKind.Dependency)) : Task.CompletedTask;
        }
    }

    private sealed class HeldPublisher(string heldId, bool fail) : RecordingPublisher(fail ? heldId : null)
    {
        public TaskCompletionSource Entered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override async Task Publish(ReviewEvent message, CancellationToken cancellationToken)
        {
            if (message.EventId == heldId)
            {
                Entered.TrySetResult();
                await Release.Task.WaitAsync(cancellationToken);
            }
            await base.Publish(message, cancellationToken);
        }
    }
}

internal sealed class ManualOutboxTimeProvider(DateTimeOffset now) : TimeProvider
{
    private long ticks = now.UtcTicks;
    public override DateTimeOffset GetUtcNow() => new(Interlocked.Read(ref ticks), TimeSpan.Zero);
    public void Advance(TimeSpan span) => Interlocked.Add(ref ticks, span.Ticks);
}
