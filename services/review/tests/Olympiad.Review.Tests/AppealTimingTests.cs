using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class AppealTimingTests
{
    [Fact]
    public async Task DeadlinePassingBeforeWriteRejectsAppealWithoutConsumingQuota()
    {
        var database = new PostgresDatabase(TestDatabase.For("appeal-timing-" + Guid.NewGuid()));
        database.Initialize();
        var tx = new NpgsqlTransactions(database);
        var check = DomainTests.Checked();
        var clock = new Clock(DomainTests.Now);
        var profile = DomainTests.Game(appeals: true) with { AppealDeadline = DomainTests.Now.AddSeconds(1) };
        await tx.Run<int>(null, s =>
        {
            s.Checks.Save(check);
            s.Quotas.Save(new("game", 2));
            return new(0);
        }, default);
        var delayed = new DelayTransactions(tx, () => clock.Value = profile.AppealDeadline);
        var handler = new OpenAppeal(delayed, new CheckQueries(delayed, clock), new Games(profile), clock, new AppealEligibility());
        var failure = await Assert.ThrowsAsync<DomainFailure>(() => handler.Execute(
            new("observer", "appeal", "key", "fingerprint"), check.Id, "reason", default));
        Assert.Equal("APPEAL_DEADLINE_PASSED", failure.Code);
        await tx.Run<int>(null, s =>
        {
            Assert.Equal(0, s.Quotas.Get("game").Used);
            Assert.Empty(s.Appeals.ForGame("game"));
            Assert.Equal(CheckStage.Checked, s.Check(check.Id).Stage);
            return new(0);
        }, default);
    }
    private sealed class Clock(DateTimeOffset value) : IClock
    {
        public DateTimeOffset Value = value;
        public Task<DateTimeOffset> Now(CancellationToken ct) => Task.FromResult(Value);
    }
    private sealed class Games(GameProfile value) : IGameProfiles
    {
        public Task<GameProfile> Get(string id, CancellationToken ct) => Task.FromResult(value);
    }
    private sealed class DelayTransactions(ITransactions inner, Action delay) : ITransactions
    {
        public Task<Outcome<T>?> Replay<T>(CommandIdentity identity, CancellationToken ct) => inner.Replay<T>(identity, ct);
        public Task<Outcome<T>> Run<T>(CommandIdentity? identity, Func<IReviewSession, Outcome<T>> action, CancellationToken ct)
        { if (identity is not null) delay(); return inner.Run(identity, action, ct); }
        public Task<Outcome<T>> RunAsync<T>(CommandIdentity? identity, Func<IReviewSession, Task<Outcome<T>>> action, CancellationToken ct)
        { if (identity is not null) delay(); return inner.RunAsync(identity, action, ct); }
    }
}
