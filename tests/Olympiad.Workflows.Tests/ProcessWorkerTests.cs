using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging.Abstractions;
using Olympiad.Workflows.Application;
using Olympiad.Workflows.Domain;
using Olympiad.Workflows.Infrastructure;
using Xunit;

namespace Olympiad.Workflows.Tests;

public sealed class ProcessWorkerTests
{
    [Fact]
    public async Task SlowFirstCommandDoesNotBlockAnotherOrExceedConfiguredLimit()
    {
        var audit = new WorkerAudit();
        await audit.ObserveAsync(2);
        Assert.Equal(2, audit.Peak);
        Assert.True(audit.SecondFinished);
    }

    [Fact]
    public async Task FailedCheckpointProbeDoesNotPreventIndependentWork()
    {
        var fixture = new WorkerAudit();
        await fixture.ObserveAsync();
        Assert.True(fixture.Probes > 0);
        Assert.True(fixture.Claims > 0);
        Assert.True(fixture.GoodProbes > 0);
    }
}

internal sealed class WorkerAudit : IProcessStore, IProcessProbe, ICommandExecutor, ICommandCompensator, IProcessClock, IRetrySchedule, IProcessMonitor, IHostApplicationLifetime
{
    public int Claims, Probes, GoodProbes, Peak;
    public bool SecondFinished;
    private int concurrency = 1, active;
    private readonly TaskCompletionSource firstStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly TaskCompletionSource reached = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly CancellationTokenSource started = new();
    public DateTimeOffset UtcNow => DateTimeOffset.UtcNow;
    public CancellationToken ApplicationStarted => started.Token;
    public CancellationToken ApplicationStopping => default;
    public CancellationToken ApplicationStopped => default;
    public void StopApplication() {}
    public async Task ObserveAsync(int count = 1) {
        concurrency = count;
        started.Cancel();
        var coordinator=new Coordinator(this,this,this,this,this,new(TimeSpan.FromSeconds(30),TimeSpan.FromSeconds(30)),this);
        using var worker=new ProcessWorker(coordinator,[this, new GoodProbe(this)],this,NullLogger<ProcessWorker>.Instance,
            options: new HttpWorkflowOptions { Parallelism = count, CaptureActor = _ => throw new NotSupportedException(),
                RestoreActor = (_, _) => throw new NotSupportedException(), ClassifyError = _ => throw new NotSupportedException() });
        await worker.StartAsync(default);
        try { await reached.Task.WaitAsync(TimeSpan.FromSeconds(3)); }
        finally { await worker.StopAsync(default); }
    }
    public Task PollAsync(CancellationToken ct) {
        Interlocked.Increment(ref Probes);
        throw new InvalidOperationException("Injected failure of print checkpoint probe only");
    }
    public Task<ProcessSnapshot?> ClaimAsync(string? id,string worker, DateTimeOffset now,TimeSpan lease,CancellationToken ct) {
        var index = Interlocked.Increment(ref Claims);
        if (index > concurrency) return Task.FromResult<ProcessSnapshot?>(null);
        var process=Process.Accept("ready" + index,"actor","scope","key","fp",new("handler","POST","/kits","{}","{}","{}",[]),null,now);
        process.TryClaim(worker,now,lease); return Task.FromResult<ProcessSnapshot?>(process.Snapshot);
    }
    public Task<ProcessSnapshot> AcceptAsync(Process p,CancellationToken ct,Action? validateNew=null)=>throw new NotImplementedException();
    public Task<ProcessSnapshot?> FindAsync(string id,string actor,CancellationToken ct)=>throw new NotImplementedException();
    public Task FinishAsync(string id,string token,Execution x,DateTimeOffset now,TimeSpan delay,TimeSpan timeout,CancellationToken ct) {
        if (id == "ready2") SecondFinished = true;
        reached.TrySetResult();
        return Task.CompletedTask;
    }
    public Task CompensatedAsync(string id,string token,DateTimeOffset now,CancellationToken ct)=>throw new NotImplementedException();
    public Task ConfirmAsync(string p,string r,CancellationToken ct)=>throw new NotImplementedException();
    public Task ConfirmOperationAsync(string op,int v,string p,string r,CancellationToken ct)=>throw new NotImplementedException();
    public Task RejectCheckpointAsync(string p,string r,string err,CancellationToken ct)=>throw new NotImplementedException();
    public async Task<Execution> ExecuteAsync(ProcessSnapshot p,CancellationToken ct)
    {
        if (concurrency > 1)
        {
            Interlocked.Increment(ref active);
            try
            {
                if (p.Id == "ready1")
                {
                    firstStarted.TrySetResult();
                    await Task.Delay(Timeout.Infinite, ct);
                }
                else
                {
                    await firstStarted.Task.WaitAsync(ct);
                    Peak = Volatile.Read(ref active);
                }
            }
            finally { Interlocked.Decrement(ref active); }
        }
        return new Execution(new(200,"application/json",[]));
    }
    Task ICommandCompensator.ExecuteAsync(ProcessSnapshot p,CancellationToken ct)=>throw new NotImplementedException();
    public TimeSpan Delay(int attempt)=>TimeSpan.Zero;
    public void Attempt(ProcessSnapshot p){}
    private sealed class GoodProbe(WorkerAudit owner) : IProcessProbe
    {
        public Task PollAsync(CancellationToken ct) { Interlocked.Increment(ref owner.GoodProbes); return Task.CompletedTask; }
    }
}
