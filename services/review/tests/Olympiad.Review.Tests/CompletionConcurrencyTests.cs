using Olympiad.Review.Application;
using Olympiad.Review.Domain;
using Olympiad.Review.Infrastructure;
using Xunit;

namespace Olympiad.Review.Tests;

public sealed class CompletionConcurrencyTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void StaleManifestCannotOverwriteNewerAdmission(bool newerManifestAlreadyReceived)
    {
        var check = DomainTests.Checked();
        var state = new GameReviewCompletion("game");
        state.Synchronize(2);
        if (newerManifestAlreadyReceived)
            state.Receive(2, [check.Receipt.Id, "late"], 2);

        // A request read the old profile before the other worker synchronized v2.
        state.Receive(1, [check.Receipt.Id], 1);
        var result = state.Assess(DomainTests.Game(version: 2), DomainTests.Now, [check], []);

        Assert.Equal(2, state.Snapshot().AdmissionVersion);
        Assert.Equal(newerManifestAlreadyReceived, result.ManifestReceived);
        Assert.False(result.Complete);
        if (newerManifestAlreadyReceived)
            Assert.Equal(["late"], result.MissingReceiptIds);
        else Assert.Null(state.Snapshot().ReceiptIds);
    }

    [Fact]
    public async Task InFlightClosureCannotPublishNewerAdmission()
    {
        var tx = Database();
        var check = DomainTests.Checked();
        await tx.Run<int>(null, s => { s.Checks.Save(check); return new(0); }, default);
        var latest = new ReviewCompletion(tx, new Games(DomainTests.Game(version: 2)), new FixedClock(DomainTests.Now));
        var old = new ReviewCompletion(tx, new Games(DomainTests.Game()), new InterleavedClock(DomainTests.Now, async ct =>
        {
            // Synchronize to the newer admission after the old profile was read,
            // but before the pending old closure begins its write transaction.
            Assert.False((await latest.Get("game", ct)).ManifestReceived);
        }));

        await old.Receive(new("integration", "closure", "old", "old"), "game", 1, [check.Receipt.Id], default);
        var result = await latest.Get("game", default);
        Assert.False(result.ManifestReceived);
        Assert.False(result.Complete);
        var state = (await tx.Run<CompletionSnapshot>(null, s => new(s.Completions.Get("game").Snapshot()), default)).Value;
        Assert.Equal(2, state.AdmissionVersion);
        Assert.False(state.Published);

        // The actual current manifest is still accepted and can finish the game.
        var closed = await latest.Receive(new("integration", "closure", "new", "new"), "game", 2, [check.Receipt.Id], default);
        Assert.True(closed.Value.Complete);
    }

    [Fact]
    public async Task InFlightAppealCannotChangePublishedReview()
    {
        var tx = Database();
        var check = DomainTests.Checked();
        var deadline = DomainTests.Now.AddMinutes(1);
        var profile = DomainTests.Game(appeals: true) with { AppealDeadline = deadline };
        await tx.Run<int>(null, s =>
        {
            s.Checks.Save(check);
            s.Quotas.Save(new("game", 1));
            var completion = s.Completions.Get("game");
            completion.Receive(1, [check.Receipt.Id], 1);
            s.Completions.Save(completion);
            return new(0);
        }, default);
        var games = new Games(profile);
        var completionHandler = new ReviewCompletion(tx, games, new FixedClock(deadline.AddSeconds(1)));
        var delayed = new BeforeWriteTransactions(tx, async ct =>
        {
            // The appeal starts before the deadline, but publication commits
            // before the appeal's write transaction obtains its snapshot.
            Assert.True((await completionHandler.Get("game", ct)).Complete);
        });
        var handler = new OpenAppeal(delayed, new CheckQueries(tx, new FixedClock(DomainTests.Now)),
            games, new FixedClock(deadline.AddSeconds(-1)), new AppealEligibility());
        var open = new CommandIdentity("observer", "open-appeal", "a", "fingerprint");

        var rejected = await Assert.ThrowsAsync<DomainFailure>(() =>
            handler.Execute(open, check.Id, "Appeal", default));
        Assert.Equal("REVIEW_FINALIZED", rejected.Code);
        var actual = (await tx.Run<(bool Published, CheckStage Stage, int Used, int Appeals)>(null, s => new((
            s.Completions.Get("game").Snapshot().Published, s.Check(check.Id).Stage,
            s.Quotas.Get("game").Used, s.Appeals.ForGame("game").Count)), default)).Value;
        Assert.True(actual.Published);
        Assert.Equal(CheckStage.Checked, actual.Stage);
        Assert.Equal(0, actual.Used);
        Assert.Equal(0, actual.Appeals);
        Assert.Null(await tx.Replay<AppealView>(open, default));
    }

    private static NpgsqlTransactions Database()
    {
        var database = new PostgresDatabase(TestDatabase.For("completion-concurrency-" + Guid.NewGuid()));
        database.Initialize();
        return new NpgsqlTransactions(database);
    }

    private sealed class FixedClock(DateTimeOffset value) : IClock
    { public Task<DateTimeOffset> Now(CancellationToken ct) => Task.FromResult(value); }
    private sealed class Games(GameProfile value) : IGameProfiles
    { public Task<GameProfile> Get(string id, CancellationToken ct) => Task.FromResult(value); }
    private sealed class BeforeWriteTransactions(ITransactions inner, Func<CancellationToken, Task> interleave) : ITransactions
    {
        public Task<Outcome<T>?> Replay<T>(CommandIdentity id, CancellationToken ct) => inner.Replay<T>(id, ct);
        public Task<Outcome<T>> Run<T>(CommandIdentity? id, Func<IReviewSession, Outcome<T>> action, CancellationToken ct) =>
            RunAsync(id, s => Task.FromResult(action(s)), ct);
        public async Task<Outcome<T>> RunAsync<T>(CommandIdentity? id, Func<IReviewSession, Task<Outcome<T>>> action, CancellationToken ct)
        {
            if (id is not null) await interleave(ct);
            return await inner.RunAsync(id, action, ct);
        }
    }
    private sealed class InterleavedClock(DateTimeOffset value, Func<CancellationToken, Task> interleave) : IClock
    {
        public async Task<DateTimeOffset> Now(CancellationToken ct)
        {
            await interleave(ct);
            return value;
        }
    }
}
