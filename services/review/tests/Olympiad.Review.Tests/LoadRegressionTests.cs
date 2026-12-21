using Npgsql;
using Olympiad.Persistence.Postgres;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class LoadRegressionTests
{
    [Fact]
    public void PoolBudgetRespectsConfiguredLimit()
    {
        const string connection = "Host=localhost;Database=review";
        Assert.Equal(20, new PostgresStore(connection).PoolSize);
        Assert.Equal(7, new PostgresStore(connection + ";Maximum Pool Size=7").PoolSize);
    }

    private static PostgresDatabase Database()
    {
        var db = new PostgresDatabase(TestDatabase.For(Guid.NewGuid().ToString()));
        db.Initialize();
        return db;
    }

    [Fact]
    public async Task PublishedGamesSleepUntilNewAdmissionAndExtraChecksBlockPublication()
    {
        var tx = new NpgsqlTransactions(Database());
        var check = DomainTests.Checked();
        await tx.Run<int>(null, s => { s.Checks.Save(check); return new(0); }, default);
        var source = new Source();
        var completion = new ReviewCompletion(tx, source, source);
        var refresh = new CompletionRefresh(tx, completion);
        Assert.False((await completion.Get("game", default)).Complete);
        Assert.Equal(0, (await refresh.Execute(default)).Refreshed);
        async Task<CompletionAssessment> Close(int version, params string[] receipts)
        {
            source.Version = version;
            return (await completion.Receive(new("integration", "close", version.ToString(), "fp"),
                "game", version, receipts, default)).Value;
        }
        Assert.True((await Close(1, check.Receipt.Id)).Complete);
        Assert.Equal(0, (await refresh.Execute(default)).Refreshed);
        Assert.False((await Close(2)).Complete);
        Assert.Equal(1, (await refresh.Execute(default)).Refreshed);
        Assert.Equal(["absent"], (await Close(3, check.Receipt.Id, "absent")).MissingReceiptIds);
        Assert.True((await Close(4, check.Receipt.Id)).Complete);
        Assert.Equal(0, (await refresh.Execute(default)).Refreshed);
    }

    [Fact]
    public async Task IndependentVerdictsAndConcurrentReplaysCountOncePerCheck()
    {
        var db = Database();
        var tx = new NpgsqlTransactions(db);
        var checks = Enumerable.Range(0, 12).Select(i => DomainTests.Check("check-" + i)).ToArray();
        await tx.Run<int>(null, s =>
        {
            foreach (var check in checks)
            {
                check.Claim(check.Id, "lease", DomainTests.Now, TimeSpan.FromMinutes(1), false);
                s.Checks.Save(check);
            }
            return new(0);
        }, default);
        var command = new RecordVerdict(tx, new Source());
        var results = await Task.WhenAll(checks.Concat(checks).Select(c =>
            command.Execute(new(c.Id, "record", c.Id, "fp"), c.Id, "lease", Verdict.Correct, default)));
        Assert.All(results, r => Assert.Equal(1, r.Value.Revision));
        var stats = Assert.Single(await new TaskStatisticsReader(db).Read("game", null, default));
        Assert.Equal(new TaskStatistics("task", 12, 12, 12), stats);
        using var connection = db.Open();
        using var cmd = new NpgsqlCommand("SELECT count(*) FROM outbox", connection);
        Assert.Equal(12L, cmd.ExecuteScalar());
    }

    private sealed class Source : IClock, IGameProfiles
    {
        public int Version = 1;
        public Task<DateTimeOffset> Now(CancellationToken ct) => Task.FromResult(DomainTests.Now);
        public Task<GameProfile> Get(string id, CancellationToken ct) => Task.FromResult(DomainTests.Game(Version));
    }
}
