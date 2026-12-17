using Olympiad.Materials.Application;
using Olympiad.Materials.Domain;
using Xunit;

namespace Olympiad.Materials.Tests;

public sealed class ArtifactQueueTests
{
    [Fact]
    public async Task StorageFailureLeavesRecoverableJobWithoutReadyPdfOrEvent()
    {
        var store = new MemoryTransactions(); var clock = new StubDependencies(); var artifacts = new MemoryArtifacts { Unavailable=true };
        await Add(store);
        var processor = new ProcessPrintJobs(store, new Renderer(), clock, artifacts);
        Assert.True(await processor.ExecuteNextAsync(default));
        Assert.False(await processor.ExecuteNextAsync(default));
        Assert.Null(await store.ExecuteAsync((tx, ct) => tx.PrintJobs.FindArtifactAsync("job", ct), default));
        Assert.Empty(await store.ExecuteAsync((tx, ct) => tx.Outbox.GetPendingAsync(100, ct), default));
        artifacts.Unavailable=false; clock.Now=clock.Now.AddSeconds(1);
        Assert.True(await processor.ExecuteNextAsync(default));
        var queries = new MaterialQueries(store, new NoTokens(), artifacts);
        Assert.Equal(new byte[] { 5 }, await queries.ArtifactAsync(Sample.Admin().Actor, "job", default));
        Assert.False(await processor.ExecuteNextAsync(default));
    }
    [Fact]
    public async Task ExpiredWorkerCannotOverwritePdfProducedByReplacement()
    {
        var store = new MemoryTransactions(); var clock = new StubDependencies(); var artifacts = new MemoryArtifacts(); var renderer = new BlockingRenderer();
        await Add(store);
        var old = new ProcessPrintJobs(store, renderer, clock, artifacts).ExecuteNextAsync(default);
        await renderer.Started.Task;
        clock.Now=clock.Now.AddMinutes(11);
        Assert.True(await new ProcessPrintJobs(store, new Renderer(), clock, artifacts).ExecuteNextAsync(default));
        renderer.Release.SetResult(); await old;
        var queries = new MaterialQueries(store, new NoTokens(), artifacts);
        Assert.Equal(new byte[] { 5 }, await queries.ArtifactAsync(Sample.Admin().Actor, "job", default));
        Assert.Single(await store.ExecuteAsync((tx, ct) => tx.Outbox.GetPendingAsync(100, ct), default));
    }
    [Fact]
    public async Task ExpiredRenderingFailureLeavesJobAvailableForReplacement()
    {
        var store = new MemoryTransactions(); var clock = new StubDependencies(); var artifacts = new MemoryArtifacts();
        var renderer = new BlockingRenderer();
        await Add(store);
        var old = new ProcessPrintJobs(store, renderer, clock, artifacts).ExecuteNextAsync(default);
        await renderer.Started.Task;
        clock.Now = clock.Now.AddMinutes(11);
        renderer.Release.SetException(new InvalidOperationException("late failure"));
        await old;
        Assert.True(await new ProcessPrintJobs(store, new Renderer(), clock, artifacts).ExecuteNextAsync(default));
        Assert.Single(await store.ExecuteAsync((tx, ct) => tx.Outbox.GetPendingAsync(100, ct), default));
    }

    [Fact]
    public async Task InvalidArtifactIsTerminalAndDoesNotPublishReadyEvent()
    {
        var store = new MemoryTransactions(); var clock = new StubDependencies();
        await Add(store);
        var processor = new ProcessPrintJobs(store, new Renderer(), clock, new InvalidArtifacts());
        Assert.True(await processor.ExecuteNextAsync(default));
        var job = await store.ExecuteAsync((tx, ct) => tx.PrintJobs.FindAsync("job", ct), default);
        Assert.Equal(PrintStatus.Failed, job!.Status);
        Assert.Equal("PDF_ARTIFACT_INVALID", job.Error!.Code);
        clock.Now = clock.Now.AddHours(1);
        Assert.False(await processor.ExecuteNextAsync(default));
        Assert.Empty(await store.ExecuteAsync((tx, ct) => tx.Outbox.GetPendingAsync(100, ct), default));
    }

    private sealed class InvalidArtifacts : IPrintArtifactStorage
    {
        public Task<PrintArtifact> SaveAsync(string jobId, string token, byte[] bytes, CancellationToken ct) =>
            throw new ArgumentException("Invalid size");
        public Task<byte[]> ReadAsync(PrintArtifact artifact, CancellationToken ct) => throw new NotSupportedException();
    }

    private static Task<bool> Add(MemoryTransactions store) => store.ExecuteAsync(async (tx, ct) => { await tx.PrintJobs.AddAsync(new("job", "game", "team", Sample.Snapshot()), ct); return true; }, default);
    private sealed class Renderer : IPdfRenderer { public Task<byte[]> RenderAsync(PrintSnapshot s,CancellationToken ct) => Task.FromResult(new byte[] { 5 }); }
    private sealed class BlockingRenderer : IPdfRenderer
    {
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public async Task<byte[]> RenderAsync(PrintSnapshot s,CancellationToken ct) { Started.SetResult(); await Release.Task; return [9]; }
    }
    private sealed class NoTokens : IBlankTokenProtector
    {
        public string Protect(BlankIdentity value) => throw new NotSupportedException();
        public BlankIdentity? Unprotect(string token) => throw new NotSupportedException();
    }
}
