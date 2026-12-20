using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Olympiad.Monitoring;
using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class QualityTests
{
    [Fact]
    public void FrozenReferenceDetectsSlowAndFastResponsesAndSeries()
    {
        var metric = new Chart(log: true);
        for (var i = 0; i < Shewhart.Minimum; i++) Assert.Null(metric.Observe(100 + i % 2));
        var fitted = metric.Reference;
        Assert.Equal("above-3sigma", metric.Observe(800)!.Signal);
        Assert.Equal("below-3sigma", metric.Observe(0)!.Signal);
        Assert.Same(fitted, metric.Reference);
        Assert.Equal("trend-6", Shewhart.Signal([-1, -.5, 0, .2, .4, .5]));
        Assert.Equal("shift-9", Shewhart.Signal(Enumerable.Repeat(.2, 9).ToArray()));
        Assert.Equal("two-of-three", Shewhart.Signal([-2.2, 0, -2.4]));
        Assert.Equal("four-of-five", Shewhart.Signal([1.2, 1.4, 0, 1.5, 1.2]));
        Assert.Null(Shewhart.Signal([.4, -.1, 0, 1, -.2]));
    }

    [Fact]
    public void SilenceIsNotAZeroErrorSample()
    {
        var rate = new Chart();
        var errors = new Chart(proportion: true);
        for (var i = 0; i < Shewhart.Minimum; i++)
        {
            rate.Observe(100 + i % 2);
            errors.Observe(1, 100);
        }
        Assert.Equal("below-3sigma", rate.Observe(0)!.Signal);
        Assert.Throws<ArgumentOutOfRangeException>(() => errors.Observe(0, 0));
        Assert.Equal("above-3sigma", errors.Observe(30, 100)!.Signal);
    }

    [Fact]
    public async Task ReadinessRequiresSchemaRecoversAndRemainsReadyOnAnomaly()
    {
        var cs = TestDatabase.For(Guid.NewGuid().ToString());
        var settings = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["Storage:ConnectionString"] = cs, ["Monitoring:PeriodSeconds"] = "1"
        }).Build();
        using var services = new ServiceCollection().BuildServiceProvider();
        using var monitor = new RuntimeMonitor(new("review", "test", "checks", "published", false, null),
            settings, services, NullLogger<RuntimeMonitor>.Instance);
        Assert.False(monitor.Current().Ready);
        await monitor.StartAsync(default);
        try
        {
            var database = new PostgresDatabase(cs);
            database.Initialize();
            async Task Wait(bool ready)
            {
                using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(15));
                while (monitor.Current().Ready != ready) await Task.Delay(50, limit.Token);
            }
            await Wait(true);
            for (var i = 0; i < Shewhart.Minimum; i++) monitor.Request("submit.ms", 100, 200);
            monitor.Request("submit.ms", 5000, 500);
            Assert.True(monitor.Current().Ready);
            Assert.Equal("Degraded", monitor.Current().State);
            using var db = database.Open();
            using var command = db.CreateCommand();
            command.CommandText = "ALTER TABLE checks RENAME TO unavailable";
            command.ExecuteNonQuery();
            await Wait(false);
            command.CommandText = "ALTER TABLE unavailable RENAME TO checks";
            command.ExecuteNonQuery();
            await Wait(true);
        }
        finally { await monitor.StopAsync(default); }
    }

    [Fact]
    public async Task RecheckIsAtomicReplayableAndRetainsPriorDecisions()
    {
        var db = new PostgresDatabase(TestDatabase.For(Guid.NewGuid().ToString()));
        db.Initialize();
        var tx = new NpgsqlTransactions(db);
        var now = DomainTests.Now;
        await tx.Run<int>(null, s =>
        {
            foreach (var id in new[] { "one", "two", "other" })
            {
                var receipt = DomainTests.Receipt(id) with { TeamId = id, TaskId = id == "other" ? "other" : "task" };
                var check = AnswerCheck.Create(id, receipt, "4");
                check.Claim(id, "lease", now, TimeSpan.FromMinutes(1), false);
                check.Record(Verdict.Incorrect, id, "lease", now);
                s.Checks.Save(check);
            }
            return new(0);
        }, default);
        var batch = new Rechecks(tx);
        var preview = await batch.Preview("game", "task", default);
        Assert.Equal(2, preview.Count);
        var request = new RecheckRequest("game", "task", "Допускается второй ответ", preview.Selection);
        var key = new CommandIdentity("admin", "batch", "one", "body");
        var result = await batch.Execute(key, request, default);
        var restarted = new Rechecks(new NpgsqlTransactions(db));
        Assert.Equal(result, await restarted.Execute(key, request, default));
        Assert.Equal(2, (await restarted.Preview("game", "task", default)).InProgress);
        await Assert.ThrowsAsync<DomainFailure>(() => restarted.Execute(key with { Key = "two" }, request, default));
        await tx.Run<int>(null, s =>
        {
            Assert.Equal(Verdict.Incorrect, s.Checks.Find("other")!.Verdict);
            Assert.Empty(s.Appeals.ForGame("game"));
            var check = s.Checks.Find("one")!;
            Assert.Null(check.Verdict);
            check.Claim("jury", "again", now, TimeSpan.FromMinutes(1), false);
            check.Record(Verdict.Correct, "jury", "again", now);
            Assert.Equal(Verdict.Incorrect, check.OriginalVerdict);
            Assert.Equal(2, check.Revision);
            Assert.Equal(request.Reason, check.History.Last().Reason);
            return new(0);
        }, default);
    }
}
