using Npgsql;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;
namespace Olympiad.Review.Tests;
public sealed class PersistenceTests : IDisposable
{
    private readonly string directory = Path.Combine(Path.GetTempPath(), "olympiad-review-tests-" + Guid.NewGuid());
    private PostgresDatabase Database()
    {
        var database = new PostgresDatabase(TestDatabase.For(Path.Combine(directory, "review.db")));
        database.Initialize(); return database;
    }
    private static CommandIdentity Identity(string key = "key", string actor = "actor") => new(actor, "verdict", key, "hash");
    [Fact]
    public async Task ActivityRestoresOnlyActorsLiveAppealWithReason()
    {
        var database = Database();
        var tx = new NpgsqlTransactions(database);
        var check = DomainTests.Checked();
        check.OpenAppeal();
        check.Claim("appeal-reviewer", "appeal-lease", DomainTests.Now, TimeSpan.FromMinutes(5), true);
        var appeal = Appeal.Open("appeal-id", check, "original reason");
        await tx.Run<int>(null, s => { s.Checks.Save(check); s.Appeals.Save(appeal); return new(0); }, default);
        var search = new ReviewSearch(check.Receipt.GameId, null, null, null, null, null, 0, 12);
        var reader = new ReviewWorklistReader(database);
        var own = await reader.Activity(search, "appeal-reviewer", DomainTests.Now, default);
        var item = Assert.Single(own.ActiveAppeals!);
        Assert.Equal("appeal-id", item.Id);
        Assert.Equal("original reason", item.Reason);
        Assert.Equal("appeal-lease", item.Check.Lease!.Token);
        Assert.Empty((await reader.Activity(search, "another-user", DomainTests.Now, default)).ActiveAppeals!);
        Assert.Empty((await reader.Activity(search, "appeal-reviewer", DomainTests.Now.AddMinutes(6), default)).ActiveAppeals!);
    }

