using Olympiad.Materials.Infrastructure.Persistence;
using Olympiad.Materials.Application;
using Olympiad.Materials.Domain;
using Olympiad.Materials.Infrastructure.Security;
using Xunit;

namespace Olympiad.Materials.Tests;

public sealed class ApplicationTests
{
    [Fact]
    public async Task DifferentKeysShareOneJobUntilTemplateChanges()
    {
        var db = new PostgresDatabase(TestDatabase.For(Guid.NewGuid().ToString()));
        await db.InitializeAsync();
        var tx = new PostgresMaterialsTransactions(db);
        var dependencies = new StubDependencies();
        var handler = new CreatePrintJob(dependencies, dependencies, dependencies, dependencies, tx);
        var request = new CreatePrintJobCommand("game", "team", [], ["task-1"]);
        var jobs = await Task.WhenAll(handler.ExecuteAsync(Sample.Admin("first"), request, default),
            handler.ExecuteAsync(Sample.Admin("second"), request, default));
        Assert.Equal(jobs[0].Id, jobs[1].Id);
        dependencies.Game = Sample.Game(key: "new-layout");
        var changed = await handler.ExecuteAsync(Sample.Admin("third"), request, default);
        Assert.NotEqual(jobs[0].Id, changed.Id);
    }

    private static HmacBlankTokenProtector Tokens() => new(Enumerable.Range(0, 32).Select(i => (byte)i).ToArray());
    [Fact] public async Task SuccessfulIssuanceReplaySurvivesDependencyOutageAndRevokedAdmission()
    {
        var dependency = new StubDependencies(); var transactions = new MemoryTransactions();
        var handler = new IssueBlanks(dependency, dependency, transactions, Tokens(), dependency);
        var command = new IssueBlanksCommand("game", "team", "task-1", 2, null);
        var first = await handler.ExecuteAsync(Sample.Admin(), command, default); var calls = dependency.Calls;
        dependency.Unavailable = true; dependency.Admitted = false;
        var repeat = await handler.ExecuteAsync(Sample.Admin(), command, default);
        Assert.Equal(first.Select(b => b.Id), repeat.Select(b => b.Id)); Assert.Equal(calls, dependency.Calls);
        Assert.Single(await transactions.ExecuteAsync((s, ct) => s.Outbox.GetPendingAsync(100, ct), default));
    }
    [Fact] public async Task AuthorizationIsCheckedBeforeReplayAndBeforeDependencies()
    {
        var dependency = new StubDependencies(); var handler = new IssueBlanks(dependency, dependency, new MemoryTransactions(), Tokens(), dependency);
        await Assert.ThrowsAsync<AccessDeniedException>(() => handler.ExecuteAsync(new(new("admin", ["observer"]), "key"), new("game", "team", "task-1", 1, null), default));
        Assert.Equal(0, dependency.Calls);
    }
    [Fact] public async Task ReusingKeyWithDifferentPayloadIsDetectedWithoutExternalCalls()
    {
        var dependency = new StubDependencies(); var handler = new IssueBlanks(dependency, dependency, new MemoryTransactions(), Tokens(), dependency);
        await handler.ExecuteAsync(Sample.Admin(), new("game", "team", "task-1", 1, null), default); dependency.Unavailable = true;
        var exception = await Assert.ThrowsAsync<DomainException>(() => handler.ExecuteAsync(Sample.Admin(), new("game", "team", "task-1", 2, null), default));
        Assert.Equal("IDEMPOTENCY_KEY_REUSED", exception.Code);
    }
    [Fact] public async Task KitReplayUsesOriginalSettingsWhenDependencyIsUnavailable()
    {
        var dependency = new StubDependencies(); var transactions = new MemoryTransactions(); var handler = new PrepareKit(dependency, dependency, transactions, Tokens(), dependency);
        var original = await handler.ExecuteAsync(Sample.Admin(), new("game", "team"), default); dependency.Unavailable = true;
        Assert.Same(original, await handler.ExecuteAsync(Sample.Admin(), new("game", "team"), default));
        Assert.Equal(3, original.BlankIds.Count);
    }
    [Fact] public async Task PrintingCapturesSnapshotAndReplayDoesNotReadChangedTemplate()
    {
        var dependency = new StubDependencies(); var transactions = new MemoryTransactions();
        var handler = new CreatePrintJob(dependency, dependency, dependency, dependency, transactions);
        var command = new CreatePrintJobCommand("game", "team", [], ["task-1"]);
        var first = await handler.ExecuteAsync(Sample.Admin(), command, default);
        dependency.Game = Sample.Game(key: "changed"); dependency.Unavailable = true;
        var repeat = await handler.ExecuteAsync(Sample.Admin(), command, default);
        Assert.Equal(first.Id, repeat.Id); Assert.Equal("layout/v1", repeat.Snapshot.Template.Key);
    }
    [Fact] public async Task OutboxRetainsStableIdentityAcrossTransientFailure()
    {
        var store = new MemoryTransactions(); var publisher = new RecordingPublisher { Unavailable = true };
        var message = new MaterialEvent("event", "KitPrepared", DateTimeOffset.UtcNow, "kit", "game", "team", KitId: "kit");
        await store.ExecuteAsync(async (s, ct) => { await s.Outbox.AddAsync(message, ct); return true; }, default);
        var clock = new ManualTimeProvider(DateTimeOffset.UtcNow);
        var processor = new PublishOutbox(store, publisher, clock);
        await Assert.ThrowsAsync<DependencyUnavailableException>(() => processor.ExecuteAsync(default));
        publisher.Unavailable = false;
        Assert.Equal(0, await processor.ExecuteAsync(default));
        clock.Advance(TimeSpan.FromMilliseconds(250));
        Assert.Equal(1, await processor.ExecuteAsync(default)); Assert.Equal(0, await processor.ExecuteAsync(default));
        Assert.Equal(publisher.Attempts[0], publisher.Attempts[1]);
    }
    [Theory]
    [InlineData(2, false, 2)]
    [InlineData(5, false, 5)]
    [InlineData(2, true, 0)]
    public async Task FullKitPrintingHonorsStoredCountsAndSharedCards(int cards, bool shared, int expected)
    {
        var dependency = new StubDependencies();
        dependency.Game = new("game", true, 3, cards, shared, "layout/v1", Sample.Game().Tasks, Sample.Game().TemplateParameters);
        var transactions = new MemoryTransactions();
        var kit = await new PrepareKit(dependency, dependency, transactions, Tokens(), dependency)
            .ExecuteAsync(Sample.Admin("kit"), new("game", "team"), default);
        var handler = new CreatePrintJob(dependency, dependency, dependency, dependency, transactions);
        var command = new CreatePrintJobCommand("game", "team", [], [], kit.Id);
        var job = await handler.ExecuteAsync(Sample.Admin("print"), command, default);
        Assert.Equal(kit.BlankIds, job.Manifest.Where(item => item.Kind == "answer-blank").Select(item => item.Id));
        Assert.Equal(expected, job.Manifest.Count(item => item.Kind == "task-statement"));
        dependency.Unavailable = true;
        Assert.Equal(job.Id, (await handler.ExecuteAsync(Sample.Admin("print"), command, default)).Id);
    }
    [Fact] public async Task RealRegistryAndSignatureAreBothRequired()
    {
        var tokens = Tokens(); var transactions = new MemoryTransactions(); var dependency = new StubDependencies();
        var issued = await new IssueBlanks(dependency, dependency, transactions, tokens, dependency).ExecuteAsync(Sample.Admin(), new("game", "team", "task-1", 1, null), default);
        var queries = new MaterialQueries(transactions, tokens, new MemoryArtifacts());
        Assert.Equal(issued[0].Id, (await queries.VerifyAsync(Sample.Admin().Actor, issued[0].QrToken, default)).Id);
        var unregistered = tokens.Protect(new("missing", 99, "game", "team", "task-1", "1", null));
        Assert.Equal("INVALID_QR", (await Assert.ThrowsAsync<DomainException>(() => queries.VerifyAsync(Sample.Admin().Actor, unregistered, default))).Code);
    }
}
