using System.Text.Json;
using Npgsql;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class NextAvailableTests
{
    private static PostgresDatabase Database()
    {
        var db = new PostgresDatabase(TestDatabase.For(Guid.NewGuid().ToString()));
        db.Initialize();
        return db;
    }

    private sealed class Clock : IClock
    {
        public Task<DateTimeOffset> Now(CancellationToken ct) => Task.FromResult(DomainTests.Now);
    }

    [Fact]
    public async Task ConcurrentAssignmentsRespectGlobalActorCapacityAndReplay()
    {
        var db = Database();
        var tx = new NpgsqlTransactions(db);
        var assignments = new CheckAssignments(tx, new Clock(), new(TimeSpan.FromMinutes(5)));
        await tx.Run<int>(null, s =>
        {
            for (var i = 0; i < 96; i++) s.Checks.Save(DomainTests.Check($"c{i}"));
            return new(0);
        }, default);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        Task<Outcome<CheckView?>> Next(string actor, string key) =>
            assignments.Next(new(actor, "next", key, "game"), "game", timeout.Token);
        var results = await Task.WhenAll(Enumerable.Range(0, 40).Select(async i =>
        {
            var first = await Next($"actor{i}", "first");
            var second = await Next($"actor{i}", "second");
            return new[] { first.Value!.Id, second.Value!.Id };
        }));
        Assert.Equal(80, results.SelectMany(pair => pair).Distinct().Count());
        var replays = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => Next("same", "same")));
        Assert.Single(replays.Select(r => r.Value!.Id).Distinct());
        var requests = await Task.WhenAll(Enumerable.Range(0, 6).Select(i => Next("same", i.ToString())));
        Assert.Single(requests, r => r.Value is not null);
    }

    [Theory]
    [InlineData(100)]
    [InlineData(12500)]
    public async Task CompletedPrefixDoesNotIncreaseRowsRead(int completed)
    {
        var db = Database();
        await using var connection = db.Open();
        // Insert completed rows first. A scan on (game_id,arrival_order) used to
        // discard all of them before returning the single result of LIMIT 1.
        await using var seed = new NpgsqlCommand("""
            INSERT INTO checks(id,receipt_id,game_id,snapshot,queue_stage)
            SELECT i::text, i::text, 'game',
                jsonb_build_object('receipt',jsonb_build_object('taskId',i%25),
                    'verdict',CASE WHEN i<=@done THEN 0 END)::text,
                CASE WHEN i<=@done THEN 2 WHEN i<=@done+100 THEN 0 ELSE 3 END
            FROM generate_series(1,@done+200) i ORDER BY i;
            ANALYZE checks;
            """, connection);
        seed.Parameters.AddWithValue("done", completed);
        await seed.ExecuteNonQueryAsync();

        foreach (var appeal in new[] { false, true })
        {
            await using var explain = new NpgsqlCommand("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " +
                CheckRepository.NextAvailableSql(appeal), connection);
            explain.Parameters.AddWithValue("game", "game");
            explain.Parameters.AddWithValue("now", DomainTests.Now.UtcDateTime);
            using var plan = JsonDocument.Parse(Assert.IsType<string>(await explain.ExecuteScalarAsync()));
            var root = plan.RootElement[0].GetProperty("Plan");
            Assert.Equal(1, root.GetProperty("Actual Rows").GetInt32());
            // Count rows visited at the table scan, not the output of the Limit node.
            var scan = Assert.Single(Nodes(root), node =>
                node.TryGetProperty("Relation Name", out var name) && name.GetString() == "checks");
            var visited = scan.GetProperty("Actual Rows").GetInt64();
            if (scan.TryGetProperty("Rows Removed by Filter", out var removed)) visited += removed.GetInt64();
            if (scan.TryGetProperty("Rows Removed by Index Recheck", out var rechecked)) visited += rechecked.GetInt64();
            visited *= scan.GetProperty("Actual Loops").GetInt64();
            Assert.True(visited == 1, $"Read {visited} rows with {completed} completed, appeal={appeal}. {root}");
        }
    }

    private static IEnumerable<JsonElement> Nodes(JsonElement node)
    {
        yield return node;
        if (node.TryGetProperty("Plans", out var plans))
            foreach (var child in plans.EnumerateArray())
                foreach (var descendant in Nodes(child)) yield return descendant;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task OldestEligibleIsLockedAndAnotherWorkerGetsTheNextCase(bool appeal)
    {
        var db = Database();
        var now = DomainTests.Now;
        var atExpiry = now.AddMinutes(1);
        AnswerCheck Pending(string id)
        {
            var check = DomainTests.Check(id);
            if (appeal)
            {
                check.Claim("jury", "original", now, TimeSpan.FromMinutes(1), false);
                check.Record(Verdict.Incorrect, "jury", "original", now);
                check.OpenAppeal();
            }
            return check;
        }

        var tx = new NpgsqlTransactions(db);
        await tx.Run<int>(null, session =>
        {
            var active = Pending("active");
            active.Claim("owner", "live", now, TimeSpan.FromMinutes(2), appeal);
            var expired = Pending("expired");
            expired.Claim("former", "old", now, TimeSpan.FromMinutes(1), appeal);
            session.Checks.Save(active);
            session.Checks.Save(expired);
            session.Checks.Save(Pending("waiting"));
            return new(0);
        }, default);

        using var first = db.Open();
        using var transaction = first.BeginTransaction();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var queue = new CheckRepository(new DatabaseScope(first, transaction, timeout.Token));
        Assert.Equal("expired", queue.NextAvailable("game", atExpiry, appeal)?.Id);
        using var second = db.Open();
        using var otherTransaction = second.BeginTransaction();
        using var limit = new NpgsqlCommand("SET LOCAL lock_timeout='1s'", second, otherTransaction);
        limit.ExecuteNonQuery();
        var otherQueue = new CheckRepository(new DatabaseScope(second, otherTransaction, timeout.Token));
        var next = Assert.IsType<AnswerCheck>(otherQueue.NextAvailable("game", atExpiry, appeal));
        Assert.Equal("waiting", next.Id);
        next.Claim("other", "new", atExpiry, TimeSpan.FromMinutes(1), appeal);
        otherQueue.Save(next);
        otherTransaction.Commit();
        transaction.Rollback();
        Assert.Equal("expired", (await tx.Run<string?>(null, s =>
            new(s.Checks.NextAvailable("game", atExpiry, appeal)?.Id), default)).Value);
    }
}