    [Fact]
    public async Task ConcurrentCompletionPollingDoesNotRewriteUnchangedState()
    {
        var database = Database(); var tx = new NpgsqlTransactions(database);
        await tx.Run<int>(null, s => { s.Completions.Save(new("game")); return new(0); }, default);
        string RowVersion()
        {
            using var connection = database.Open();
            using var command = new NpgsqlCommand("SELECT xmin::text FROM completions WHERE game_id='game'", connection);
            return (string)command.ExecuteScalar()!;
        }
        var originalVersion = RowVersion();
        await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(() =>
            new NpgsqlTransactions(database).Run<int>(null, s =>
            {
                s.Completions.Save(s.Completions.Get("game")); return new(0);
            }, default))));
        Assert.Equal(originalVersion, RowVersion());

        await tx.Run<int>(null, s =>
        {
            var completion = s.Completions.Get("game");
            completion.Receive(1, ["receipt"], 1); s.Completions.Save(completion); return new(0);
        }, default);
        Assert.NotEqual(originalVersion, RowVersion());
        var saved = await tx.Run<CompletionSnapshot>(null, s => new(s.Completions.Get("game").Snapshot()), default);
        Assert.Equal(["receipt"], saved.Value.ReceiptIds);
    }
    [Fact]
    public async Task RestartRetainsCheckLeaseFencingAndSuccessfulResponse()
    {
        var tx = new NpgsqlTransactions(Database()); var c = DomainTests.Check();
        c.Claim("actor", "token", DomainTests.Now, TimeSpan.FromMinutes(1), false);
        await tx.Run<CheckView>(null, s => { s.Checks.Save(c); return new(CheckView.From(c)); }, default);
        var first = await new RecordVerdict(tx, new FixedClock()).Execute(Identity(), c.Id, "token", Verdict.Incorrect, default);
        var restarted = new NpgsqlTransactions(Database());
        var replay = await new RecordVerdict(restarted, new OfflineClock()).Execute(Identity(), c.Id, "token", Verdict.Incorrect, default);
        Assert.Equal(first.Value.Revision, replay.Value.Revision); Assert.Equal(first.Value.History, replay.Value.History);
        Assert.Equal("IDEMPOTENCY_KEY_REUSED", (await Assert.ThrowsAsync<DomainFailure>(() =>
            restarted.Replay<CheckView>(Identity() with { Fingerprint = "changed-token" }, default))).Code);
        Assert.Null(await restarted.Replay<CheckView>(Identity(actor: "other"), default));
    }
    [Fact]
    public async Task TransactionRollsBackAggregateAndOutboxTogether()
    {
        var database = Database(); var tx = new NpgsqlTransactions(database); var c = DomainTests.Check();
        await Assert.ThrowsAsync<InvalidOperationException>(() => tx.Run<int>(null, s =>
        {
            s.Checks.Save(c); s.Events.Add(Event()); throw new InvalidOperationException("failure before commit");
        }, default));
        var count = (await tx.Run<int>(null, s => new(s.Checks.ForGame("game").Count), default)).Value;
        Assert.Equal(0, count); Assert.Equal(0, await new OutboxDispatcher(database, new RecordingPublisher()).Drain(default));
    }
    [Fact]
    public async Task SeparateConnectionsCannotOverconsumeQuota()
    {
        var tx = new NpgsqlTransactions(Database());
        await tx.Run<int>(null, s => { s.Quotas.Save(new("game", 1)); return new(0); }, default);
        async Task<string> Consume()
        {
            try
            {
                await Task.Run(() => new NpgsqlTransactions(Database()).Run<int>(null, s =>
                {
                    var quota = s.Quotas.Get("game"); quota.Use(); s.Quotas.Save(quota); return new(quota.Used);
                }, default)); return "success";
            }
            catch (DomainFailure failure) { return failure.Code; }
        }
        var results = await Task.WhenAll(Consume(), Consume());
        Assert.Single(results, r => r == "success"); Assert.Single(results, r => r == "APPEAL_QUOTA_EXHAUSTED");
        Assert.Equal(1, (await tx.Run<int>(null, s => new(s.Quotas.Get("game").Used), default)).Value);
    }
    [Fact]
    public async Task SqlUniqueConstraintsProtectReceiptAndAppealIdentity()
    {
        var tx = new NpgsqlTransactions(Database()); var first = DomainTests.Checked();
        await tx.Run<int>(null, s => { s.Checks.Save(first); s.Appeals.Save(Appeal.Open("first", first, "request")); return new(0); }, default);
        var duplicate = AnswerCheck.Create("different", first.Receipt, "4");
        await Assert.ThrowsAsync<PostgresException>(() => tx.Run<int>(null, s => { s.Checks.Save(duplicate); return new(0); }, default));
        await Assert.ThrowsAsync<PostgresException>(() => tx.Run<int>(null, s =>
        {
            s.Appeals.Save(Appeal.Open("second", first, "request")); return new(0);
        }, default));
    }
    [Fact]
    public async Task RejectedDeliveryDoesNotBlockTheBatchAndKeepsItsIdAcrossRestart()
    {
        var database = Database(); var tx = new NpgsqlTransactions(database); var message = Event();
        var next = message with { EventId = "next", AggregateId = "other-game", Data = new CompletionEventData("other-game", 1, []) };
        await tx.Run<int>(null, s => { s.Events.Add(message); s.Events.Add(next); return new(0); }, default);
        var offline = new RecordingPublisher { RejectedEventId = message.EventId };
        await Assert.ThrowsAsync<DomainFailure>(() => new OutboxDispatcher(database, offline).Drain(default));
        await Assert.ThrowsAsync<DomainFailure>(() => new OutboxDispatcher(database, offline).Drain(default));
        Assert.Equal(new[] { message.EventId, next.EventId, message.EventId }, offline.Messages.Select(e => e.EventId));
        var online = new RecordingPublisher();
        Assert.Equal(1, await new OutboxDispatcher(Database(), online).Drain(default));
        Assert.Equal(message.EventId, Assert.Single(online.Messages).EventId);
        Assert.Equal(0, await new OutboxDispatcher(Database(), online).Drain(default));
    }
    [Fact]
    public async Task DuplicateDeliveryUsesPersistedCaseWithoutExternalDependencies()
    {
        var tx = new NpgsqlTransactions(Database()); var c = DomainTests.Check();
        await tx.Run<int>(null, s => { s.Checks.Save(c); return new(0); }, default);
        var result = await new ReceiveReceipt(tx, new OfflineReceipts(), new OfflineTasks())
            .Execute(Identity(), "new-event", c.Receipt, default);
        Assert.Equal(c.Id, result.Value.Id); Assert.Equal("4", result.Value.ReferenceAnswer);
        var changed = c.Receipt with { TaskId = "other" };
        var failure = await Assert.ThrowsAsync<DomainFailure>(() => new ReceiveReceipt(tx, new OfflineReceipts(), new OfflineTasks())
            .Execute(Identity("other-key"), "other-event", changed, default));
        Assert.Equal("RECEIPT_MISMATCH", failure.Code);
    }
    private static ReviewEvent Event() => new("stable-event", "AllChecksCompleted", DomainTests.Now, "game",
        new CompletionEventData("game", 1, []));
    private sealed class RecordingPublisher : IEventPublisher
    {
        public string? RejectedEventId { get; init; }
        public List<ReviewEvent> Messages { get; } = [];
        public Task Publish(ReviewEvent message, CancellationToken cancellationToken)
        {
            Messages.Add(message);
            return message.EventId == RejectedEventId ? Task.FromException(new DomainFailure("OFFLINE", FailureKind.Dependency)) : Task.CompletedTask;
        }
    }
    private sealed class FixedClock : IClock { public Task<DateTimeOffset> Now(CancellationToken ct) => Task.FromResult(DomainTests.Now); }
    private sealed class OfflineClock : IClock { public Task<DateTimeOffset> Now(CancellationToken ct) => throw new InvalidOperationException("Clock called during replay"); }
    private sealed class OfflineReceipts : IAcceptedReceipts { public Task<Receipt> Get(string id, CancellationToken ct) => throw new InvalidOperationException("Receipt dependency called"); }
    private sealed class OfflineTasks : ITaskAnswers { public Task<string> Get(string id, CancellationToken ct) => throw new InvalidOperationException("Task dependency called"); }
    public void Dispose()
    {
        NpgsqlConnection.ClearAllPools();
        if (Directory.Exists(directory)) Directory.Delete(directory, recursive: true);
    }
}
