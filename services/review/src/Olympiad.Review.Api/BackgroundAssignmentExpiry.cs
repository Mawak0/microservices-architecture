using Olympiad.Review.Application;

namespace Olympiad.Review.Api;

internal sealed class BackgroundAssignmentExpiry(IAssignmentExpiry expiry, IClock clock,
    ILogger<BackgroundAssignmentExpiry> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                var now = await clock.Now(stoppingToken);
                expiry.ReleaseBatch(now, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception error) { logger.LogWarning(error, "Assignment expiry will retry on the next tick"); }
        }
    }
}
