using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class AssignmentTimingTests
{
    [Theory]
    [InlineData("record")]
    [InlineData("renew")]
    [InlineData("release")]
    [InlineData("resolve-appeal")]
    public async Task ExpiryWhileWaitingForTransactionRejectsTheAction(string operation)
    {
        var database = new PostgresDatabase(TestDatabase.For("assignment-time-" + Guid.NewGuid()));
        database.Initialize();
        var tx = new NpgsqlTransactions(database);
        var appeal = operation == "resolve-appeal";
        var check = appeal ? DomainTests.Checked() : DomainTests.Check();
        if (appeal) check.OpenAppeal();
        var clock = new MutableClock(DomainTests.Now);
        check.Claim("checker", "lease", clock.Value, TimeSpan.FromSeconds(1), appeal);
        await tx.Run<int>(null, s =>
        {
            s.Checks.Save(check);
            if (appeal)
                s.Appeals.Save(Appeal.Open("appeal", check, "review"));
            return new(0);
        }, default);

        // Time advances while the command is waiting for its write transaction.
        var delayed = new DelayTransactions(tx, () => clock.Value = DomainTests.Now.AddSeconds(2));
        var identity = new CommandIdentity("checker", operation, "key", "fingerprint");
        var assignments = new CheckAssignments(delayed, clock, new(TimeSpan.FromMinutes(1)));
        var error = await Assert.ThrowsAsync<DomainFailure>(async () =>
        {
            switch (operation)
            {
                case "record":
                    await new RecordVerdict(delayed, clock).Execute(identity, check.Id, "lease", Verdict.Correct, default); break;
                case "renew":
                    await assignments.Renew(identity, check.Id, "lease", default); break;
                case "release":
                    await assignments.Release(identity, check.Id, "lease", false, default); break;
                case "resolve-appeal":
                    await new ResolveAppeal(delayed, clock).Execute(identity, "appeal", "lease", "upheld", null, "reason", default); break;
            }
        });
        Assert.Equal("ASSIGNMENT_EXPIRED", error.Code);
        var saved = (await tx.Run<CheckSnapshot>(null, s => new(s.Check(check.Id).Snapshot()), default)).Value;
        Assert.Equal(check.Revision, saved.History.Count);
        Assert.Equal(check.Assignment, saved.Assignment);
        Assert.Equal(check.Stage, saved.Stage);
    }

    private sealed class MutableClock(DateTimeOffset value) : IClock
    {
        public DateTimeOffset Value { get; set; } = value;
        public Task<DateTimeOffset> Now(CancellationToken ct) => Task.FromResult(Value);
    }

    private sealed class DelayTransactions(ITransactions inner, Action delay) : ITransactions
    {
        public Task<Outcome<T>?> Replay<T>(CommandIdentity identity, CancellationToken ct) => inner.Replay<T>(identity, ct);
        public Task<Outcome<T>> Run<T>(CommandIdentity? identity, Func<IReviewSession, Outcome<T>> action, CancellationToken ct)
        { delay(); return inner.Run(identity, action, ct); }
        public Task<Outcome<T>> RunAsync<T>(CommandIdentity? identity, Func<IReviewSession, Task<Outcome<T>>> action, CancellationToken ct)
        { delay(); return inner.RunAsync(identity, action, ct); }
    }
}
