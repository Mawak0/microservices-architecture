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
                expiry.ReleaseBatch(now, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception error) { logger.LogWarning(error, "Assignment expiry will retry on the next tick"); }
        }
    }
}
