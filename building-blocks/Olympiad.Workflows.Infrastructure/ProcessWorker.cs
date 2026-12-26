using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Olympiad.Persistence.Postgres;
using Olympiad.Workflows.Application;
using Olympiad.Workflows.Domain;

namespace Olympiad.Workflows.Infrastructure;

public sealed class ProcessWorker(Coordinator coordinator,IEnumerable<IProcessProbe> probes,IHostApplicationLifetime lifetime,ILogger<ProcessWorker> logger, Action<string>? pulse = null, HttpWorkflowOptions? options = null) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        while(!lifetime.ApplicationStarted.IsCancellationRequested) await Task.Delay(50,ct);
        var count = options?.Parallelism ?? 1;
        await Task.WhenAll(Enumerable.Range(0, count).Select(index => DrainAsync(index, ct)));
    }

    private async Task DrainAsync(int index, CancellationToken ct)
    {
        var name = index == 0 ? nameof(ProcessWorker) : $"{nameof(ProcessWorker)}-{index}";
        while (!ct.IsCancellationRequested)
        {
            pulse?.Invoke(name);
            try
            {
                // Poll each checkpoint source once, regardless of command parallelism.
                if (index == 0)
                {
                    foreach (var probe in probes)
                    {
                        try { await probe.PollAsync(ct); }
                        catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
                        catch (Exception exception)
                        {
                            logger.LogWarning(exception, "Checkpoint probe failed: {Probe}; saved commands can still run", probe.GetType().Name);
                        }
                    }
                }
                ct.ThrowIfCancellationRequested();
                if(await coordinator.RunAsync(null,Guid.NewGuid().ToString(),ct)) continue;
            }
            catch(OperationCanceledException) when(ct.IsCancellationRequested) { return; }
            catch(Exception exception) { logger.LogError(exception,"Saved process remains recoverable after worker failure"); }
            await Task.Delay(250,ct);
        }
    }
}
