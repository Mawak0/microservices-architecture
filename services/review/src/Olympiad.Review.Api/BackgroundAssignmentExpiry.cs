using Olympiad.Review.Application;

namespace Olympiad.Review.Api;

internal sealed class BackgroundAssignmentExpiry(IAssignmentExpiry expiry, IClock clock,
    ILogger<BackgroundAssignmentExpiry> logger, Action<string>? pulse = null) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            pulse?.Invoke(nameof(BackgroundAssignmentExpiry));
            try
            {
                var now = await clock.Now(stoppingToken);
                // Drain bursts in separate short transactions. Yield to writers every tick.
                for (var batch = 0; batch < 4; batch++)
                    if (expiry.ReleaseBatch(now, stoppingToken) < expiry.BatchLimit) break;
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception error) { logger.LogWarning(error, "Assignment expiry will retry on the next tick"); }
        }
    }
}
