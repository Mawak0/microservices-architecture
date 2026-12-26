using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;
public sealed class RetakeTimingTests
{
    [Fact]
    public async Task ExpirationBeforeWriteRejectsRetakeWithoutInvalidatingAssignment()
    {
        var database = new PostgresDatabase(TestDatabase.For("retake-clock-" + Guid.NewGuid()));
        database.Initialize();
        var tx = new NpgsqlTransactions(database);
        var check = DomainTests.Check();
        var clock = new Clock(DomainTests.Now);
        check.Claim("checker", "lease", clock.Value, TimeSpan.FromSeconds(1), false);
        await tx.Run<int>(null, s => { s.Checks.Save(check); return new(0); }, default);
        var delayed = new Delayed(tx, () => clock.Value = DomainTests.Now.AddSeconds(1));
        var handler = new RetakeActions(delayed, new Games(DomainTests.Game() with { Status = "running", SubmissionDeadline = DomainTests.Now.AddHours(1) }), clock);
        var failure = await Assert.ThrowsAsync<DomainFailure>(() => handler.Request(
            new("checker", "retake", "key", "fingerprint"), check.Id, "lease", false, 0, 1, default));
        Assert.Equal("ASSIGNMENT_EXPIRED", failure.Code);
        var saved = (await tx.Run<CheckSnapshot>(null, s => new(s.Check(check.Id).Snapshot()), default)).Value;
        Assert.Null(saved.Retake);
        Assert.Equal(check.Assignment, saved.Assignment);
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
    private sealed class Delayed(ITransactions inner, Action delay) : ITransactions
    {
        public Task<Outcome<T>?> Replay<T>(CommandIdentity id, CancellationToken ct) => inner.Replay<T>(id, ct);
        public Task<Outcome<T>> Run<T>(CommandIdentity? id, Func<IReviewSession, Outcome<T>> action, CancellationToken ct)
        { if (id is not null) delay(); return inner.Run(id, action, ct); }
        public Task<Outcome<T>> RunAsync<T>(CommandIdentity? id, Func<IReviewSession, Task<Outcome<T>>> action, CancellationToken ct)
        { if (id is not null) delay(); return inner.RunAsync(id, action, ct); }
    }
}
